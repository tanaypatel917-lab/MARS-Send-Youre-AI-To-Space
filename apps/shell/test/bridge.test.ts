import { expect, test } from "bun:test";
import { serveWorkbench } from "@mars/workbench";
import {
  createFixtureOperations,
  type FixtureData,
} from "../scripts/fixture-workbench";
import { createBridge } from "../src/main/bridge";
import { createLoopbackTransport, TransportError } from "../src/main/transport";
import { createController } from "../src/renderer/controller";
import {
  BRIDGE_ERROR_MESSAGES,
  type BridgeErrorKind,
  bridgeFailure,
  READ_METHODS,
  type ShellBridge,
} from "../src/shared/methods";
import { findAll, MiniDocument } from "./mini-dom";
import { loadFixtureData } from "./test-utils";

const TOKEN = "fixture-token-0123456789abcdefghijklmnopqrstuvwxyz";

test("size errors distinguish task start from patch export", async () => {
  const data = await loadFixtureData();
  const bridge = createBridge({
    transport: {
      async send({ method }) {
        if (method === "workbench.describe") return data.describe;
        throw new TransportError("too_large");
      },
    },
    connectionScope: data.describe.scope,
  });
  expect(
    await bridge.call("tasks.start", {
      task_id: "task",
      expected_revision: 0,
      approvals: { read: true, write: true, execute: false },
    }),
  ).toMatchObject({
    ok: false,
    error: {
      kind: "too_large",
      message: expect.stringContaining("task instructions are too large"),
    },
  });
  expect(
    await bridge.call("tasks.export", {
      task_id: "task",
      expected_revision: "r1",
      expected_patch_sha256: "0".repeat(64),
    }),
  ).toMatchObject({
    ok: false,
    error: {
      kind: "too_large",
      message: expect.stringContaining("patch is too large"),
    },
  });
});

test("native describe forwards paid-pricing opt-in over real loopback RPC without changing the legacy handshake", async () => {
  const data = await loadFixtureData();
  const api = createFixtureOperations(data);
  const rates = [
    {
      model_id: "fixture/paid",
      provider_id: "fixture",
      input_per_million_usd: 3,
      output_per_million_usd: 15,
    },
  ];
  api.describe = async (options) => ({
    ...data.describe,
    ...(options?.include_paid_models ? { paid_models: rates } : {}),
  });
  const server = serveWorkbench({ api, token: TOKEN, port: 0 });
  try {
    const bridge = createBridge({
      transport: createLoopbackTransport({
        url: `http://127.0.0.1:${server.port}`,
        token: TOKEN,
      }),
      connectionScope: data.describe.scope,
    });
    const legacy = await bridge.call("workbench.describe", {});
    expect(legacy.ok).toBe(true);
    expect(legacy.ok && "paid_models" in (legacy.result as object)).toBe(false);
    expect(
      await bridge.call("workbench.describe", { include_paid_models: true }),
    ).toMatchObject({ ok: true, result: { paid_models: rates } });
    expect(await bridge.call("workbench.describe", {})).toMatchObject({
      ok: true,
      result: data.describe,
    });
  } finally {
    await server.stop(true);
  }
});

async function runningServer(data: FixtureData, token = TOKEN) {
  const server = serveWorkbench({
    api: createFixtureOperations(data),
    token,
    port: 0,
  });
  return {
    server,
    url: `http://127.0.0.1:${server.port}`,
  };
}

test("real loopback workbench serves all nine read methods through the bridge", async () => {
  const data = (await loadFixtureData()) as FixtureData;
  const { server, url } = await runningServer(data);
  try {
    const bridge = createBridge({
      transport: createLoopbackTransport({ url, token: TOKEN }),
      connectionScope: {
        owner_id: data.describe.scope.owner_id,
        project_id: data.describe.scope.project_id,
      },
      requestId: () => "fixture-test",
    });
    const taskId = "fixture-completed-verified";
    const task = data.tasks.find((candidate) => candidate.task_id === taskId);
    const calls: [string, unknown][] = [
      ["workbench.describe", {}],
      ["tasks.list", {}],
      ["tasks.inspect", { task_id: taskId }],
      ["tasks.events", { task_id: taskId }],
      ["tasks.artifact", { task_id: taskId, artifact: task?.artifacts[0] }],
      ["tasks.diff", { task_id: taskId }],
      ["tasks.verification", { task_id: taskId }],
      ["tasks.evidence", { task_id: taskId }],
      [
        "tasks.journal",
        { task_id: taskId, entry_ids: ["fixture-journal-entry"] },
      ],
    ];
    for (const [method, params] of calls) {
      const result = await bridge.call(method, params);
      expect(result.ok).toBe(true);
    }
    const tamperedRef = task?.artifacts[1];
    const tampered = await bridge.call("tasks.artifact", {
      task_id: taskId,
      artifact: tamperedRef,
    });
    expect(tampered).toMatchObject({
      ok: false,
      error: { kind: "hash_mismatch" },
    });
  } finally {
    await server.stop(true);
  }
});

