import { expect, test } from "bun:test";
import {
  MAX_REFERENCES_PER_MESSAGE,
  type SendMessageInput,
} from "@mars/team-chat";
import { createTeamChatBridge } from "../src/main/team-chat-bridge";
import { createController } from "../src/renderer/controller";
import {
  renderTeamAgents,
  teamAgentsFromContext,
} from "../src/renderer/reference-composer";
import {
  TEAM_CHAT_MAX_REFERENCES_PER_MESSAGE,
  TEAM_CHAT_METHODS,
  type TeamChatBridgeApi,
} from "../src/shared/team-chat";
import { findAll, MiniDocument, type MiniElement } from "./mini-dom";
import { fakeBridge, loadFixtureData } from "./test-utils";

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
test("desktop code reference limit matches the service contract", () => {
  expect(TEAM_CHAT_MAX_REFERENCES_PER_MESSAGE).toBe(MAX_REFERENCES_PER_MESSAGE);
});
function node(doc: MiniDocument, attr: string, value: string): MiniElement {
  const found = findAll(doc.root, (el) => el.getAttribute(attr) === value)[0];
  if (!found) throw new Error(`Missing ${attr}=${value}`);
  return found;
}
function type(el: MiniElement, value: string) {
  el.value = value;
  el.dispatch("input");
}
function team(disconnected = false) {
  const bridge = createTeamChatBridge({ disconnected });
  return Object.fromEntries(
    TEAM_CHAT_METHODS.map((method) => [
      method,
      (params: unknown) => bridge.call(method, params),
    ]),
  ) as TeamChatBridgeApi;
}
async function setup(api = team()) {
  const doc = new MiniDocument();
  const controller = createController(
    fakeBridge(await loadFixtureData()),
    doc,
    doc.root,
    api,
  );
  await controller.load();
  node(doc, "data-action", "toggle-team-chat").click();
  await flush();
  return { doc, controller, api };
}
async function addRange(doc: MiniDocument, api: TeamChatBridgeApi) {
  const bootstrap = await api["team.state"]({});
  if (!bootstrap.ok) throw new Error("Bootstrap failed");
  const repo = bootstrap.value.mention_index.repos[0];
  const file = repo?.files.find((f) => f.line_count >= 2);
  if (!repo || !file) throw new Error("No committed fixture file");
  node(doc, "data-focus-key", "team-reference-toggle").click();
  type(node(doc, "data-focus-key", "reference-query"), `${file.path}:1-2`);
  node(
    doc,
    "data-reference-candidate",
    `${repo.repo_id}@${repo.commit_sha}:${file.path}:1-2`,
  ).click();
  return { repo, file };
}

test("desktop sends a quoted reply and an immutable exact code range, then resolves only those lines", async () => {
  const api = team();
  const sends: SendMessageInput[] = [];
  const { doc } = await setup({
    ...api,
    "team.send": async ({ input }) => {
      sends.push(input);
      return api["team.send"]({ input });
    },
  });
  const quote = findAll(
    doc.root,
    (el) =>
      el.getAttribute("data-reply-message") !== null &&
      !el.attributes.has("disabled"),
  )[0];
  if (!quote) throw new Error("Missing message to reply to");
  const replyId = quote.getAttribute("data-reply-message");
  quote.click();
  const { repo, file } = await addRange(doc, api);
  type(
    node(doc, "data-focus-key", "team-composer"),
    "Review these exact lines",
  );
  node(doc, "class", "team-send-btn primary-btn").click();
  await flush();
  expect(sends[0]).toMatchObject({
    body: "Review these exact lines",
    reply_to: replyId,
    references: [
      {
        kind: "range",
        repo_id: repo.repo_id,
        commit_sha: repo.commit_sha,
        path: file.path,
        line_start: 1,
        line_end: 2,
      },
    ],
  });
  expect(doc.root.textContent).toContain("Review these exact lines");
  const articles = findAll(
    doc.root,
    (el) => el.getAttribute("class") === "team-message",
  );
  const sent = articles.find((el) =>
    el.textContent.includes("Review these exact lines"),
  );
  if (!sent) throw new Error("Missing sent message");
  expect(
    findAll(sent, (el) => el.getAttribute("class") === "team-reply-quote"),
  ).toHaveLength(1);
  const inspect = findAll(
    sent,
    (el) => el.getAttribute("data-ref-id") !== null,
  )[0];
  if (!inspect) throw new Error("Missing committed reference");
  inspect.click();
  await flush();
  const previews = findAll(
    doc.root,
    (el) => el.getAttribute("class") === "untrusted-text",
  );
  expect(
    previews.some(
      (el) =>
        el.textContent.startsWith("1:") &&
        el.textContent.includes("\n2:") &&
        !el.textContent.includes("\n3:"),
    ),
  ).toBe(true);
  expect(node(doc, "data-focus-key", "team-composer").value).toBe("");
  expect(
    findAll(doc.root, (el) => el.getAttribute("class") === "reference-chip"),
  ).toHaveLength(0);
});

