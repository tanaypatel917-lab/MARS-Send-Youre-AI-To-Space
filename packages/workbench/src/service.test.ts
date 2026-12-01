import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@mars/contracts";
import {
  MAX_RUNTIME_INSTRUCTION_LENGTH,
  openRuntimeSession,
  type RuntimeSessionOptions,
} from "@mars/execution";
import { createMemoryStore } from "@mars/memory";
import { loadModelRegistry } from "@mars/providers";
import { SkillStore } from "@mars/skills";
import {
  PROJECT_VERIFICATION_IMAGE,
  projectChecksFile,
  saveProjectChecks,
  suggestProjectChecks,
} from "../../../apps/shell/src/main/project-verification";
import {
  EXAMPLE_BUG,
  seedVerificationExample,
  VERIFICATION_IMAGE,
} from "../../../apps/shell/src/main/verification-example";
import { MarsClient } from "../../../apps/vscode/src/client";
import { HttpRpcTransport } from "../../../apps/vscode/src/rpc";
import { createWorkbenchService } from "./service";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const scope = { owner_id: "test-owner", project_id: "test-project" };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
function sse(delta: object, reason = "stop") {
  return new Response(
    `data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }], usage: { prompt_tokens: 50, completion_tokens: 12 } })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}
async function waitGate(gate: Promise<void>, signal?: AbortSignal | null) {
  let abort = () => {};
  try {
    await Promise.race([
      gate,
      new Promise<void>((_resolve, reject) => {
        abort = () => reject(new DOMException("Cancelled", "AbortError"));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}
async function eventually<T>(
  read: () => Promise<T>,
  accept: (value: T) => boolean,
): Promise<T> {
  const until = Date.now() + 10_000;
  while (true) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > until)
      throw new Error("Expected service state was not reached");
    await new Promise((yes) => setTimeout(yes, 10));
  }
}
function task(): Task {
  const id = randomUUID();
  return {
    schema_version: 1,
    task_id: id,
    session_id: randomUUID(),
    scope,
    revision: 0,
    request: "Create greet.txt containing Hello.",
    acceptance_criteria: ["Original checkout remains untouched"],
    budget: {
      max_tokens: 24000,
      max_usd: 0,
      max_duration_ms: 60000,
      max_depth: 0,
      max_concurrency: 1,
    },
    status: "pending",
    specialist_revision: null,
    artifacts: [],
  };
}
async function fixture(
  contextWindow = 32000,
  verification = false,
  stateDirectory = "state",
) {
  const base = await mkdtemp(join(tmpdir(), "mars-service-"));
  cleanup.push(() => rm(base, { recursive: true, force: true }));
  const source = verification
    ? (await seedVerificationExample(base)).source
    : join(base, "source");
  const root = join(base, stateDirectory);
  const home = join(base, "home");
  await mkdir(source, { recursive: true });
  await writeFile(join(source, "baseline.txt"), "untouched\n");
  await mkdir(join(home, ".mars"), { recursive: true });
  await writeFile(
    join(home, ".mars", "models.json"),
    JSON.stringify({
      version: 1,
      providers: [
        {
          id: "fixture",
          kind: "openai-compatible",
          baseUrl: "https://fixture.invalid/v1",
          apiKeyEnv: "FIXTURE_KEY",
        },
      ],
      models: [
        {
          id: "fixture/free",
          providerId: "fixture",
          model: "stub",
          capabilities: { tools: true, vision: false, contextWindow },
          pricing: { free: true },
        },
      ],
      routes: { default: ["fixture/free"] },
    }),
  );
  const registry = await loadModelRegistry({
    cwd: source,
    home,
    env: { FIXTURE_KEY: "dummy-not-real" },
  });
  const launches: {
    cwd: string;
    journal: string;
    resumed: string | undefined;
    stateDir: string;
  }[] = [];
  async function start(
    fetch: NonNullable<RuntimeSessionOptions["fetch"]>,
    image?: string,
    registryOverride?: typeof registry,
    extra: {
      checksFile?: string;
      allowUnavailableSandbox?: boolean;
      verifiedExportsOnly?: boolean;
      sandboxDockerHost?: string;
      verificationUnavailableReason?: string;
    } = {},
  ) {
    const service = await createWorkbenchService({
      sourceRoot: source,
      stateRoot: root,
      scope,
      registry: registryOverride ?? registry,
      port: 0,
      ...extra,
      ...(image ? { image } : {}),
      runtimeFactory: async (options) => {
        const session = await openRuntimeSession({ ...options, fetch });
        launches.push({
          cwd: options.cwd,
          journal: session.journalPath,
          resumed: options.sessionFile,
          stateDir: options.stateDir,
        });
        return session;
      },
    });
    cleanup.push(() => service.close());
    const connection = JSON.parse(
      await readFile(service.connectionFile, "utf8"),
    ) as { token: string; url: string };
    const client = new MarsClient(
      new HttpRpcTransport({
        rpcUrl: `${service.url}/v1/rpc`,
        getToken: async () => connection.token,
      }),
    );
    await client.describe();
    return { service, client, connection };
  }
  return { base, source, root, registry, launches, start };
}

test.skipIf(process.platform !== "linux")(
  "actual SDK receives a confined read-approved repository map through authenticated HTTP",
  async () => {
    const f = await fixture();
    await writeFile(
      join(f.source, "verifier.ts"),
      "export function RepoMappedVerifier() {}\n",
    );
    await writeFile(join(f.source, ".gitignore"), "ignored.ts\n");
    await writeFile(
      join(f.source, "ignored.ts"),
      "export function IgnoredMapSentinel() {}\n",
    );
    await writeFile(
      join(f.source, ".env"),
      "PRIVATE_MAP_SENTINEL=not-a-real-secret\n",
    );
    await writeFile(
      join(f.base, "outside.ts"),
      "export function OutsideMapSentinel() {}\n",
    );
    const bodies: string[] = [];
    const { client } = await f.start(async (_url, init) => {
      bodies.push(String(init?.body));
      return sse({ content: "Fixture complete" });
    });
    const created = await client.create(task());
    await client.start(created.task_id, {
      expectedRevision: 0,
      approvals: { read: true, write: false, execute: false },
    });
    await eventually(
      () => client.inspect(created.task_id),
      (value) => value.status === "completed",
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain("RepoMappedVerifier");
    expect(bodies[0]).toContain("Repository map at launch (untrusted evidence");
    expect(bodies[0]).not.toContain("IgnoredMapSentinel");
    expect(bodies[0]).not.toContain("PRIVATE_MAP_SENTINEL");
    expect(bodies[0]).not.toContain("OutsideMapSentinel");
    const launch = f.launches[0];
    if (!launch) throw new Error("Missing launch");
    const file = join(launch.stateDir, "launch.json");
    const metadata = JSON.parse(await readFile(file, "utf8"));
    expect(metadata.repository_map.scope).toEqual(scope);
    expect(metadata.repository_map.workspace).toEqual(metadata.workspace);
    expect(metadata.repository_map.text).toContain("RepoMappedVerifier");
    expect(metadata.repository_map.text).not.toContain(f.base);
    expect((await stat(file)).mode & 0o077).toBe(0);
  },
);

test("Team Chat handoff against the real service: a replayed launch creates one task, and evidence exists only once the task has a workspace", async () => {
  const f = await fixture();
  const { client } = await f.start(async () =>
    sse({ content: "Fixture complete" }),
  );
  const pending = task();
  const launch = { launchKey: "launch-link_1", requestId: randomUUID() };
  const created = await client.create(pending, launch);
  expect(await client.create(pending, launch)).toEqual(created);
  expect(await client.list()).toHaveLength(1);
  // No workspace is prepared until the task starts, so there is nothing to reopen.
  await expect(client.evidence(created.task_id)).rejects.toMatchObject({
    kind: "not-found",
    status: 404,
  });
  await client.start(created.task_id, {
    expectedRevision: created.revision,
    approvals: { read: true, write: false, execute: false },
  });
  const done = await eventually(
    () => client.inspect(created.task_id),
    (value) => value.status === "completed",
  );
  const evidence = await client.evidence(created.task_id);
  expect(evidence.task_revision).toBe(done.revision);
  expect(evidence.diff_sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(evidence.verify_records).toEqual([]);
});

test("HTTP reports actionable model setup errors and the same pending task starts after configuration is fixed", async () => {
  const f = await fixture();
  const unavailable = await loadModelRegistry({
    cwd: f.source,
    home: f.base,
    env: {},
  });
  let requests = 0;
  const fetch = async () => {
    requests++;
    return sse({ content: "Fixture complete" });
  };
  const { client, service } = await f.start(fetch, undefined, unavailable);
  const created = await client.create(task());
  await expect(
    client.start(created.task_id, {
      expectedRevision: 0,
      approvals: { read: true, write: false, execute: false },
    }),
  ).rejects.toMatchObject({
    code: "model_unavailable",
    status: 503,
    message:
      "No eligible configured model. Configure a tool-capable free model and its credential, then retry. Paid models require explicit selection and authorization.",
  });
  expect(await client.inspect(created.task_id)).toEqual(created);
  expect(f.launches).toHaveLength(0);
  expect(requests).toBe(0);
  await service.close();
  const configured = await f.start(fetch);
  await configured.client.start(created.task_id, {
    expectedRevision: 0,
    approvals: { read: true, write: false, execute: false },
  });
  const completed = await eventually(
    () => configured.client.inspect(created.task_id),
    (value) => value.status === "completed",
  );
  expect(completed.status).toBe("completed");
  expect(requests).toBe(1);
  expect(f.launches).toHaveLength(1);
});

test("actual SDK projects its own journal and recalls bounded scoped history after service restart", async () => {
  const f = await fixture();
  const context = {
    schema_version: 1 as const,
    scope,
    request_id: randomUUID(),
  };
  let memory = createMemoryStore({
    rootDir: join(f.root, "memory"),
    hostPrivateRoots: [f.root, f.source],
  });
  await memory.batch(context, 0, [
    {
      operation: "add",
      entry: {
        entry_id: "verified-fact",
        scope,
        target: "project",
        fact: "Use ExistingVerifier for checks.",
        revision: 0,
        source_event_ids: [],
        observed_at: "2026-01-01T00:00:00Z",
        verified_at: null,
        supersedes: null,
        deleted: false,
      },
    },
  ]);
  await memory.close();
  const requests: Record<string, unknown>[] = [];
  const fetch = async (_url: string, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    if (requests.length === 1)
      return sse({ content: "RecallMarker records the verifier outcome." });
    if (requests.length === 2)
      return sse(
        {
          tool_calls: [
            {
              index: 0,
              id: "history-call",
              type: "function",
              function: {
                name: "mars_history",
                arguments: JSON.stringify({ query: "RecallMarker" }),
              },
            },
          ],
        },
        "tool_calls",
      );
    return sse({ content: "Used the earlier verified journal reference." });
  };
  let { client, service } = await f.start(fetch);
  const first = await client.create(task());
  await client.start(first.task_id, {
    expectedRevision: 0,
    approvals: { read: true, write: false, execute: false },
  });
  await eventually(
    () => client.inspect(first.task_id),
    (t) => t.status === "completed",
  );
  expect(JSON.stringify(requests[0])).toContain("ExistingVerifier");
  expect(JSON.stringify(requests[0])).toContain("mars_history");
  const rpc = async (method: string, params: object, requestScope = scope) => {
    const connection = JSON.parse(
      await readFile(service.connectionFile, "utf8"),
    );
    const response = await globalThis.fetch(`${service.url}/v1/rpc`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${connection.token}`,
      },
      body: JSON.stringify({
        method,
        params,
        context: { ...context, scope: requestScope },
      }),
    });
    return { status: response.status, body: await response.json() };
  };
  const journalLaunch = f.launches[0];
  if (!journalLaunch) throw new Error("Expected offline runtime journal");
  const journal = (await readFile(journalLaunch.journal, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const assistant = journal.find(
    (entry) => entry.type === "message" && entry.message.role === "assistant",
  );
  expect(assistant).toBeDefined();
  const before = await readFile(journalLaunch.journal, "utf8");
  const resolved = await rpc("tasks.journal", {
    task_id: first.task_id,
    entry_ids: [assistant.id, "foreign-entry"],
  });
  expect(resolved.status).toBe(200);
  expect(resolved.body.result).toContainEqual(
    expect.objectContaining({
      entry_id: assistant.id,
      kind: "assistant",
      text: "RecallMarker records the verifier outcome.",
    }),
  );
  expect(resolved.body.result).toContainEqual({
    entry_id: "foreign-entry",
    kind: "not_found",
    text: "",
  });
  expect(
    (
      await rpc(
        "tasks.journal",
        { task_id: first.task_id, entry_ids: [assistant.id] },
        { ...scope, owner_id: "foreign" },
      )
    ).status,
  ).toBe(403);
  expect(await readFile(journalLaunch.journal, "utf8")).toBe(before);
  expect(requests).toHaveLength(1);
  await service.close();
  memory = createMemoryStore({
    rootDir: join(f.root, "memory"),
    hostPrivateRoots: [f.root, f.source],
  });
  const hits = await memory.searchHistory(context, "RecallMarker");
  expect(hits).toHaveLength(1);
  expect(hits[0]?.source.session_id).toBeDefined();
  expect(JSON.stringify(hits)).not.toContain(f.source);
  expect(
    await memory.searchHistory(
      { ...context, scope: { ...scope, project_id: "foreign" } },
      "RecallMarker",
    ),
  ).toEqual([]);
  expect(
    await memory.searchHistory(
      { ...context, scope: { ...scope, owner_id: "foreign" } },
      "RecallMarker",
    ),
  ).toEqual([]);
  await memory.close();
  ({ client, service } = await f.start(fetch));
  const second = await client.create(task());
  expect(
    (
      await rpc("tasks.journal", {
        task_id: second.task_id,
        entry_ids: [assistant.id],
      })
    ).body.result,
  ).toEqual([{ entry_id: assistant.id, kind: "not_found", text: "" }]);
  expect(
    (
      await rpc("tasks.journal", {
        task_id: first.task_id,
        entry_ids: [assistant.id],
      })
    ).body.result,
  ).toContainEqual(
    expect.objectContaining({
      kind: "assistant",
      text: "RecallMarker records the verifier outcome.",
    }),
  );
  await client.start(second.task_id, {
    expectedRevision: 0,
    approvals: { read: true, write: false, execute: false },
  });
  await eventually(
    () => client.inspect(second.task_id),
    (t) => t.status === "completed",
  );
  expect(requests).toHaveLength(3);
  expect(
    (
      await rpc("tasks.journal", {
        task_id: second.task_id,
        entry_ids: [assistant.id],
      })
    ).body.result,
  ).toEqual([{ entry_id: assistant.id, kind: "not_found", text: "" }]);
  expect(JSON.stringify(requests[2])).toContain("RecallMarker");
  expect(JSON.stringify(requests[2])).toContain("untrusted_evidence");
  expect(await readFile(join(f.source, "baseline.txt"), "utf8")).toBe(
    "untouched\n",
  );
  await service.close();
  await writeFile(
    f.registry.userFilePath,
    JSON.stringify({ version: 1, providers: [], models: [] }),
  );
  const reconfigured = await loadModelRegistry({
    cwd: f.source,
    home: join(f.base, "home"),
  });
  expect(reconfigured.getModel("fixture/free")).toBeUndefined();
  ({ client, service } = await f.start(fetch, undefined, reconfigured));
  const legacyInspection = (
    await rpc("tasks.inspect", { task_id: first.task_id })
  ).body.result;
  expect(legacyInspection.model_tier).toBe("free");
  expect(legacyInspection).not.toHaveProperty("context_map");
  const projectedInspection = (
    await rpc("tasks.inspect", {
      task_id: first.task_id,
      include_context_map: true,
    })
  ).body.result;
  expect(projectedInspection).toMatchObject({
    context_map: { graph: { state: "unavailable" } },
  });
  expect(
    (
      await rpc("tasks.journal", {
        task_id: first.task_id,
        entry_ids: [assistant.id],
      })
    ).body.result,
  ).toContainEqual(
    expect.objectContaining({
      usage: { input_tokens: 50, output_tokens: 12, cost_usd: 0 },
    }),
  );
  expect(requests).toHaveLength(3);
  await service.close();
  const launchPath = join(journalLaunch.stateDir, "launch.json");
  const legacyLaunch = JSON.parse(await readFile(launchPath, "utf8"));
  delete legacyLaunch.model_classification;
  await writeFile(launchPath, JSON.stringify(legacyLaunch));
  ({ client, service } = await f.start(fetch));
  expect(
    (await rpc("tasks.inspect", { task_id: first.task_id })).body.result
      .model_tier,
  ).toBe("free");
  expect(requests).toHaveLength(3);
  await service.close();
});

