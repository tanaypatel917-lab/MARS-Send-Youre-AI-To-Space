import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_REFERENCES_PER_MESSAGE,
  type ReferenceInput,
  type SendMessageInput,
} from "@mars/team-chat";
import { createRepoRegistry } from "../../../packages/code-refs/src";
import {
  createDevAuthenticator,
  createTeamStore,
  serveTeam,
} from "../../../packages/team/src";
import {
  createTeamChatBridge,
  type TeamChatBridge,
} from "../src/main/team-chat-bridge";
import { createDesktopTeamChat } from "../src/main/team-chat-connection";
import { createController } from "../src/renderer/controller";
import {
  renderReferenceComposer,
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
test("desktop connects as the authenticated team member and sends quoted replies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mars-team-desktop-"));
  const store = createTeamStore({ rootDir: dir });
  const token = crypto.randomUUID();
  const actor = { team_id: "desktop", user_id: "alice" };
  store.setEnabled(true);
  store.setTeamMember({ ...actor, role: "admin" });
  store.setTeamMember({ ...actor, user_id: "bob", role: "member" });
  const conversation = store.createDm(actor, "create-dm", {
    peer_user_id: "bob",
  }).conversation;
  const server = serveTeam({
    port: 0,
    store,
    authenticator: createDevAuthenticator([
      { token, user_id: actor.user_id, team_ids: [actor.team_id] },
    ]),
  });
  try {
    const remote = createDesktopTeamChat({
      MARS_DESKTOP_TEAM_URL: "http://example.com",
      MARS_DESKTOP_TEAM_TOKEN: token,
    });
    expect(await remote.call("team.state", {})).toMatchObject({
      ok: true,
      value: { connected: false, conversations: [] },
    });
    const invalid = createDesktopTeamChat({
      MARS_DESKTOP_TEAM_URL: String(server.url),
      MARS_DESKTOP_TEAM_TOKEN: "invalid-test-token",
    });
    expect(await invalid.call("team.state", {})).toMatchObject({ ok: false });
    const connected = createDesktopTeamChat({
      MARS_DESKTOP_TEAM_URL: String(server.url),
      MARS_DESKTOP_TEAM_TOKEN: token,
    });
    expect(await connected.call("team.state", {})).toMatchObject({
      ok: true,
      value: {
        viewer: "alice",
        connected: true,
        conversations: [{ conversation_id: conversation.conversation_id }],
      },
    });
    const send = (body: string, reply_to: string | null) =>
      connected.call("team.send", {
        input: {
          conversation_id: conversation.conversation_id,
          client_message_id: crypto.randomUUID(),
          body,
          reply_to,
          references: [],
        },
      }) as ReturnType<TeamChatBridgeApi["team.send"]>;
    const original = await send("First note", null);
    if (!original.ok)
      throw new Error("Unable to post to authenticated conversation");
    const reply = await send("Reply", original.value.message_id);
    expect(reply).toMatchObject({ ok: true, value: { sequence: 2 } });
    expect(
      await connected.call("team.open", {
        conversation_id: conversation.conversation_id,
      }),
    ).toMatchObject({
      ok: true,
      value: {
        messages: [
          { body: "First note", author_id: "alice" },
          {
            body: "Reply",
            reply_to: { message_id: original.value.message_id },
          },
        ],
      },
    });
    expect(
      await connected.call("team.switchViewer", { viewer: "bob" }),
    ).toEqual({ ok: false, code: "forbidden" });

    const fresh = createDesktopTeamChat({
      MARS_DESKTOP_TEAM_URL: String(server.url),
      MARS_DESKTOP_TEAM_TOKEN: token,
    });
    expect((await fresh.call("team.state", {})).ok).toBe(true);
    expect(
      await fresh.call("team.search", { query: "First note" }),
    ).toMatchObject({
      ok: true,
      value: {
        hits: [{ message_id: original.value.message_id, reply_to: null }],
      },
    });
    const reaction = { emoji: "👍", mine: true, count: 1 };
    expect(
      await fresh.call("team.setReaction", {
        message_id: original.value.message_id,
        emoji: reaction.emoji,
        on: true,
      }),
    ).toMatchObject({ ok: true, value: { reactions: [reaction] } });
    expect(
      await fresh.call("team.search", { query: "First note" }),
    ).toMatchObject({
      ok: true,
      value: { hits: [{ reactions: [reaction] }] },
    });
  } finally {
    await server.stop(true);
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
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
function withTeamApi(bridge: TeamChatBridge) {
  return Object.fromEntries(
    TEAM_CHAT_METHODS.map((method) => [
      method,
      (params: unknown) => bridge.call(method, params),
    ]),
  ) as TeamChatBridgeApi;
}
function team(disconnected = false) {
  return withTeamApi(createTeamChatBridge({ disconnected }));
}

test.skipIf(!Bun.which("git"))(
  "connected desktop quotes Unicode ranges and follows an aliased project across commits with a low server limit",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "mars-team-desktop-refs-"));
    const root = join(dir, "aliased-checkout");
    const file = "Café notes.ts".normalize("NFD");
    const caronFile = "docs/J\u030c.md";
    const longFile = `long/${"n".repeat(249)}/😀.ts`;
    const token = crypto.randomUUID();
    const actor = { team_id: "desktop", user_id: "alice" };
    const observer = { ...actor, user_id: "bob" };
    const store = createTeamStore({
      rootDir: join(dir, "state"),
      limits: { max_search_hits: 1 },
    });
    const repos = createRepoRegistry();
    const server = serveTeam({
      port: 0,
      store,
      repos,
      authenticator: createDevAuthenticator([
        { token, user_id: actor.user_id, team_ids: [actor.team_id] },
        {
          token: `${token}-observer`,
          user_id: observer.user_id,
          team_ids: [observer.team_id],
        },
      ]),
    });
    try {
      await mkdir(root);
      await writeFile(join(root, file), "first\nsecond\nthird\n");
      await writeFile(join(root, "other notes.ts"), "other\n");
      await writeFile(join(root, "2026"), "numeric name\n");
      await mkdir(join(root, "docs"));
      await writeFile(join(root, caronFile), "combining caron\n");
      await mkdir(join(root, "long", "n".repeat(249)), { recursive: true });
      await writeFile(join(root, longFile), "one\ntwo\n");
      const git = (...args: string[]) => {
        const result = Bun.spawnSync(
          [
            "git",
            "-C",
            root,
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.test",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "core.hooksPath=/dev/null",
            ...args,
          ],
          {
            env: {
              PATH: process.env.PATH,
              HOME: dir,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: "/dev/null",
            },
          },
        );
        if (result.exitCode !== 0) throw new Error(result.stderr.toString());
        return result.stdout.toString().trim();
      };
      git("init");
      git("add", ".");
      git("commit", "-m", "fixture");
      const sha = git("rev-parse", "HEAD");
      await repos.register({ repo_id: "repo", dir: root, label: "Repo" });
      const collision = join(dir, "different-repository");
      git("init", collision);
      await repos.register({
        repo_id: "aliased-checkout",
        dir: collision,
        label: "Unrelated",
      });
      const fork = join(dir, "fork");
      git("clone", "--", root, fork);
      await repos.register({ repo_id: "repo-fork", dir: fork, label: "Fork" });
      store.setEnabled(true);
      store.setTeamMember({ ...actor, role: "admin" });
      store.setTeamMember({ ...observer, role: "member" });
      for (const repo_id of ["aliased-checkout", "repo-fork"]) {
        store.setRepo({ team_id: actor.team_id, repo_id, label: repo_id });
        store.setRepoAccess({ ...actor, repo_id });
      }
      for (let i = 0; i < 9; i++) {
        const repo_id = `other-${i}`;
        store.setRepo({ team_id: actor.team_id, repo_id, label: repo_id });
        store.setRepoAccess({ ...actor, repo_id });
      }
      store.setRepo({ team_id: actor.team_id, repo_id: "repo", label: "Repo" });
      store.setRepoAccess({ ...actor, repo_id: "repo" });
      const conversation = store.createDm(actor, "create-refs-dm", {
        peer_user_id: observer.user_id,
      }).conversation;
      const connect = (token: string) =>
        withTeamApi(
          createDesktopTeamChat(
            {
              MARS_DESKTOP_TEAM_URL: String(server.url),
              MARS_DESKTOP_TEAM_TOKEN: token,
            },
            () => [root],
          ),
        );
      const api = connect(token);
      const bootstrap = await api["team.state"]({});
      if (!bootstrap.ok) throw new Error("Code quote bootstrap failed");
      expect(await api["team.searchCode"]({ query: "notes" })).toMatchObject({
        ok: true,
        value: [
          { repo_id: "repo", commit_sha: sha },
          { repo_id: "repo-fork", commit_sha: sha },
        ],
      });
      const denied = connect(`${token}-observer`);
      expect((await denied["team.state"]({})).ok).toBe(true);
      expect(await denied["team.searchCode"]({ query: file })).toEqual({
        ok: true,
        value: [],
      });
      expect(
        await api["team.searchCode"]({ repo_id: "repo-fork", query: "notes" }),
      ).toMatchObject({
        ok: true,
        value: [{ repo_id: "repo-fork", commit_sha: sha }],
      });
      const doc = new MiniDocument();
      let references: ReferenceInput[] = [];
      doc.root.append(
        renderReferenceComposer(doc, {
          index: bootstrap.value.mention_index,
          references,
          agents: [],
          searchPaths: api["team.searchCode"],
          onMention() {},
          onReferences: (next) => {
            references = next;
          },
        }),
      );
      node(doc, "data-focus-key", "team-reference-toggle").click();
      const query = node(doc, "data-focus-key", "reference-query");
      const waitForCandidate = async (key: string) => {
        const candidate = () =>
          findAll(
            doc.root,
            (el) => el.getAttribute("data-reference-candidate") === key,
          )[0];
        for (let attempt = 0; attempt < 40 && !candidate(); attempt++)
          await Bun.sleep(50);
        return node(doc, "data-reference-candidate", key);
      };
      type(query, "repo-fork::2026");
      await waitForCandidate(`repo-fork@${sha}:2026`);
      type(query, caronFile);
      await waitForCandidate(`repo@${sha}:${caronFile}`);
      type(query, "docs/J");
      await waitForCandidate(`repo@${sha}:${caronFile}`);
      expect(longFile.length).toBeGreaterThan(256);
      type(query, longFile);
      await waitForCandidate(`repo@${sha}:${longFile}`);
      const longQuery = `repo-fork::${longFile}:1-2`;
      expect(Number(query.getAttribute("maxlength"))).toBeGreaterThanOrEqual(
        longQuery.length,
      );
      type(query, longQuery);
      await waitForCandidate(`repo-fork@${sha}:${longFile}:1-2`);
      type(query, "Café notes.ts:1-2");
      const key = `repo-fork@${sha}:${file}:1-2`;
      const candidate = await waitForCandidate(key);
      expect(
        node(doc, "data-reference-candidate", `repo@${sha}:${file}:1-2`),
      ).toBeDefined();
      candidate.click();
      expect(references).toEqual([
        {
          kind: "range",
          repo_id: "repo-fork",
          commit_sha: sha,
          path: file,
          line_start: 1,
          line_end: 2,
          symbol: null,
        },
      ]);
      store.setRepoAccess({ ...observer, repo_id: "repo-fork" });
      expect(
        await api["team.send"]({
          input: {
            conversation_id: conversation.conversation_id,
            client_message_id: crypto.randomUUID(),
            body: "Review this committed range",
            reply_to: null,
            references,
          },
        }),
      ).toMatchObject({ ok: true, value: { sequence: 1 } });
      const viewed = await denied["team.open"]({
        conversation_id: conversation.conversation_id,
      });
      if (!viewed.ok)
        throw new Error("Fork-only member could not open the conversation");
      const message = viewed.value.messages[0];
      const quote = message?.references[0];
      if (!message || !quote) throw new Error("Sent fork quote is missing");
      expect(
        await denied["team.resolveReference"]({
          message_id: message.message_id,
          reference_id: quote.reference_id,
        }),
      ).toMatchObject({
        ok: true,
        value: {
          state: "ok",
          lines: [
            { number: 1, text: "first" },
            { number: 2, text: "second" },
          ],
        },
      });
      await writeFile(join(root, "new-at-head.ts"), "new\n");
      git("add", "new-at-head.ts");
      git("commit", "-m", "new HEAD");
      expect(await api["team.searchCode"]({ query: "new-at-head.ts" })).toEqual(
        {
          ok: true,
          value: [
            {
              repo_id: "repo",
              repo_name: "Repo",
              commit_sha: git("rev-parse", "HEAD"),
              path: "new-at-head.ts",
              rank: 0,
            },
          ],
        },
      );
    } finally {
      await server.stop(true);
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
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