test("reply and code drafts survive conversation switches and failed sends without leaking to another conversation", async () => {
  const api = team();
  const { doc } = await setup({
    ...api,
    "team.send": async () => ({ ok: false, code: "unavailable" }),
  });
  const selected = findAll(
    doc.root,
    (el) =>
      el.getAttribute("data-conversation-id") !== null &&
      el.getAttribute("aria-pressed") === "true",
  )[0];
  const originalId = selected?.getAttribute("data-conversation-id");
  if (!originalId) throw new Error("No selected conversation");
  findAll(
    doc.root,
    (el) => el.getAttribute("data-reply-message") !== null,
  )[0]?.click();
  await addRange(doc, api);
  type(node(doc, "data-focus-key", "team-composer"), "Keep this draft");
  const other = findAll(
    doc.root,
    (el) =>
      el.getAttribute("data-conversation-id") !== null &&
      el.getAttribute("aria-pressed") === "false",
  )[0];
  if (!other) throw new Error("Missing other conversation");
  other.click();
  await flush();
  expect(node(doc, "data-focus-key", "team-composer").value).toBe("");
  expect(
    findAll(doc.root, (el) => el.getAttribute("class") === "reference-chip"),
  ).toHaveLength(0);
  expect(doc.root.textContent).not.toContain("Replying to");
  node(doc, "data-conversation-id", originalId).click();
  await flush();
  expect(node(doc, "data-focus-key", "team-composer").value).toBe(
    "Keep this draft",
  );
  expect(
    findAll(doc.root, (el) => el.getAttribute("class") === "reference-chip"),
  ).toHaveLength(1);
  expect(doc.root.textContent).toContain("Replying to");
  node(doc, "class", "team-send-btn primary-btn").click();
  await flush();
  expect(doc.root.textContent).toContain("Message was not sent");
  expect(node(doc, "data-focus-key", "team-composer").value).toBe(
    "Keep this draft",
  );
  expect(
    findAll(doc.root, (el) => el.getAttribute("class") === "reference-chip"),
  ).toHaveLength(1);
});

test("people picker inserts the selected teammate and deduplicates code quotes", async () => {
  const { doc, api } = await setup();
  const state = await api["team.state"]({});
  if (!state.ok || !state.value.users[0]) throw new Error("No fixture people");
  const person = state.value.users[0];
  node(doc, "data-focus-key", "team-reference-toggle").click();
  type(node(doc, "data-focus-key", "reference-query"), person.handle);
  node(doc, "data-reference-candidate", `user:${person.user_id}`).click();
  expect(node(doc, "data-focus-key", "team-composer").value).toBe(
    `@${person.handle} `,
  );
  await addRange(doc, api);
  await addRange(doc, api);
  expect(
    findAll(doc.root, (el) => el.getAttribute("class") === "reference-chip"),
  ).toHaveLength(1);
});

test("agent hierarchy uses only supplied context, preserves nested roles, and tolerates cycles", () => {
  const doc = new MiniDocument();
  const empty = renderTeamAgents(doc, teamAgentsFromContext({}));
  expect(empty.textContent).toContain("No agents yet");
  const agents = teamAgentsFromContext({
    context_map: {
      agents: [
        { id: "head", role: "coordinator", parent_id: null },
        { id: "specialist", role: "security specialist", parent_id: "head" },
        { id: "sub", role: "reviewer", parent_id: "specialist" },
        { id: "sub", role: "duplicate", parent_id: null },
        { id: 1, role: "bad", parent_id: null },
      ],
    },
  });
  const tree = renderTeamAgents(doc, agents);
  expect(agents).toHaveLength(3);
  const head = findAll(
    tree as MiniElement,
    (el) => el.getAttribute("data-agent-id") === "head",
  )[0];
  expect(head?.textContent).toContain("security specialist");
  expect(head?.textContent).toContain("reviewer");
  expect(tree.textContent).not.toContain("No agents yet");
  const cyclic = renderTeamAgents(doc, [
    { id: "a", role: "worker", parent_id: "b" },
    { id: "b", role: "worker", parent_id: "a" },
  ]);
  expect(
    findAll(
      cyclic as MiniElement,
      (el) => el.getAttribute("data-agent-id") !== null,
    ),
  ).toHaveLength(2);
});

test("disconnected desktop has no sample conversations, people, repositories, or agents", async () => {
  const api = team(true);
  const state = await api["team.state"]({});
  expect(state).toMatchObject({
    ok: true,
    value: {
      connected: false,
      users: [],
      conversations: [],
      mention_index: { repos: [] },
    },
  });
  const { doc } = await setup(api);
  expect(doc.root.textContent).toContain("Not connected");
  expect(doc.root.textContent).toContain("No conversations yet");
  expect(doc.root.textContent).toContain("No agents yet");
  expect(
    node(doc, "class", "team-send-btn primary-btn").attributes.has("disabled"),
  ).toBe(true);
  expect(await api["team.open"]({ conversation_id: "not-real" })).toEqual({
    ok: false,
    code: "unavailable",
  });
});