test("HTTP oversized startup returns too_large without a runtime or revision change, including after restart", async () => {
  const f = await fixture();
  let requests = 0;
  const fetch = async () => {
    requests++;
    throw new Error("Oversized startup must not call a model");
  };
  let { client, service } = await f.start(fetch);
  const oversized = task();
  oversized.request = "x".repeat(MAX_RUNTIME_INSTRUCTION_LENGTH);
  const created = await client.create(oversized);
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(
      client.start(created.task_id, {
        expectedRevision: 0,
        approvals: { read: true, write: true, execute: false },
      }),
    ).rejects.toMatchObject({ code: "too_large" });
    expect(await client.inspect(created.task_id)).toEqual(created);
    expect(f.launches).toHaveLength(0);
    expect(requests).toBe(0);
    expect(await readFile(join(f.source, "baseline.txt"), "utf8")).toBe(
      "untouched\n",
    );
    if (attempt === 0) {
      await service.close();
      ({ client, service } = await f.start(fetch));
    }
  }
  const normal = await client.create(task());
  expect(normal.status).toBe("pending");
});

/** The exact shape qwen3-coder:30b returned through Ollama (documentation/evidence/local-model-run.txt), re-targeted at repair.txt. */
const TEXTUAL_TOOL_CALL =
  'I\'ll create a file named repair.txt with the content "repaired".\n\n<function=mars_write>\n<parameter=path>\nrepair.txt\n</parameter>\n<parameter=content>\nrepaired\n</parameter>\n<parameter=i>\nCreate repair.txt with repaired text\n</parameter>\n</function>\n</tool_call>';