test("desktop inspection retries the legacy payload after an older host returns HTTP 400", async () => {
  const data = await loadFixtureData();
  const { server, url } = await runningServer(data);
  const attempts: unknown[] = [];
  try {
    const bridge = createBridge({
      connectionScope: data.describe.scope,
      transport: createLoopbackTransport({
        url,
        token: TOKEN,
        fetch: Object.assign(
          async (input: RequestInfo | URL, init?: RequestInit) => {
            const request = JSON.parse(String(init?.body));
            if (request.method === "tasks.inspect") {
              attempts.push(request.params);
              if (request.params.include_context_map)
                return Response.json(
                  {
                    error: {
                      code: "invalid_request",
                      message: "Invalid workbench request.",
                    },
                  },
                  { status: 400 },
                );
            }
            return fetch(input, init);
          },
          { preconnect: fetch.preconnect },
        ),
      }),
    });
    const api = Object.fromEntries(
      READ_METHODS.map((method) => [
        method,
        (params: unknown) => bridge.call(method, params),
      ]),
    ) as ShellBridge;
    const doc = new MiniDocument();
    const controller = createController(api, doc, doc.root);
    try {
      await controller.load();
      const taskId = "fixture-pending";
      const row = () =>
        findAll(
          doc.root,
          (node) =>
            node.tagName === "BUTTON" &&
            node.getAttribute("data-task-id") === taskId,
        )[0];
      expect(row()).toBeDefined();
      row()?.click();
      await controller.settled();
      expect(attempts.slice(-2)).toEqual([
        { task_id: taskId, include_context_map: true },
        { task_id: taskId },
      ]);
      expect(doc.root.textContent).toContain("Pending sample task.");
    } finally {
      controller.dispose();
    }
  } finally {
    await server.stop(true);
  }
});

test("fixture event cursors page generated events through the real controller transport", async () => {
  const data = await loadFixtureData();
  const taskId = "fixture-running";
  const detail = data.details[taskId];
  const baseEvent = detail?.events[0];
  if (!detail || !baseEvent) throw new Error("Fixture task event missing.");
  detail.events = Array.from({ length: 150 }, (_, index) => ({
    ...baseEvent,
    event_id: `fixture-page-event-${index + 1}`,
    parent_event_id: index === 0 ? null : `fixture-page-event-${index}`,
  }));
  await expect(
    createFixtureOperations(data).events(
      {
        schema_version: 1,
        scope: data.describe.scope,
        request_id: "fixture-pagination-test",
      },
      taskId,
      "unknown-event-cursor",
    ),
  ).rejects.toMatchObject({ code: "invalid_request" });

  const { server, url } = await runningServer(data);
  try {
    const rpcBridge = createBridge({
      transport: createLoopbackTransport({ url, token: TOKEN }),
      connectionScope: {
        owner_id: data.describe.scope.owner_id,
        project_id: data.describe.scope.project_id,
      },
      requestId: () => "fixture-pagination-test",
    });
    const bridge = Object.fromEntries(
      READ_METHODS.map((method) => [
        method,
        (params: unknown) => rpcBridge.call(method, params),
      ]),
    ) as ShellBridge;
    const document = new MiniDocument();
    const controller = createController(bridge, document, document.root);
    await controller.load();

    expect(
      findAll(document.root, (element) => element.tagName === "P")
        .map((element) => element.textContent)
        .join(" "),
    ).toContain("150 task events");
  } finally {
    await server.stop(true);
  }
});

test("authentication, scope, and endpoint failures are sanitized and fail closed", async () => {
  const data = (await loadFixtureData()) as FixtureData;
  const { server, url } = await runningServer(data);
  try {
    const secret = "incorrect-token-0123456789abcdefghijklmnopqrstuvwxyz";
    const unauthorized = createBridge({
      transport: createLoopbackTransport({ url, token: secret }),
      connectionScope: {
        owner_id: data.describe.scope.owner_id,
        project_id: data.describe.scope.project_id,
      },
    });
    const authResult = await unauthorized.call("workbench.describe", {});
    expect(authResult).toMatchObject({
      ok: false,
      error: { kind: "unauthorized" },
    });
    expect(JSON.stringify(authResult)).not.toContain(secret);

    const wrongScope = createBridge({
      transport: createLoopbackTransport({ url, token: TOKEN }),
      connectionScope: { owner_id: "other-owner", project_id: "other-project" },
    });
    expect(await wrongScope.call("tasks.list", {})).toMatchObject({
      ok: false,
      error: { kind: "refused" },
    });
  } finally {
    await server.stop(true);
  }
  expect(() =>
    createLoopbackTransport({
      url: "http://example.com",
      token: TOKEN,
    }),
  ).toThrow();
});

