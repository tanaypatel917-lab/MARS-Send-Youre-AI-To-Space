import { expect, spyOn, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistant } from "../src/main/assistant";
import { createController } from "../src/renderer/controller";
import type {
  AssistantApi,
  AssistantDelta,
  AssistantRequest,
  AssistantSession,
} from "../src/shared/assistant";
import { findAll, MiniDocument } from "./mini-dom";
import { fakeBridge, loadFixtureData } from "./test-utils";

const card =
  '<gen-ui name="DiffViewer" id="d1">\n{"file":"app.ts","diff":"-old\\n+new"}\n</gen-ui>';
const workspace = createHash("sha256").update("project").digest("hex");
const decision = {
  messageIndex: 1,
  action: { componentId: "d1", event: "accept" as const, payload: null },
};

test("the real provider path requests SSE, includes schemas and relays bounded deltas", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mars-gen-stream-"));
  const chunks = ["**Hello**\n", card];
  let body: {
    stream?: boolean;
    messages?: { role: string; content: string }[];
  } = {};
  const wire =
    chunks
      .map(
        (content) =>
          "data: " +
          JSON.stringify({ choices: [{ delta: { content } }] }) +
          "\n\n",
      )
      .join("") + "data: [DONE]\n\n";
  const fetcher = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        _url: Parameters<typeof fetch>[0],
        init?: Parameters<typeof fetch>[1],
      ) => {
        body = JSON.parse(String(init?.body));
        return new Response(wire, {
          headers: { "content-type": "text/event-stream" },
        });
      },
      { preconnect: () => {} },
    ),
  );
  try {
    const deltas: AssistantDelta[] = [];
    const turnId = randomUUID();
    const result = await createAssistant({
      directory,
      context: () => ({ workspace: "project", key: "fixture-only" }),
    }).call(
      {
        action: "send",
        workspace,
        id: randomUUID(),
        text: "Review",
        turnId,
        consent: true,
        seenMessages: 0,
      },
      (d) => deltas.push(d),
    );
    expect(result.ok).toBe(true);
    expect(body.stream).toBe(true);
    expect(body.messages?.[0]?.content).toContain("DiffViewer:");
    expect(body.messages?.[0]?.content).toContain("cannot read files");
    expect(deltas).toEqual(chunks.map((text) => ({ turnId, text })));
    expect(result.ok && result.sessions[0]?.messages[1]?.content).toBe(
      chunks.join(""),
    );
  } finally {
    fetcher.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});