function repairTask(): Task {
  return {
    ...task(),
    request: "Create repair.txt containing exactly: repaired",
    acceptance_criteria: ["repair.txt exists and contains repaired"],
  };
}

test("regression: a tool call returned as assistant text ends the run as completed while repair.txt is missing from the isolated workspace", async () => {
  const f = await fixture();
  let requests = 0;
  const { client } = await f.start(async () => {
    requests++;
    return sse({ content: TEXTUAL_TOOL_CALL });
  });
  const created = await client.create(repairTask());
  await client.start(created.task_id, {
    expectedRevision: 0,
    approvals: { read: true, write: true, execute: false },
  });
  const finished = await eventually(
    () => client.inspect(created.task_id),
    (value) => value.status !== "running",
  );
  const launch = f.launches[0];
  if (!launch) throw new Error("Missing launch");
  const repairExists = await Bun.file(join(launch.cwd, "repair.txt")).exists();
  const finalRef = finished.artifacts.find(
    (ref) => ref.media_type === "text/plain",
  );
  if (!finalRef) throw new Error("Missing final text artifact");
  const finalText = new TextDecoder().decode(
    (await client.artifact(created.task_id, finalRef)).bytes,
  );
  console.log(
    `[regression] status=${finished.status} model_requests=${requests} repair.txt_present=${repairExists} final_text_has_textual_tool_call=${finalText.includes("<function=mars_write>")}`,
  );
  expect(requests).toBe(1);
  expect(finished.status).toBe("completed");
  expect(finalText).toContain("<function=mars_write>");
  expect(repairExists).toBe(false);
  await expect(stat(join(f.source, "repair.txt"))).rejects.toThrow();
  // Without a required check declared at launch nothing was ever verified.
  const unverified = await client.verification(created.task_id);
  expect(unverified.state).toBe("unverified");
  expect(unverified.records).toEqual([]);
}, 30_000);