test("journal params are bounded and returned entry ids match the request", async () => {
  const scope = {
    owner_id: "fixture-owner",
    project_id: "fixture-project",
  };
  const describeResult = {
    scope,
    workspaceLabel: "fixture",
    capabilities: { execute: false, checkpoint: false },
  };
  let transportCalls = 0;
  const createJournalBridge = (journalResult: unknown) =>
    createBridge({
      connectionScope: scope,
      transport: {
        async send(request) {
          transportCalls++;
          if (request.method === "workbench.describe") return describeResult;
          if (request.method === "tasks.journal") return journalResult;
          throw new Error("Unexpected test request.");
        },
      },
    });

  const matching = [
    { entry_id: "requested", kind: "user", text: "fixture entry" },
  ];
  const bridge = createJournalBridge(matching);
  const oversized = await bridge.call("tasks.journal", {
    task_id: "fixture-task",
    entry_ids: Array.from({ length: 101 }, (_, index) => `entry-${index}`),
  });
  expect(oversized).toMatchObject({
    ok: false,
    error: { kind: "protocol" },
  });
  expect(transportCalls).toBe(0);

  expect(
    await bridge.call("tasks.journal", {
      task_id: "fixture-task",
      entry_ids: ["requested"],
    }),
  ).toEqual({ ok: true, result: matching });

  const mismatched = createJournalBridge([
    { entry_id: "unexpected", kind: "user", text: "fixture entry" },
  ]);
  expect(
    await mismatched.call("tasks.journal", {
      task_id: "fixture-task",
      entry_ids: ["requested"],
    }),
  ).toMatchObject({
    ok: false,
    error: { kind: "invalid_response" },
  });
});

test("describe and inspect accept additive fields while rejecting unknown fields", async () => {
  const data = (await loadFixtureData()) as FixtureData;
  const task = data.tasks[0];
  if (!task) throw new Error("Fixture task missing.");
  const bareDescribe = {
    scope: data.describe.scope,
    workspaceLabel: data.describe.workspaceLabel,
    capabilities: data.describe.capabilities,
  };
  const describedWithFields = data.describe;
  const inspectWithFields = { ...task, model_tier: "free" as const };

  const testBridge = (describeResult: unknown, inspectResult: unknown) =>
    createBridge({
      connectionScope: {
        owner_id: data.describe.scope.owner_id,
        project_id: data.describe.scope.project_id,
      },
      transport: {
        async send(request) {
          if (request.method === "workbench.describe") return describeResult;
          if (request.method === "tasks.inspect") return inspectResult;
          throw new Error("Unexpected test request.");
        },
      },
    });

  const withFields = testBridge(describedWithFields, inspectWithFields);
  expect(await withFields.call("workbench.describe", {})).toMatchObject({
    ok: true,
  });
  expect(
    await withFields.call("tasks.inspect", { task_id: task.task_id }),
  ).toMatchObject({ ok: true, result: { model_tier: "free" } });

  const withoutFields = testBridge(bareDescribe, task);
  expect(await withoutFields.call("workbench.describe", {})).toMatchObject({
    ok: true,
  });
  expect(
    await withoutFields.call("tasks.inspect", { task_id: task.task_id }),
  ).toMatchObject({ ok: true, result: { task_id: task.task_id } });

  const unknownDescribe = testBridge(
    { ...bareDescribe, unknown_host_field: true },
    task,
  );
  expect(await unknownDescribe.call("workbench.describe", {})).toMatchObject({
    ok: false,
    error: { kind: "protocol" },
  });

  const unknownInspect = testBridge(bareDescribe, {
    ...task,
    unknown_host_field: true,
  });
  await unknownInspect.call("workbench.describe", {});
  expect(
    await unknownInspect.call("tasks.inspect", { task_id: task.task_id }),
  ).toMatchObject({ ok: false, error: { kind: "protocol" } });
});

test("transport failures surface the shared message for their kind", async () => {
  const data = (await loadFixtureData()) as FixtureData;
  const kinds = Object.keys(BRIDGE_ERROR_MESSAGES) as BridgeErrorKind[];
  for (const kind of kinds) {
    const error = new TransportError(kind);
    expect(error.message).toBe(BRIDGE_ERROR_MESSAGES[kind]);
    const bridge = createBridge({
      transport: {
        async send(request) {
          if (request.method === "workbench.describe") return data.describe;
          throw error;
        },
      },
      connectionScope: {
        owner_id: data.describe.scope.owner_id,
        project_id: data.describe.scope.project_id,
      },
    });
    expect(await bridge.call("tasks.list", {})).toEqual(bridgeFailure(kind));
  }
  const crashing = createBridge({
    transport: {
      async send() {
        throw new Error("socket reset");
      },
    },
    connectionScope: {
      owner_id: data.describe.scope.owner_id,
      project_id: data.describe.scope.project_id,
    },
  });
  expect(await crashing.call("tasks.list", {})).toEqual(
    bridgeFailure("unavailable"),
  );
});
