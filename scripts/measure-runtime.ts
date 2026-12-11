import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridge } from "../apps/shell/src/main/bridge";
import { createLoopbackTransport } from "../apps/shell/src/main/transport";
import { runTimingSample } from "../packages/context/bench/compare";
import type {
  EventEnvelope,
  RequestContext,
  Task,
} from "../packages/contracts/src";
import { createTaskStore } from "../packages/tasks/src";
import { createWorkbenchService } from "../packages/workbench/src/service";

const scope = { owner_id: "benchmark", project_id: "benchmark" };
const taskCount = 480;
const bindingCount = 120;
const eventCount = 400;

function context(request_id: string): RequestContext {
  return { schema_version: 1, scope, request_id };
}

function task(task_id: string, artifacts: Task["artifacts"]): Task {
  return {
    schema_version: 1,
    task_id,
    session_id: `session-${task_id}`,
    scope,
    revision: 0,
    request: "Process benchmark fixture",
    acceptance_criteria: ["Fixture is unchanged"],
    budget: {
      max_tokens: 1000,
      max_usd: 0,
      max_duration_ms: 1000,
      max_depth: 0,
      max_concurrency: 1,
    },
    status: "pending",
    specialist_revision: null,
    artifacts,
  };
}

function median(samples: number[]): number {
  const sorted = samples.toSorted((a, b) => a - b);
  return Number(sorted[Math.floor(sorted.length / 2)]?.toFixed(2));
}

async function measure(runs: number, action: () => Promise<void>) {
  await action();
  const times = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    await action();
    times.push(performance.now() - start);
  }
  return median(times);
}

async function seed(root: string, source: string, state: string) {
  await mkdir(source);
  const journals = join(root, "fixture-journals");
  await mkdir(journals);
  const store = await createTaskStore({
    rootDir: join(state, "tasks"),
    workspaceRoots: [source],
    hostPrivateRoots: [state],
  });
  try {
    const artifacts = [];
    for (let i = 0; i < 24; i++) {
      artifacts.push(
        await store.artifacts.put(
          context(`artifact-${i}`),
          new TextEncoder().encode(`Shared test artifact ${i}`),
          "text/plain",
        ),
      );
    }
    for (let i = 0; i < taskCount; i++) {
      const record = task(`task-${i}`, i === 0 ? [] : artifacts);
      await store.create(context(`create-${i}`), record);
      if (i > 0 && i <= bindingCount) {
        const journal = join(journals, `${record.session_id}.jsonl`);
        await writeFile(journal, "");
        await store.bindUpstreamSession(context(`bind-${i}`), record.task_id, {
          runtime: "oh-my-pi",
          package_version: "18.20.0",
          session_id: record.session_id,
          session_file: journal,
        });
      }
    }
    const ids = [];
    for (let i = 0; i < eventCount; i++) {
      const event = await store.appendEvent(context(`event-${i}`), "task-0", {
        event_type: "tool.completed",
        run_id: "fixture-run",
        producer: "benchmark",
        versions: [{ component: "benchmark", revision: "1" }],
        payload: { index: i },
      });
      ids.push(event.event_id);
    }
    return ids;
  } finally {
    await store.close();
  }
}

async function workbenchTimings(root: string) {
  const sourceRoot = join(root, "source");
  const stateRoot = join(root, "state");
  await mkdir(stateRoot, { mode: 0o700 });
  const ids = await seed(root, sourceRoot, stateRoot);
  const service = await createWorkbenchService({
    sourceRoot,
    stateRoot,
    scope,
    port: 0,
  });
  try {
    const { token } = await Bun.file(service.connectionFile).json();
    const bridge = createBridge({
      transport: createLoopbackTransport({ url: service.url, token }),
      connectionScope: scope,
    });
    const db = new Database(join(stateRoot, "tasks", "tasks.sqlite"), {
      readonly: true,
    });
    let sqlite: object;
    try {
      sqlite = {
        journal_mode: db
          .query<{ journal_mode: string }, []>("PRAGMA journal_mode")
          .get()?.journal_mode,
        taskListPlan: db
          .query(
            "EXPLAIN QUERY PLAN SELECT scope_key, task_id, record_json, record_sha256, COALESCE(updated_at, created_at) AS updated_at FROM tasks WHERE scope_key = ? ORDER BY rowid",
          )
          .all("fixture"),
      };
    } finally {
      db.close();
    }

    const list_ms = await measure(11, async () => {
      const result = await bridge.call("tasks.list", {});
      if (!result.ok || (result.result as Task[]).length !== taskCount)
        throw new Error("Unexpected task list");
    });
    const page = async (after_event_id?: string) => {
      const result = await bridge.call("tasks.events", {
        task_id: "task-0",
        ...(after_event_id ? { after_event_id } : {}),
      });
      if (!result.ok) throw new Error(`Event page: ${result.error.kind}`);
      return result.result as EventEnvelope[];
    };
    const backlog_ms = await measure(7, async () => {
      const events: string[] = [];
      for (let cursor: string | undefined; ; ) {
        const batch = await page(cursor);
        if (!batch.length) break;
        cursor = batch.at(-1)?.event_id;
        events.push(...batch.map((event) => event.event_id));
        if (events.length > eventCount + 1) throw new Error("Cursor repeated");
      }
      if (
        events.length !== eventCount + 1 ||
        !ids.every((id, index) => id === events[index + 1])
      )
        throw new Error("Unexpected event backlog");
    });
    const caught_up_poll_ms = await measure(11, async () => {
      if ((await page(ids.at(-1))).length !== 0)
        throw new Error("Unexpected events after cursor");
    });
    return { sqlite, list_ms, backlog_ms, caught_up_poll_ms };
  } finally {
    await service.close();
  }
}

const root = await realpath(await mkdtemp(join(tmpdir(), "mars-runtime-")));
try {
  const workbench = await workbenchTimings(root);
  const contextSamples = [];
  for (let i = 0; i < 8; i++) {
    const scaled = (await runTimingSample()).find(
      (sample) => sample.fixture === "scaled",
    );
    if (!scaled || !scaled.cold_files_parsed || scaled.warm_files_parsed)
      throw new Error("Unexpected context parse counts");
    if (i > 0) contextSamples.push(scaled);
  }
  console.log(
    JSON.stringify(
      {
        bun: Bun.version,
        workbench,
        context: {
          files: contextSamples[0]?.cold_files_parsed,
          cold_ms: median(contextSamples.map((sample) => sample.cold_ms)),
          warm_ms: median(contextSamples.map((sample) => sample.warm_ms)),
        },
      },
      null,
      2,
    ),
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