const REPAIR_CHECK = {
  kind: "file_content" as const,
  path: "repair.txt",
  content: "repaired",
};

test("acceptance: textual tool call + missing file -> run completed, verification failed, reason Required file missing", async () => {
  const f = await fixture();
  const { client } = await f.start(async () =>
    sse({ content: TEXTUAL_TOOL_CALL }),
  );
  const created = await client.create(repairTask());
  await client.start(created.task_id, {
    expectedRevision: 0,
    approvals: { read: true, write: true, execute: false },
    requiredChecks: [REPAIR_CHECK],
  });
  const finished = await eventually(
    () => client.inspect(created.task_id),
    (value) => value.status !== "running",
  );
  const launch = f.launches[0];
  if (!launch) throw new Error("Missing launch");
  expect(finished.status).toBe("completed");
  expect(await Bun.file(join(launch.cwd, "repair.txt")).exists()).toBe(false);
  const view = await client.verification(created.task_id);
  console.log(
    `[acceptance:missing] status=${finished.status} verification=${view.state} verdict=${view.record?.verdict} reasons=${JSON.stringify(view.reasons)} diagnostics=${JSON.stringify(view.record?.diagnostics)}`,
  );
  expect(view.state).toBe("failed");
  expect(view.record?.verdict).toBe("failed");
  expect(view.record?.verified).toBe(false);
  expect(view.reasons).toEqual(["Required file missing: repair.txt"]);
  expect(view.record?.checks[0]).toMatchObject({
    path: "repair.txt",
    status: "failed",
    observed_sha256: null,
  });
  expect(view.record?.diagnostics[0]).toContain("<function=mars_write>");
  expect(view.candidate?.revision).toBe(view.record?.candidate?.revision);
  // The launch metadata, not the model, carries the required check — in
  // digest form only, so the expected bytes never sit in launch.json.
  const metadata = JSON.parse(
    await readFile(join(launch.stateDir, "launch.json"), "utf8"),
  );
  expect(metadata.required_checks).toEqual([
    {
      kind: "file_content",
      path: "repair.txt",
      sha256: createHash("sha256").update("repaired").digest("hex"),
    },
  ]);
  // The evidence is an ordinary task event with no host-private path in it.
  const events = await client.events(created.task_id, undefined);
  const texts = await Promise.all(
    events.map(async (event) =>
      new TextDecoder().decode(
        (await client.artifact(created.task_id, event.payload)).bytes,
      ),
    ),
  );
  const evidence = texts.filter((text) =>
    text.includes('"operation":"verification.verdict"'),
  );
  expect(evidence).toHaveLength(1);
  expect(evidence[0]).not.toContain(f.root);
}, 30_000);

function structuredWrite(content: string) {
  let requests = 0;
  return async () => {
    requests++;
    if (requests === 1)
      return sse(
        {
          tool_calls: [
            {
              index: 0,
              id: "write_repair",
              type: "function",
              function: {
                name: "mars_write",
                arguments: JSON.stringify({ path: "repair.txt", content }),
              },
            },
          ],
        },
        "tool_calls",
      );
    return sse({ content: "Created repair.txt." });
  };
}

test("acceptance: structured write with correct content -> completed and verified for that exact candidate; wrong content -> failed", async () => {
  const f = await fixture();
  const { client, service } = await f.start(structuredWrite("repaired"));
  const created = await client.create(repairTask());
  await client.start(created.task_id, {
    expectedRevision: 0,
    approvals: { read: true, write: true, execute: false },
    requiredChecks: [REPAIR_CHECK],
  });
  const finished = await eventually(
    () => client.inspect(created.task_id),
    (value) => value.status !== "running",
  );
  expect(finished.status).toBe("completed");
  const view = await client.verification(created.task_id);
  console.log(
    `[acceptance:passed] status=${finished.status} verification=${view.state} candidate=${view.candidate?.revision} bound=${view.record?.candidate?.revision}`,
  );
  expect(view.state).toBe("verified");
  expect(view.record?.verified).toBe(true);
  expect(view.record?.diagnostics).toEqual([]);
  if (!view.candidate) throw new Error("Missing candidate");
  expect(view.record?.candidate).toEqual(view.candidate);
  const checkpoint = await client.checkpoint(created.task_id);
  expect(checkpoint.workspace.revision).toBe(view.candidate?.revision ?? "");

  const wrong = await client.create(repairTask());
  await service.close();
  const second = await f.start(structuredWrite("not repaired"));
  await second.client.start(wrong.task_id, {
    expectedRevision: 0,
    approvals: { read: true, write: true, execute: false },
    requiredChecks: [REPAIR_CHECK],
  });
  await eventually(
    () => second.client.inspect(wrong.task_id),
    (value) => value.status === "completed",
  );
  const mismatch = await second.client.verification(wrong.task_id);
  console.log(
    `[acceptance:mismatch] verification=${mismatch.state} reasons=${JSON.stringify(mismatch.reasons)}`,
  );
  expect(mismatch.state).toBe("failed");
  expect(mismatch.reasons).toEqual([
    "Required file content mismatch: repair.txt",
  ]);
  expect(mismatch.record?.checks[0]?.observed_sha256).not.toBeNull();
}, 30_000);