test("controller streams in place and persists a diff decision and agent follow-up in the same chat", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mars-gen-history-"));
  const doc = new MiniDocument();
  let listener: ((d: AssistantDelta) => void) | undefined;
  let emit: ((chunk: string) => void) | undefined;
  const first = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const saved = Promise.withResolvers<void>();
  let lastMessages: AssistantSession["messages"] = [];
  const requests: AssistantRequest[] = [];
  const options = {
    directory,
    context: () => ({ workspace: "project", key: "fixture" }),
    complete: async (
      messages: AssistantSession["messages"],
      _key: string,
      _signal?: AbortSignal,
      onText?: (chunk: string) => void,
    ) => {
      lastMessages = messages;
      if (messages.length === 1) {
        emit = onText;
        started.resolve();
        return first.promise;
      }
      return "Noted. The preview was approved.";
    },
  };
  const service = createAssistant(options);
  const api: AssistantApi = {
    request: async (r) => {
      requests.push(r);
      const result = await service.call(r, (d) => listener?.(d));
      if (r.action === "interact") saved.resolve();
      return result;
    },
    onDelta: (fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  };
  const bridge = fakeBridge(await loadFixtureData());
  const controller = createController(bridge, doc, doc.root, undefined, api);
  const control = (key: string) => {
    const field = findAll(
      doc.root,
      (e) => e.getAttribute("data-focus-key") === key,
    )[0];
    if (!field) throw Error(`Missing control: ${key}`);
    return field;
  };
  const button = (label: string) =>
    findAll(
      doc.root,
      (e) => e.tagName === "BUTTON" && e.textContent === label,
    )[0];
  try {
    await controller.load();
    control("chat-consent").checked = true;
    control("chat-consent").dispatch("change");
    control("assistant-input").value = "Show diff";
    control("assistant-input").dispatch("input");
    button("Send ↗")?.click();
    await started.promise;
    listener?.({ turnId: randomUUID(), text: "NOT THIS TURN" });
    emit?.("**Review**\n" + card.split("\n")[0] + "\n");
    expect(doc.root.textContent).toContain("Loading component…");
    expect(doc.root.textContent).not.toContain("NOT THIS TURN");
    emit?.(card.slice(card.indexOf("\n") + 1));
    expect(button("Accept")?.getAttribute("disabled")).not.toBeNull();
    first.resolve("**Review**\n" + card);
    await waitFor(() => button("Accept")?.getAttribute("disabled") === null);
    control("assistant-input").value = "Unrelated draft";
    control("assistant-input").dispatch("input");
    button("Accept")?.click();
    await saved.promise;
    await waitFor(() =>
      doc.root.textContent.includes("Noted. The preview was approved."),
    );
    expect(control("assistant-input").value).toBe("Unrelated draft");
    expect(requests.at(-1)).toMatchObject({
      action: "interact",
      consent: true,
      seenMessages: 2,
      interaction: decision,
    });
    expect(JSON.parse(lastMessages.at(-1)?.content ?? "null")).toEqual({
      type: "gen-ui.action",
      messageIndex: 1,
      ...decision.action,
    });
    controller.dispose();
    const restarted = createController(bridge, doc, doc.root, undefined, {
      request: (r) => createAssistant(options).call(r),
    });
    await restarted.load();
    expect(doc.root.textContent).toContain("Approved");
    expect(button("Accept")).toBeUndefined();
    expect(button("Reject")).toBeUndefined();
    restarted.dispose();
  } finally {
    controller.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("reselecting the active conversation keeps unsubmitted form edits", async () => {
  const doc = new MiniDocument();
  const session: AssistantSession = {
    id: randomUUID(),
    title: "Form conversation",
    messages: [
      {
        role: "assistant",
        content:
          '<gen-ui name="ParameterForm" id="form">{"fields":[{"id":"note","type":"text","label":"Note"}]}</gen-ui>',
      },
    ],
  };
  const controller = createController(
    fakeBridge(await loadFixtureData()),
    doc,
    doc.root,
    undefined,
    {
      request: async () => ({
        ok: true,
        workspace,
        configured: true,
        sessions: [session],
        canConfigure: false,
      }),
    },
  );
  try {
    await controller.load();
    const field = () =>
      findAll(
        doc.root,
        (el) => el.tagName === "INPUT" && el.getAttribute("type") === "text",
      )[0];
    const input = field();
    if (!input) throw Error("Missing parameter input");
    input.value = "keep this edit";
    input.dispatch("input");
    const selected = findAll(
      doc.root,
      (el) => el.tagName === "BUTTON" && el.textContent === session.title,
    )[0];
    if (!selected) throw Error("Missing conversation button");
    selected.click();
    expect(field()?.value).toBe("keep this edit");
  } finally {
    controller.dispose();
  }
});

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 100; ++i) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw Error("Chat did not finish");
}

test("forged, stale, cross-scope, unconsented and replayed actions cannot reach the agent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mars-gen-guard-"));
  let calls = 0;
  const chat = createAssistant({
    directory,
    context: () => ({ workspace: "project", key: "fixture" }),
    complete: async () => {
      calls++;
      return card;
    },
  });
  const turn = { id: randomUUID(), workspace, consent: true };
  try {
    expect(
      (
        await chat.call({
          ...turn,
          action: "send",
          text: card,
          seenMessages: 0,
        })
      ).ok,
    ).toBe(true);
    const input = {
      ...turn,
      action: "interact",
      seenMessages: 2,
      interaction: decision,
    };
    for (const patch of [
      { consent: false },
      { workspace: "e".repeat(64) },
      { seenMessages: 0 },
      { id: randomUUID() },
      { interaction: { ...decision, messageIndex: 0 } },
      {
        interaction: {
          ...decision,
          action: { ...decision.action, componentId: "missing" },
        },
      },
      {
        interaction: {
          ...decision,
          action: {
            ...decision.action,
            event: "submit",
            payload: { values: {} },
          },
        },
      },
    ]) {
      expect((await chat.call({ ...input, ...patch })).ok).toBe(false);
    }
    expect(calls).toBe(1);
    expect((await chat.call(input)).ok).toBe(true);
    expect((await chat.call({ ...input, seenMessages: 4 })).ok).toBe(false);
    expect(calls).toBe(2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