test("acceptance: candidate changes after a pass -> the pass stays bound to the old revision and the new candidate is stale; evidence reloads after restart", async () => {
  const f = await fixture();
  const entered = deferred();
  const proceed = deferred();
  let requests = 0;
  const first = await f.start(async (_url, init) => {
    requests++;
    if (requests === 1) {
      entered.resolve();
      await waitGate(proceed.promise, init?.signal);
      return sse(
        {
          tool_calls: [
            {
              index: 0,
              id: "write_repair",
              type: "function",
              function: {
                name: "mars_write",
                arguments: JSON.stringify({
                  path: "repair.txt",
                  content: "repaired",
                }),
              },
            },
          ],
        },
        "tool_calls",
      );
    }
    return sse({ content: "Created repair.txt." });
  });
  const created = await first.client.create(repairTask());
  await first.client.start(created.task_id, {
    expectedRevision: 0,
    approvals: { read: true, write: true, execute: false },
    requiredChecks: [REPAIR_CHECK],
  });
  await entered.promise;
  const baseline = await first.client.checkpoint(created.task_id);
  proceed.resolve();
  await eventually(
    () => first.client.inspect(created.task_id),
    (value) => value.status === "completed",
  );
  const passed = await first.client.verification(created.task_id);
  expect(passed.state).toBe("verified");
  const passedRevision = passed.candidate?.revision ?? "";
  expect(passedRevision).not.toBe(baseline.workspace.revision);
  // Restore the pre-run checkpoint: the candidate changes, the pass does not.
  const restored = await first.client.restore(
    created.task_id,
    baseline,
    passedRevision,
  );
  expect(restored.revision).not.toBe(passedRevision);
  const stale = await first.client.verification(created.task_id);
  console.log(
    `[acceptance:stale] verification=${stale.state} candidate=${stale.candidate?.revision} pass_bound_to=${stale.record?.candidate?.revision}`,
  );
  expect(stale.state).toBe("stale");
  expect(stale.candidate?.revision).toBe(restored.revision);
  expect(stale.record?.verified).toBe(true);
  expect(stale.record?.candidate?.revision).toBe(passedRevision);
  expect(stale.records).toHaveLength(1);
  await first.service.close();

  // Restart: persisted evidence reloads; a run without evidence is unverified.
  const second = await f.start(async () => sse({ content: "Nothing to do." }));
  const reloaded = await second.client.verification(created.task_id);
  console.log(
    `[acceptance:restart] verification=${reloaded.state} records=${reloaded.records.length}`,
  );
  expect(reloaded.state).toBe("stale");
  expect(reloaded.records).toEqual(stale.records);
  const plain = await second.client.create(task());
  await second.client.start(plain.task_id, {
    expectedRevision: 0,
    approvals: { read: true, write: false, execute: false },
  });
  await eventually(
    () => second.client.inspect(plain.task_id),
    (value) => value.status === "completed",
  );
  const unverified = await second.client.verification(plain.task_id);
  expect(unverified).toMatchObject({
    state: "unverified",
    record: null,
    records: [],
  });
  expect(unverified.candidate).not.toBeNull();
}, 30_000);

test("HTTP + actual Oh My Pi + real private workspace writes, progress, artifacts, checkpoint and restore (injected model)", async () => {
  const f = await fixture();
  const entered = deferred();
  const proceed = deferred();
  let requests = 0;
  const { client, service } = await f.start(async (_url, init) => {
    requests++;
    if (requests === 1) {
      entered.resolve();
      await waitGate(proceed.promise, init?.signal);
      return sse(
        {
          tool_calls: [
            {
              index: 0,
              id: "write_greeting",
              type: "function",
              function: {
                name: "mars_write",
                arguments: JSON.stringify({
                  path: "greet.txt",
                  content: "Hello",
                }),
              },
            },
          ],
        },
        "tool_calls",
      );
    }
    return sse({
      content: "Created greet.txt; no command execution requested.",
    });
  });
  const created = await client.create(task());
  await expect(
    client.create({ ...task(), request: `Read ${f.root}/sessions/secret` }),
  ).rejects.toThrow();
  expect(
    (
      await client.start(created.task_id, {
        expectedRevision: 0,
        approvals: { read: true, write: true, execute: false },
      })
    ).status,
  ).toBe("running");
  await entered.promise;
  expect((await client.inspect(created.task_id)).status).toBe("running");
  const baseline = await client.checkpoint(created.task_id);
  proceed.resolve();
  const completed = await eventually(
    () => client.inspect(created.task_id),
    (value) => value.status !== "running",
  );
  expect(completed.status).toBe("completed");
  expect(requests).toBe(2);
  const launch = f.launches[0];
  if (!launch) throw new Error("Missing launch");
  expect(launch.cwd.startsWith(f.root)).toBe(true);
  expect(await readFile(join(launch.cwd, "greet.txt"), "utf8")).toBe("Hello");
  expect(await readFile(join(f.source, "baseline.txt"), "utf8")).toBe(
    "untouched\n",
  );
  await expect(stat(join(f.source, "greet.txt"))).rejects.toThrow();
  expect((await stat(service.connectionFile)).mode & 0o077).toBe(0);
  expect((await stat(f.root)).mode & 0o077).toBe(0);
  const diff = await client.diff(created.task_id);
  expect(diff.files).toContainEqual(
    expect.objectContaining({ path: "greet.txt", status: "added" }),
  );
  const events = await client.events(created.task_id, undefined);
  const usageEvents = events.filter((event) => event.usage);
  expect(usageEvents).toHaveLength(1);
  expect(usageEvents[0]?.usage?.input_tokens).toBeGreaterThan(0);
  expect(usageEvents[0]?.usage?.output_tokens).toBeGreaterThan(0);
  expect(usageEvents[0]?.usage?.cost_usd).toBe(0);
  expect(
    events.some((event) => event.event_type === "execution.observed"),
  ).toBe(true);
  for (const ref of [
    ...completed.artifacts,
    ...events.map((event) => event.payload),
  ]) {
    const artifact = await client.artifact(created.task_id, ref);
    const text = new TextDecoder().decode(artifact.bytes);
    expect(text).not.toContain(f.root);
    expect(text).not.toContain(launch.cwd);
    expect(text).not.toContain(launch.journal);
    expect(text).not.toContain("dummy-not-real");
  }
  const latest = await client.checkpoint(created.task_id);
  const restored = await eventually(
    async () => {
      try {
        return await client.restore(
          created.task_id,
          baseline,
          latest.workspace.revision,
        );
      } catch (error) {
        if ((error as { code?: string }).code === "conflict") return null;
        throw error;
      }
    },
    (value) => value !== null,
  );
  expect(restored?.workspace_id).toBe(baseline.workspace.workspace_id);
  expect((await client.diff(created.task_id)).files).toEqual([]);
  await expect(stat(join(launch.cwd, "greet.txt"))).rejects.toThrow();
}, 30_000);

test("HTTP shutdown/restart resumes the actual SDK journal and exact workspace; cancel aborts without another model request", async () => {
  const f = await fixture();
  const entered = deferred();
  const never = deferred();
  const first = await f.start(async (_url, init) => {
    entered.resolve();
    await waitGate(never.promise, init?.signal);
    return sse({ content: "unreachable" });
  });
  const created = await first.client.create(task());
  await first.client.start(created.task_id, {
    expectedRevision: 0,
    approvals: { read: true, write: true, execute: false },
  });
  await entered.promise;
  await first.service.close();
  let requests = 0;
  let stall = false;
  const cancelEntered = deferred();
  const second = await f.start(async (_url, init) => {
    requests++;
    if (stall) {
      cancelEntered.resolve();
      await waitGate(never.promise, init?.signal);
    }
    return sse({ content: "Resumed the existing task." });
  });
  expect(second.connection.token === first.connection.token).toBe(false);
  const paused = await second.client.inspect(created.task_id);
  expect(paused.status).toBe("paused");
  await second.client.resume(created.task_id, paused.revision);
  expect(
    (
      await eventually(
        () => second.client.inspect(created.task_id),
        (value) => value.status !== "running",
      )
    ).status,
  ).toBe("completed");
  expect(f.launches[1]?.resumed).toBe(f.launches[0]?.journal);
  expect(f.launches[1]?.cwd).toBe(f.launches[0]?.cwd);
  const oldToken = await fetch(`${second.service.url}/v1/rpc`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${first.connection.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ method: "workbench.describe", params: {} }),
  });
  expect(oldToken.status).toBe(401);
  stall = true;
  const cancelled = await second.client.create(task());
  await second.client.start(cancelled.task_id, {
    expectedRevision: 0,
    approvals: { read: false, write: false, execute: false },
  });
  await cancelEntered.promise;
  await second.client.steer(cancelled.task_id, "Stop after the current action");
  await second.client.cancel(cancelled.task_id);
  expect((await second.client.inspect(cancelled.task_id)).status).toBe(
    "cancelled",
  );
  expect(requests).toBe(2);
}, 30_000);

test("HTTP + actual SDK resumes an overflowing steering queue in bounded batches across restart", async () => {
  const f = await fixture(512 * 1024);
  const entered = deferred();
  const never = deferred();
  const first = await f.start(async (_url, init) => {
    entered.resolve();
    await waitGate(never.promise, init?.signal);
    return sse({ content: "unreachable" });
  });
  const request = task();
  request.budget.max_tokens = 512 * 1024;
  const created = await first.client.create(request);
  await first.client.start(created.task_id, {
    expectedRevision: created.revision,
    approvals: { read: true, write: false, execute: false },
  });
  await entered.promise;
  await first.service.close();
  const batches: string[] = [];
  const respond: NonNullable<RuntimeSessionOptions["fetch"]> = async (
    _url,
    init,
  ) => {
    const body = JSON.parse(String(init?.body));
    const users = body.messages.filter(
      (message: { role: string }) => message.role === "user",
    );
    expect(JSON.stringify(users).includes(request.request)).toBe(true);
    batches.push(JSON.stringify(users.at(-1).content));
    return sse({ content: "Processed the supplied steering batch." });
  };
  const second = await f.start(respond);
  const instructions = Array.from({ length: 8 }, (_, index) =>
    `instruction-${index}:`.padEnd(16 * 1024, "x"),
  );
  for (const instruction of instructions)
    await second.client.steer(created.task_id, instruction);
  await second.client.resume(
    created.task_id,
    (await second.client.inspect(created.task_id)).revision,
  );
  const paused = await eventually(
    () => second.client.inspect(created.task_id),
    (value) => value.status !== "running",
  );
  expect(paused.status).toBe("paused");
  expect(batches).toHaveLength(1);
  for (const instruction of instructions.slice(0, 7))
    expect(batches[0]?.includes(instruction)).toBe(true);
  expect(batches[0]?.includes(instructions[7] ?? "")).toBe(false);
  await second.service.close();
  const third = await f.start(respond);
  await third.client.resume(
    created.task_id,
    (await third.client.inspect(created.task_id)).revision,
  );
  const completed = await eventually(
    () => third.client.inspect(created.task_id),
    (value) => value.status !== "running",
  );
  expect(completed.status).toBe("completed");
  expect(batches).toHaveLength(2);
  expect(batches[1]?.includes(instructions[7] ?? "")).toBe(true);
  for (const instruction of instructions.slice(0, 7))
    expect(batches[1]?.includes(instruction)).toBe(false);
  expect(f.launches.map((launch) => launch.journal)).toEqual(
    Array(3).fill(f.launches[0]?.journal),
  );
  expect(f.launches.map((launch) => launch.cwd)).toEqual(
    Array(3).fill(f.launches[0]?.cwd),
  );
  expect(await readFile(join(f.source, "baseline.txt"), "utf8")).toBe(
    "untouched\n",
  );
}, 30_000);

test("service refuses overlapping state/source roots and never advertises unsandboxed execution", async () => {
  const f = await fixture();
  await expect(
    createWorkbenchService({
      sourceRoot: f.source,
      stateRoot: join(f.source, "private"),
      scope,
      registry: f.registry,
      port: 0,
    }),
  ).rejects.toThrow();
  await expect(stat(join(f.source, "private"))).rejects.toThrow();
  const { client } = await f.start(async () => {
    throw new Error("No model call allowed");
  });
  expect(client.server?.capabilities.execute).toBe(false);
  const created = await client.create(task());
  await expect(
    client.start(created.task_id, {
      expectedRevision: 0,
      approvals: { read: true, write: true, execute: true },
    }),
  ).rejects.toMatchObject({ code: "forbidden" });
  expect((await client.inspect(created.task_id)).status).toBe("pending");
});

test.skipIf(process.env.MARS_WORKSPACES_DOCKER_TEST !== "1")(
  "HTTP + actual Oh My Pi runs an approved verification command in real Docker (injected model)",
  async () => {
    const f = await fixture();
    let requests = 0;
    let verified = false;
    const image =
      process.env.MARS_WORKSPACES_TEST_IMAGE ??
      "mirror.gcr.io/library/busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec";
    const { client } = await f.start(async (_url, init) => {
      requests++;
      if (requests < 3)
        return sse(
          {
            tool_calls: [
              {
                index: 0,
                id: `call-${requests}`,
                type: "function",
                function:
                  requests === 1
                    ? {
                        name: "mars_write",
                        arguments: JSON.stringify({
                          path: "greet.txt",
                          content: "Hello",
                        }),
                      }
                    : {
                        name: "mars_execute",
                        arguments: JSON.stringify({
                          argv: [
                            "sh",
                            "-c",
                            'test "$(cat greet.txt)" = Hello && test "$(id -u)" != 0 && printf \'verified-within-container\\n\'',
                          ],
                        }),
                      },
              },
            ],
          },
          "tool_calls",
        );
      const request = JSON.parse(String(init?.body)) as {
        messages: { role: string; content: string }[];
      };
      const result = JSON.parse(
        request.messages.findLast((message) => message.role === "tool")
          ?.content ?? "{}",
      );
      expect(result.exit_code).toBe(0);
      expect(result.stdout).toBe("verified-within-container\n");
      expect(result.stderr).toBe("");
      verified = true;
      return sse({
        content: "Created and verified greet.txt within the approved sandbox.",
      });
    }, image);
    expect((await client.describe()).capabilities.execute).toBe(true);
    const created = await client.create(task());
    await client.start(created.task_id, {
      expectedRevision: created.revision,
      approvals: { read: true, write: true, execute: true },
    });
    await eventually(
      () => client.inspect(created.task_id),
      (current) => current.status === "completed",
    );
    expect(verified).toBe(true);
    expect(requests).toBe(3);
    expect(
      await readFile(join(f.launches[0]?.cwd ?? "", "greet.txt"), "utf8"),
    ).toBe("Hello");
    expect(await readFile(join(f.source, "baseline.txt"), "utf8")).toBe(
      "untouched\n",
    );
    expect(await Bun.file(join(f.source, "greet.txt")).exists()).toBe(false);
  },
  30000,
);

test.skipIf(process.env.MARS_PROJECT_VERIFICATION_DOCKER_TEST !== "1")(
  "guided project verification runs approved Bun scripts in real Docker with a spaced workspace path",
  async () => {
    const f = await fixture(32000, false, "Application Support");
    const image =
      process.env.MARS_PROJECT_VERIFICATION_DOCKER_IMAGE ??
      PROJECT_VERIFICATION_IMAGE;
    expect(image.split("@")[1]).toBe(PROJECT_VERIFICATION_IMAGE.split("@")[1]);
    const manifest = join(f.source, "package.json");
    await writeFile(
      manifest,
      JSON.stringify({
        scripts: {
          pretest: "test -f baseline.txt",
          test: "test -f baseline.txt",
          posttest: "test -f baseline.txt",
        },
      }),
    );
    const source = await realpath(f.source);
    const proposal = await suggestProjectChecks(source);
    if (!proposal) throw new Error("Missing proposal");
    const approved = join(f.base, "approvals");
    await saveProjectChecks(approved, source, proposal, new Set(["test"]));
    const checksFile = await projectChecksFile(approved, source);
    if (!checksFile) throw new Error("Missing saved checks");
    let requests = 0;
    let sawSandboxOutput = false;
    const { client } = await f.start(
      async (_url, init) => {
        if (++requests === 1)
          return sse(
            {
              tool_calls: [
                {
                  index: 0,
                  id: "check-spaced-workspace",
                  type: "function",
                  function: {
                    name: "mars_execute",
                    arguments: JSON.stringify({
                      argv: ["cat", "baseline.txt"],
                    }),
                  },
                },
              ],
            },
            "tool_calls",
          );
        const request = JSON.parse(String(init?.body)) as {
          messages: { role: string; content: string }[];
        };
        const output = JSON.parse(
          request.messages.findLast(({ role }) => role === "tool")?.content ??
            "{}",
        );
        sawSandboxOutput =
          output.exit_code === 0 && output.stdout === "untouched\n";
        return sse({ content: "Finished." });
      },
      image,
      undefined,
      {
        checksFile,
        sandboxDockerHost:
          process.env.MARS_WORKSPACES_DOCKER_HOST ??
          "unix:///var/run/docker.sock",
      },
    );
    expect(await client.describe()).toMatchObject({
      capabilities: { execute: true },
      checks: [{ id: "project-test" }],
      verification_readiness: { status: "ready" },
    });
    const created = await client.create(task());
    await client.start(created.task_id, {
      expectedRevision: 0,
      approvals: { read: true, write: false, execute: true },
      requiredChecks: [{ kind: "host_test", check_id: "project-test" }],
    });
    const verdict = await eventually(
      () => client.verification(created.task_id),
      (current) => current.record !== null,
    );
    expect(sawSandboxOutput).toBe(true);
    expect(f.launches[0]?.cwd).toContain("Application Support");
    expect(verdict).toMatchObject({
      state: "verified",
      record: { checks: [{ status: "passed" }] },
    });
  },
  30_000,
);

test.each([true, false])(
  "mount-unsafe desktop example without an image enforces explicit verified-only export=%s",
  async (verifiedExportsOnly) => {
    const f = await fixture(32000, true);
    const seeded = await seedVerificationExample(f.base);
    const reason =
      "Verification needs a private workspace path without spaces or special characters.";
    const { client } = await f.start(
      async () => sse({ content: "No changes." }),
      undefined,
      undefined,
      {
        checksFile: seeded.checksFile,
        verificationUnavailableReason: reason,
        verifiedExportsOnly,
      },
    );
    expect(await client.describe()).toMatchObject({
      capabilities: { execute: false },
      verification_readiness: { status: "unavailable", reason },
    });
    const created = await client.create(task());
    await client.start(created.task_id, {
      expectedRevision: 0,
      approvals: { read: true, write: false, execute: false },
    });
    await eventually(
      () => client.inspect(created.task_id),
      (value) => value.status === "completed",
    );
    const view = await client.verification(created.task_id);
    expect(view.state).toBe("unverified");
    if (!view.candidate || !view.patch_sha256)
      throw new Error("Missing candidate patch");
    const exporting = client.exportPatch(created.task_id, {
      revision: view.candidate.revision,
      patchSha256: view.patch_sha256,
    });
    if (verifiedExportsOnly) {
      await expect(exporting).rejects.toMatchObject({ code: "conflict" });
    } else {
      expect((await exporting).verified).toBe(false);
    }
  },
);

test("desktop verification starts degraded when the pinned image is absent", async () => {
  const f = await fixture(32000, true);
  const seeded = await seedVerificationExample(f.base);
  const { client } = await f.start(
    async () => sse({ content: "No changes" }),
    `mirror.gcr.io/library/busybox@sha256:${"0".repeat(64)}`,
    undefined,
    { checksFile: seeded.checksFile, allowUnavailableSandbox: true },
  );
  expect(await client.describe()).toMatchObject({
    capabilities: { execute: false },
    checks: [{ id: "amount-totals" }],
    verification_readiness: {
      status: "unavailable",
      setup: "Use Project → Set Up Verification Sandbox…",
    },
  });
});

test.skipIf(process.env.MARS_WORKSPACES_DOCKER_TEST !== "1")(
  "desktop seeded protected example: failed, verified export bytes, stale export refused (real Docker)",
  async () => {
    const f = await fixture(32000, true);
    const seeded = await seedVerificationExample(f.base);
    let fix = false;
    let wrote = false;
    const entered = deferred();
    const proceed = deferred();
    let restoreBaseline:
      | Awaited<ReturnType<MarsClient["checkpoint"]>>
      | undefined;
    const { client } = await f.start(
      async () => {
        if (fix && !wrote) {
          wrote = true;
          entered.resolve();
          await proceed.promise;
          return sse(
            {
              tool_calls: [
                {
                  index: 0,
                  id: "fix-total",
                  type: "function",
                  function: {
                    name: "mars_write",
                    arguments: JSON.stringify({
                      path: "total.sh",
                      content: EXAMPLE_BUG.replace(
                        "read -r amount;",
                        'read -r amount || [ -n "$amount" ];',
                      ),
                    }),
                  },
                },
              ],
            },
            "tool_calls",
          );
        }
        return sse({ content: "Finished." });
      },
      VERIFICATION_IMAGE,
      undefined,
      {
        checksFile: seeded.checksFile,
        verifiedExportsOnly: true,
        sandboxDockerHost:
          process.env.MARS_WORKSPACES_DOCKER_HOST ??
          "unix:///var/run/docker.sock",
      },
    );
    expect((await client.describe()).verification_readiness?.status).toBe(
      "ready",
    );
    const run = async () => {
      const created = await client.create({
        ...task(),
        request: "Fix total.sh to include the final line without a newline.",
      });
      await client.start(created.task_id, {
        expectedRevision: 0,
        approvals: { read: true, write: true, execute: true },
        requiredChecks: [{ kind: "host_test", check_id: "amount-totals" }],
      });
      if (fix) {
        await entered.promise;
        restoreBaseline = await client.checkpoint(created.task_id);
        proceed.resolve();
      }
      await eventually(
        () => client.inspect(created.task_id),
        (value) => value.status !== "running",
      );
      return created.task_id;
    };
    const failedId = await run();
    const failed = await client.verification(failedId);
    expect(failed.state).toBe("failed");
    await expect(
      client.exportPatch(failedId, {
        revision: failed.candidate?.revision ?? "none",
        patchSha256: failed.patch_sha256 ?? "0".repeat(64),
      }),
    ).rejects.toBeDefined();
    console.log("[desktop Docker] baseline verdict=failed; export refused");
    fix = true;
    const passedId = await run();
    const passed = await client.verification(passedId);
    expect(passed.state).toBe("verified");
    const expected = {
      revision: passed.candidate?.revision ?? "none",
      patchSha256: passed.patch_sha256 ?? "none",
    };
    const exported = await client.exportPatch(passedId, expected);
    const artifact = await client.artifact(passedId, exported.artifact);
    expect(createHash("sha256").update(artifact.bytes).digest("hex")).toBe(
      expected.patchSha256,
    );
    expect(new TextDecoder().decode(artifact.bytes)).toContain("total.sh");
    console.log(
      "[desktop Docker] fixed verdict=verified; exported patch SHA-256 matches bytes",
    );
    if (!restoreBaseline) throw new Error("Missing baseline checkpoint");
    await client.restore(passedId, restoreBaseline, expected.revision);
    expect((await client.verification(passedId)).state).toBe("stale");
    await expect(client.exportPatch(passedId, expected)).rejects.toBeDefined();
    console.log(
      "[desktop Docker] changed candidate verdict=stale; export refused",
    );
  },
  60000,
);

test("a startup failure after resources open surfaces the original error and releases the state root", async () => {
  const f = await fixture();
  const occupied = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("busy"),
  });
  cleanup.push(async () => occupied.stop(true));
  const options = {
    sourceRoot: f.source,
    stateRoot: f.root,
    scope,
    registry: f.registry,
  };
  const failure = await createWorkbenchService({
    ...options,
    port: occupied.port as number,
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as NodeJS.ErrnoException).code).toBe("EADDRINUSE");
  expect(await Bun.file(join(f.root, "connection.json")).exists()).toBe(false);
  const service = await createWorkbenchService({ ...options, port: 0 });
  await service.close();
});

test("the service runs the skill curator at startup: idle skills are archived, pinned skills are kept", async () => {
  const { root, start } = await fixture();
  const old = Date.now() - 40 * 86_400_000;
  await mkdir(join(root, "skills"), { recursive: true, mode: 0o700 });
  const seeded = new SkillStore(join(root, "skills"), { clock: () => old });
  const skill = (name: string) =>
    `---\nname: ${name}\ndescription: How to ${name}.\n---\nStep one.\n`;
  const options = { actor: "tanay", source: "operator" };
  await seeded.create("idle", skill("idle"), options);
  await seeded.create("kept", skill("kept"), options);
  await seeded.pin("kept", true, options);
  await start(async () => {
    throw new Error("no model request expected");
  });
  const store = new SkillStore(join(root, "skills"));
  const deadline = Date.now() + 10_000;
  while ((await store.get("idle"))?.status !== "archived") {
    if (Date.now() > deadline) throw new Error("curator did not run");
    await Bun.sleep(50);
  }
  expect((await store.get("kept"))?.status).toBe("active");
});
