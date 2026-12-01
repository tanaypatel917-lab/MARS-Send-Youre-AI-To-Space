import type { Task } from "@mars/contracts";
import { type ProjectionEvent, projectTranscript } from "@mars/ui-core";
import type { CardDraft } from "../gen-ui/components";
import { StreamRenderer } from "../gen-ui/StreamRenderer";
import {
  describeAction,
  type Interaction,
  useGenUIActions,
} from "../gen-ui/useGenUIActions";
import type { AssistantApi, AssistantSession } from "../shared/assistant";
import type { IdeApi } from "../shared/ide";
import type {
  DescribeResult,
  DiffResult,
  InspectResult,
  ResultFor,
  ShellBridge,
} from "../shared/methods";
import type { PatchHandoffApi } from "../shared/patch-handoff";
import type { TeamChatBridgeApi } from "../shared/team-chat";
import type { WelcomeApi } from "../shared/welcome";
import {
  type Bot,
  containsModelKey,
  type DesktopData,
  defaultDesktopData,
  type LocalSession,
  parseDesktopData,
  serializeDesktopData,
  taskPrompt,
} from "./desktop-store";
import type { ShellDocument, ShellElement } from "./dom";
import type { ExtensionItem, ExtensionsApi } from "./extensions-view";
import { createIdeController } from "./ide-controller";
import { type KnowledgeViewState, renderKnowledge } from "./knowledge-view";
import { renderProjectProgress } from "./project-progress-view";
import { teamAgentsFromContext } from "./reference-composer";
import { renderSample } from "./sample-view";
import { createTeamChatController } from "./team-chat-controller";
import { renderTeamChatPane } from "./team-chat-view";
import { renderTranscript } from "./transcript";
import { verifyArtifact } from "./verify";
import { mountWelcomeIntro } from "./welcome-intro";

type Page =
  | "home"
  | "bots"
  | "sessions"
  | "editor"
  | "knowledge"
  | "team"
  | "sample"
  | "needs"
  | "mods"
  | "settings"
  | "customize"
  | "profile"
  | "help";
export type DesktopHost = {
  document: Document;
  marsWorkbench?: ShellBridge;
  marsAssistant?: AssistantApi;
  marsExtensions?: ExtensionsApi;
  marsIde?: IdeApi;
  marsWelcome?: WelcomeApi;
  marsTeamChat?: TeamChatBridgeApi;
  marsPatchHandoff?: PatchHandoffApi;
  localStorage?: Pick<Storage, "getItem" | "setItem">;
  matchMedia?: (query: string) => MediaQueryList;
  addEventListener(
    type: string,
    callback: () => void,
    options?: { once: boolean },
  ): void;
};
type Child = Node | string | null | undefined | false;
const STORAGE = "mars.desktop.v1";
const paths: Record<string, string> = {
  home: "⌂",
  bots: "▦",
  sessions: "☷",
  editor: "‹›",
  knowledge: "◎",
  team: "☏",
  sample: "▤",
  needs: "✓",
  mods: "◇",
  settings: "⚙",
  customize: "☷",
  help: "?",
  plus: "+",
  search: "⌕",
  send: "↑",
  chevron: "⌄",
  close: "×",
  split: "◫",
  back: "‹",
};

export function createDesktopUI(host: DesktopHost) {
  const doc = host.document;
  const root = doc.getElementById("app");
  if (!root) return;
  let data: DesktopData;
  let storageAvailable = true;
  try {
    data = parseDesktopData(host.localStorage?.getItem(STORAGE) ?? null);
  } catch {
    data = defaultDesktopData();
    storageAvailable = false;
  }
  let page: Page = "home";
  let botId = "mars";
  let sessionId: string | undefined;
  let draft = "";
  let search = "";
  let mode: "task" | "chat" = "task";
  let configured = false;
  let description: DescribeResult | undefined;
  let tasks: Task[] = [];
  let chats: AssistantSession[] = [];
  let chatWorkspace: string | undefined;
  let extensions: ExtensionItem[] = [];
  let busy = false;
  let notice = "";
  let sidebarOpen = true;
  let profileOpen = false;
  let inspectorOpen = false;
  let selectedCheckIds: string[] = [];
  let detailTab: "overview" | "changes" | "checks" = "overview";
  let verification: ResultFor<"tasks.verification"> | undefined;
  let diff: DiffResult | undefined;
  let detailError = "";
  let workbenchAvailable = false;
  let events: ProjectionEvent[] = [];
  const payloadCache = new Map<string, unknown>();
  let steerDraft = "";
  let detailGeneration = 0;
  let disposed = false;
  let refreshing = false;
  let initialLoad = true;
  let workspaceGeneration = 0;
  let connectedScope: string | undefined;
  let detailsNeedRefresh = false;
  let modelChoice: "default" | "paid" = "default";
  let paidModelId = "";
  let paidModelConsent = false;
  let paidConsentTerms: string | undefined;
  const approvals = { read: true, write: false, execute: false };
  const native = Boolean(host.marsWorkbench);
  let chatConsent = false;
  let chatRevision = 0;
  const chatCards = new Map<string, CardDraft>();
  let pendingChat:
    | {
        id: string;
        turnId: string;
        prompt: string;
        view: StreamRenderer;
        buffered: string;
      }
    | undefined;
  let chatFrame: number | undefined;
  const shellDoc = doc as unknown as ShellDocument;
  const team = createTeamChatController(
    host.marsTeamChat,
    root as unknown as ShellElement,
    render,
    () => navigate("home"),
  );
  const ide = host.marsIde && createIdeController(shellDoc, host.marsIde);
  const knowledge: KnowledgeViewState = { query: "", kind: "all" };
  let contextTask: InspectResult | undefined;
  let contextError = "";
  let contextGeneration = 0;
  const intro =
    host.marsWelcome &&
    mountWelcomeIntro(host.marsWelcome, doc, () => navigate("sample"));

  function clearContext() {
    contextGeneration++;
    contextTask = undefined;
    contextError = "";
    delete knowledge.pendingTaskId;
    delete knowledge.selectedId;
  }
  async function inspectContext(id: string) {
    const bridge = host.marsWorkbench;
    clearContext();
    if (!bridge || !tasks.some((t) => t.task_id === id)) {
      render();
      return;
    }
    const generation = contextGeneration;
    knowledge.pendingTaskId = id;
    render();
    try {
      const params = { task_id: id };
      const projected = await bridge["tasks.inspect"]({
        ...params,
        include_context_map: true,
      });
      const result =
        !projected.ok && projected.error.kind === "protocol"
          ? await bridge["tasks.inspect"](params)
          : projected;
      if (generation === contextGeneration) {
        if (result.ok) contextTask = result.result;
        else
          contextError =
            "Could not load this session’s knowledge. Try refreshing.";
      }
    } catch {
      if (generation === contextGeneration)
        contextError =
          "Could not load this session’s knowledge. Try refreshing.";
    } finally {
      if (!disposed && generation === contextGeneration) {
        delete knowledge.pendingTaskId;
        if (page === "knowledge" || page === "team") render();
      }
    }
  }

  function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs: Record<string, string> = {},
    ...children: Child[]
  ): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs))
      node.setAttribute(key, value);
    for (const child of children)
      if (child !== null && child !== undefined && child !== false)
        node.append(child);
    return node;
  }
  function icon(name: string) {
    return el(
      "span",
      { class: `icon icon-${name}`, "aria-hidden": "true" },
      paths[name] ?? name,
    );
  }
  function button(
    label: string,
    action: () => void,
    className = "button",
    glyph?: string,
    disabled = false,
  ) {
    const b = el(
      "button",
      { type: "button", class: className },
      glyph ? icon(glyph) : null,
      label,
    );
    b.disabled = disabled;
    b.addEventListener("click", action);
    return b;
  }
  function iconButton(
    label: string,
    glyph: string,
    action: () => void,
    extra = "",
  ) {
    const b = button("", action, `icon-button ${extra}`, glyph);
    b.setAttribute("aria-label", label);
    b.title = label;
    return b;
  }
  function badge(b: Bot, large = false) {
    return el(
      "span",
      {
        class: `bot-avatar ${b.color}${large ? " large" : ""}`,
        "aria-hidden": "true",
      },
      el("span", { class: "bot-eyes" }),
    );
  }
  function save() {
    try {
      host.localStorage?.setItem(STORAGE, serializeDesktopData(data));
    } catch {
      storageAvailable = false;
    }
  }
  function activeBot() {
    return (
      data.bots.find((b) => b.id === botId) ??
      data.bots[0] ?? {
        id: "mars",
        name: "MARS",
        description: "",
        instructions: "",
        color: "blue" as const,
      }
    );
  }
  function localSession() {
    return data.sessions.find((s) => s.id === sessionId);
  }
  function workspaceKey() {
    return description ? JSON.stringify(description.scope) : undefined;
  }
  function task() {
    const id = localSession()?.taskId ?? sessionId;
    return tasks.find((t) => t.task_id === id);
  }
  function chat() {
    return chats.find((c) => c.id === sessionId);
  }
  function stash() {
    const s = localSession();
    if (s) {
      s.draft = draft;
      save();
    }
  }
  function navigate(next: Page) {
    if (busy) return;
    if (page === "team" && next !== "team") team.close();
    stash();
    page = next;
    profileOpen = false;
    search = "";
    render();
    if (next === "editor") void ide?.load();
    if (next === "team") void team.open();
    if ((next === "knowledge" || next === "team") && !contextTask) {
      const selected = task() ?? tasks[0];
      if (selected) void inspectContext(selected.task_id);
    }
  }
  function newSession(id = botId) {
    if (busy) return;
    if (page === "team") team.close();
    stash();
    botId = id;
    sessionId = undefined;
    draft = "";
    events = [];
    payloadCache.clear();
    modelChoice = "default";
    paidModelConsent = false;
    steerDraft = "";
    verification = undefined;
    diff = undefined;
    page = "home";
    notice = "";
    selectedCheckIds = [];
    approvals.write = false;
    approvals.execute = false;
    chatConsent = false;
    chatCards.clear();
    render();
  }
  function openSession(id: string) {
    if (busy) return;
    if (page === "team") team.close();
    stash();
    const changed = sessionId !== id;
    sessionId = id;
    const s = localSession();
    botId = s?.botId ?? "mars";
    mode = chat() ? "chat" : (s?.mode ?? "task");
    draft = s?.draft ?? "";
    page = "home";
    notice = "";
    detailTab = "overview";
    events = [];
    payloadCache.clear();
    modelChoice = "default";
    paidModelConsent = false;
    steerDraft = "";
    verification = undefined;
    diff = undefined;
    approvals.write = false;
    approvals.execute = false;
    chatConsent = false;
    if (changed) chatCards.clear();
    render();
    void loadDetails();
  }
  function currentSessions() {
    const map = new Map<
      string,
      { id: string; title: string; status: string; bot: string; time: number }
    >();
    for (const s of data.sessions) {
      if (native && s.workspace && s.workspace !== workspaceKey()) continue;
      if (native && s.taskId && !tasks.some((t) => t.task_id === s.taskId))
        continue;
      map.set(s.id, {
        id: s.id,
        title: s.title,
        status: s.taskId
          ? (tasks.find((t) => t.task_id === s.taskId)?.status ?? "saved")
          : "draft",
        bot: s.botId,
        time: s.updatedAt,
      });
    }
    for (const t of tasks)
      if (!data.sessions.some((s) => s.taskId === t.task_id))
        map.set(t.task_id, {
          id: t.task_id,
          title: t.request.slice(0, 80),
          status: t.status,
          bot: "mars",
          time: 0,
        });
    for (const c of chats)
      map.set(c.id, {
        id: c.id,
        title: data.sessions.find((s) => s.id === c.id)?.title ?? c.title,
        status: "chat",
        bot: data.sessions.find((s) => s.id === c.id)?.botId ?? "mars",
        time: data.sessions.find((s) => s.id === c.id)?.updatedAt ?? 0,
      });
    return [...map.values()]
      .sort((a, b) => b.time - a.time)
      .filter((s) => s.title.toLowerCase().includes(search.toLowerCase()));
  }
  async function refresh() {
    if (refreshing || disposed) return;
    refreshing = true;
    const generation = workspaceGeneration;
    const wasAvailable = workbenchAvailable;
    const hadTasks = tasks.length > 0;
    const before = JSON.stringify([
      description,
      tasks,
      chats,
      configured,
      notice,
    ]);
    try {
      const bridge = host.marsWorkbench;
      if (bridge) {
        const [d, t] = await Promise.all([
          bridge["workbench.describe"]({ include_paid_models: true }).then(
            (result) => (result.ok ? result : bridge["workbench.describe"]({})),
          ),
          bridge["tasks.list"]({}),
        ]);
        if (disposed || generation !== workspaceGeneration) return;
        workbenchAvailable = d.ok && t.ok;
        if (d.ok) {
          const scope = JSON.stringify(d.result.scope);
          // Key/model updates reconnect the same project: keep its in-progress prompt.
          // Only an actual scope change may clear a selected session or unsaved draft.
          if (connectedScope && connectedScope !== scope) {
            sessionId = undefined;
            draft = "";
            mode = "task";
            selectedCheckIds = [];
            modelChoice = "default";
            paidModelConsent = false;
            payloadCache.clear();
            clearContext();
          }
          connectedScope = scope;
          description = d.result;
        }
        if (t.ok) tasks = t.result;
        if (!d.ok) notice = d.error.message;
        else if (!t.ok) notice = t.error.message;
      }
      if (host.marsAssistant && !busy) {
        const revision = chatRevision;
        const r = await host.marsAssistant.request({ action: "load" });
        if (
          disposed ||
          generation !== workspaceGeneration ||
          revision !== chatRevision
        )
          return;
        if (r.ok) {
          configured = r.configured;
          chats = r.sessions;
          chatWorkspace = r.workspace;
        } else if (initialLoad) notice = r.error;
      }
    } catch {
      if (generation === workspaceGeneration) workbenchAvailable = false;
      if (initialLoad)
        notice =
          "The local workbench is not ready. You can still save drafts and set up your bots.";
    } finally {
      refreshing = false;
      if (generation !== workspaceGeneration) {
        if (!disposed) void refresh();
      } else {
        const needsContext = page === "knowledge" || page === "team";
        const contextId = knowledge.pendingTaskId ?? contextTask?.task_id;
        if (
          !workbenchAvailable ||
          (contextId && !tasks.some((t) => t.task_id === contextId))
        ) {
          if (contextId) clearContext();
        }
        if (
          needsContext &&
          workbenchAvailable &&
          !knowledge.pendingTaskId &&
          !contextTask &&
          !contextError
        ) {
          const selected = task() ?? tasks[0];
          if (selected && (!wasAvailable || !hadTasks || contextId))
            void inspectContext(selected.task_id);
        }
        const changed =
          wasAvailable !== workbenchAvailable ||
          before !==
            JSON.stringify([description, tasks, chats, configured, notice]);
        const wasInitial = initialLoad;
        initialLoad = false;
        if (
          !disposed &&
          (wasInitial || changed) &&
          !["profile", "customize", "mods", "bots", "help", "editor"].includes(
            page,
          )
        )
          render();
        if (!disposed && detailsNeedRefresh && (!sessionId || task())) {
          detailsNeedRefresh = false;
          void loadDetails();
        }
      }
    }
  }
  async function loadDetails() {
    const t = task();
    const generation = ++detailGeneration;
    if (!t || !host.marsWorkbench) return;
    const id = t.task_id;
    try {
      const bridge = host.marsWorkbench;
      const [v, d] = await Promise.all([
        bridge["tasks.verification"]({ task_id: id, include_check_logs: true }),
        bridge["tasks.diff"]({ task_id: id }),
      ]);
      if (disposed || generation !== detailGeneration || task()?.task_id !== id)
        return;
      verification = v.ok ? v.result : undefined;
      diff = d.ok ? d.result : undefined;
      detailError = !v.ok ? v.error.message : !d.ok ? d.error.message : "";
      const freshEvents: (typeof events)[number]["event"][] = [];
      let after = events.at(-1)?.event.event_id;
      // Advance the host cursor rather than repeatedly requesting its first page.
      // Bound each refresh; long histories continue from the last cursor next time.
      for (let page = 0; page < 100; page++) {
        const result = await bridge["tasks.events"]({
          task_id: id,
          ...(after ? { after_event_id: after } : {}),
        });
        if (
          disposed ||
          generation !== detailGeneration ||
          task()?.task_id !== id
        )
          return;
        if (!result.ok) {
          detailError = result.error.message;
          break;
        }
        const next = result.result.at(-1)?.event_id;
        if (!next || next === after) break;
        freshEvents.push(...result.result);
        after = next;
      }
      {
        const rows = [...events.map((row) => row.event), ...freshEvents].slice(
          -100,
        );
        let totalBytes = 0;
        const hydrated: ProjectionEvent[] = [];
        const activePayloads = new Set<string>();
        for (const event of rows) {
          if (
            event.payload.byte_length > 128 * 1024 ||
            totalBytes + event.payload.byte_length > 512 * 1024
          ) {
            hydrated.push({ event });
            continue;
          }
          totalBytes += event.payload.byte_length;
          const ref = event.payload;
          const key = JSON.stringify([
            id,
            ref.artifact_id,
            ref.sha256,
            ref.byte_length,
            ref.media_type,
          ]);
          activePayloads.add(key);
          if (payloadCache.has(key)) {
            hydrated.push({ event, payload: payloadCache.get(key) });
            continue;
          }
          try {
            const payload = await bridge["tasks.artifact"]({
              task_id: id,
              artifact: event.payload,
            });
            if (
              payload.ok &&
              (await verifyArtifact(
                event.payload,
                payload.result,
                globalThis.crypto.subtle,
              ))
            ) {
              const bytes = Uint8Array.from(
                atob(payload.result.data_base64),
                (c) => c.charCodeAt(0),
              );
              if (
                disposed ||
                generation !== detailGeneration ||
                task()?.task_id !== id
              )
                return;
              const parsed: unknown = JSON.parse(
                new TextDecoder().decode(bytes),
              );
              payloadCache.set(key, parsed);
              hydrated.push({ event, payload: parsed });
            } else hydrated.push({ event });
          } catch {
            hydrated.push({ event });
          }
        }
        if (generation !== detailGeneration || task()?.task_id !== id) return;
        for (const key of payloadCache.keys())
          if (!activePayloads.has(key)) payloadCache.delete(key);
        events = hydrated;
      }
    } catch {
      detailError = "Could not load session details. Try refreshing.";
    }
    if (!disposed) render();
  }
  function makeLocal(): LocalSession {
    const existing = localSession();
    if (existing) return existing;
    if (data.sessions.length >= 200)
      throw new Error(
        "Your local session library is full. Remove a local copy from Sessions to make room.",
      );
    const s: LocalSession = {
      id: chat()?.id ?? globalThis.crypto.randomUUID(),
      botId,
      title: draft.trim().slice(0, 80) || "Untitled session",
      draft,
      updatedAt: Date.now(),
      mode,
    };
    const workspace = workspaceKey();
    if (workspace) s.workspace = workspace;
    data.sessions.unshift(s);
    sessionId = s.id;
    save();
    return s;
  }
  function saveDraft() {
    try {
      const s = makeLocal();
      s.draft = draft;
      s.title = draft.trim().slice(0, 80) || s.title;
      s.updatedAt = Date.now();
      save();
      notice = "Draft saved on this device.";
      render();
    } catch (error) {
      notice = error instanceof Error ? error.message : "Could not save draft.";
      render();
    }
  }
  async function configure() {
    if (!host.marsAssistant) {
      notice =
        "Model connections are available in the installed MARS desktop app. This browser preview keeps your bots, drafts, profile, and appearance on this device.";
      render();
      return;
    }
    try {
      const r = await host.marsAssistant.request({ action: "settings" });
      if (!r.ok) {
        notice = r.error;
        render();
      }
    } catch {
      notice = "Could not open model settings.";
      render();
    }
  }
  function clearPendingChat() {
    pendingChat = undefined;
    if (chatFrame !== undefined)
      doc.defaultView?.cancelAnimationFrame(chatFrame);
    chatFrame = undefined;
  }
  function beginPendingChat(id: string, prompt: string) {
    const turnId = globalThis.crypto.randomUUID();
    chatRevision++;
    pendingChat = {
      id,
      turnId,
      prompt,
      view: new StreamRenderer(shellDoc),
      buffered: "",
    };
    render();
    const pane = doc.querySelector(".conversation");
    if (pane) pane.scrollTop = pane.scrollHeight;
    return turnId;
  }
  const stopChatDeltas = host.marsAssistant?.onDelta?.(({ turnId, text }) => {
    const pending = pendingChat;
    if (!pending || pending.turnId !== turnId || disposed) return;
    pending.buffered += text;
    const flush = () => {
      chatFrame = undefined;
      if (pendingChat !== pending || !pending.buffered) return;
      const pane = doc.querySelector(".conversation");
      const follow =
        pane && pane.scrollHeight - pane.clientHeight - pane.scrollTop < 48;
      pending.view.append(pending.buffered);
      pending.buffered = "";
      if (follow) pane.scrollTop = pane.scrollHeight;
    };
    const win = doc.defaultView;
    if (!win) flush();
    else if (chatFrame === undefined)
      chatFrame = win.requestAnimationFrame(flush);
  });
  async function interact(interaction: Interaction) {
    const assistant = host.marsAssistant;
    const session = chat();
    if (
      busy ||
      !configured ||
      !chatConsent ||
      !assistant ||
      !session ||
      !chatWorkspace
    )
      return;
    const generation = workspaceGeneration;
    busy = true;
    notice = "";
    const turnId = beginPendingChat(session.id, describeAction(interaction));
    try {
      const result = await assistant.request({
        action: "interact",
        workspace: chatWorkspace,
        id: session.id,
        seenMessages: session.messages.length,
        interaction,
        turnId,
        consent: true,
      });
      if (disposed || generation !== workspaceGeneration) return;
      if (!result.ok) throw new Error(result.error);
      chats = result.sessions;
      configured = result.configured;
      chatWorkspace = result.workspace;
      chatConsent = false;
    } catch (error) {
      if (disposed || generation !== workspaceGeneration) return;
      notice =
        error instanceof Error
          ? error.message
          : "Could not send the card response.";
    } finally {
      clearPendingChat();
      busy = false;
      if (!disposed) {
        render();
        void refresh();
      }
    }
  }
  async function send() {
    if (busy || !draft.trim()) return;
    const text = draft.trim();
    if (containsModelKey(taskPrompt(activeBot(), text))) {
      notice =
        "Remove the API key from your message or bot instructions. Use Settings → Model connection instead. Nothing was sent.";
      render();
      return;
    }
    if (!native) {
      saveDraft();
      notice =
        "Draft saved. Run this session in the installed desktop app to use the local workbench and your model.";
      render();
      return;
    }
    if (mode === "chat" && (!configured || !chatWorkspace)) {
      navigate("settings");
      return;
    }
    if (mode === "chat" && !chatConsent) {
      notice =
        "Allow this message and chat history to be sent to your model before sending.";
      render();
      return;
    }
    const generation = workspaceGeneration;
    busy = true;
    notice = "";
    render();
    try {
      if (mode === "task") validateModel();
      const s = makeLocal();
      if (mode === "chat" && host.marsAssistant && chatWorkspace) {
        const prompt = taskPrompt(activeBot(), text);
        if (prompt.length > 8000)
          throw new Error(
            "Your message and bot instructions together must be under 8,000 characters.",
          );
        const turnId = beginPendingChat(s.id, text);
        const r = await host.marsAssistant.request({
          action: "send",
          workspace: chatWorkspace,
          id: s.id,
          text: prompt,
          seenMessages: chat()?.messages.length ?? 0,
          turnId,
          consent: true,
        });
        if (disposed || generation !== workspaceGeneration) return;
        if (!r.ok) throw new Error(r.error);
        chats = r.sessions;
        configured = r.configured;
        chatWorkspace = r.workspace;
        draft = "";
        s.draft = "";
        chatConsent = false;
      } else if (host.marsWorkbench && description) {
        if (!s.taskId) {
          const id = `desktop-${s.id}`;
          const t: Task = {
            schema_version: 1,
            task_id: id,
            session_id: s.id,
            scope: description.scope,
            request: taskPrompt(activeBot(), text),
            acceptance_criteria: [text],
            budget: {
              max_tokens: 120000,
              max_usd: 5,
              max_duration_ms: 600000,
              max_depth: 3,
              max_concurrency: 2,
            },
            status: "pending",
            revision: 0,
            specialist_revision: null,
            artifacts: [],
          };
          const r = await host.marsWorkbench["tasks.create"]({
            task: t,
            launch_key: id,
          });
          if (disposed || generation !== workspaceGeneration) return;
          if (!r.ok) throw new Error(r.error.message);
          s.taskId = r.result.task_id;
          tasks.unshift(r.result);
          s.draft = "";
          draft = "";
          save();
        }
        await startTask();
      } else
        throw new Error(
          "The workbench is still connecting. Your draft is saved; try again shortly.",
        );
      s.updatedAt = Date.now();
      save();
    } catch (error) {
      if (disposed || generation !== workspaceGeneration) return;
      notice =
        error instanceof Error
          ? error.message
          : "The session could not start. Your draft is saved.";
    } finally {
      clearPendingChat();
      busy = false;
      if (!disposed) {
        render();
        await refresh();
        void loadDetails();
      }
    }
  }
  async function startTask() {
    const t = task();
    if (!t || !host.marsWorkbench)
      throw new Error(
        "This session is not in the current project. Open its project or start a new session.",
      );
    validateModel();
    const pricing = paidPricing();
    const r = await host.marsWorkbench["tasks.start"]({
      task_id: t.task_id,
      expected_revision: t.revision,
      approvals: { ...approvals },
      ...(modelChoice === "paid" && pricing
        ? { model_id: paidModelId.trim(), approved_model_pricing: pricing }
        : {}),
      required_checks: approvals.execute
        ? selectedCheckIds.map((id) => ({
            kind: "host_test" as const,
            check_id: id,
          }))
        : [],
    });
    if (!r.ok) throw new Error(r.error.message);
    tasks = tasks.map((old) => (old.task_id === t.task_id ? r.result : old));
    notice = "Session started in your local workbench.";
  }
  async function taskAction(action: "start" | "cancel" | "resume") {
    if (busy || !host.marsWorkbench || !task()) return;
    busy = true;
    notice = "";
    render();
    try {
      if (action === "start") await startTask();
      else {
        const t = task();
        if (!t) return;
        const r =
          action === "resume"
            ? await host.marsWorkbench["tasks.resume"]({
                task_id: t.task_id,
                expected_revision: t.revision,
              })
            : await host.marsWorkbench["tasks.cancel"]({ task_id: t.task_id });
        if (!r.ok) throw new Error(r.error.message);
        notice =
          action === "resume" ? "Session resumed." : "Session cancelled.";
      }
    } catch (error) {
      notice =
        error instanceof Error ? error.message : "Session action failed.";
    } finally {
      busy = false;
      await refresh();
      void loadDetails();
    }
  }
  function field(label: string, value: string, max: number, multiline = false) {
    const input = multiline
      ? el("textarea", { rows: "5", maxlength: String(max) })
      : el("input", { type: "text", maxlength: String(max) });
    input.value = value;
    return {
      input,
      node: el("label", { class: "field" }, el("span", {}, label), input),
    };
  }
  function formSubmit(
    form: HTMLFormElement,
    label: string,
    action: () => void,
  ) {
    const b = el("button", { type: "submit", class: "button primary" }, label);
    form.append(b);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      action();
    });
  }
  function modal(title: string, body: HTMLElement, action: HTMLButtonElement) {
    const previousFocus = doc.activeElement;
    const overlay = el("div", { class: "modal-overlay" });
    const panel = el("section", {
      class: "modal",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": title,
    });
    const close = () => {
      overlay.remove();
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
    };
    const cancel = button("Keep local copy", close, "button");
    panel.append(
      el(
        "header",
        { class: "modal-header" },
        el("h2", {}, title),
        iconButton("Close", "close", close),
      ),
      body,
      el("div", { class: "session-actions" }, cancel, action),
    );
    overlay.append(panel);
    doc.body.append(overlay);
    cancel.focus();
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) close();
    });
    panel.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
      if (e.key === "Tab") {
        const buttons = Array.from(
          panel.querySelectorAll<HTMLButtonElement>("button"),
        );
        const first = buttons[0],
          last = buttons.at(-1);
        if (e.shiftKey && doc.activeElement === first) {
          e.preventDefault();
          last?.focus();
        } else if (!e.shiftKey && doc.activeElement === last) {
          e.preventDefault();
          first?.focus();
        }
      }
    });
    return close;
  }
  function botEditor(edit?: Bot) {
    if (busy) return;
    const previousFocus = doc.activeElement;
    const overlay = el("div", { class: "modal-overlay" });
    const panel = el("section", {
      class: "modal",
      role: "dialog",
      "aria-modal": "true",
      "aria-labelledby": "bot-dialog-title",
    });
    const close = () => {
      overlay.remove();
      if (previousFocus instanceof HTMLElement) previousFocus.focus();
    };
    panel.append(
      el(
        "header",
        { class: "modal-header" },
        el(
          "h2",
          { id: "bot-dialog-title" },
          edit ? "Edit bot" : "Create a bot",
        ),
        iconButton("Close", "close", close),
      ),
      el(
        "p",
        { class: "muted" },
        "Give your bot a role and instructions. Choose it when you start a session.",
      ),
    );
    const name = field("Name", edit?.name ?? "", 60);
    name.input.required = true;
    name.input.placeholder = "e.g. Code reviewer";
    const desc = field("Description", edit?.description ?? "", 200);
    desc.input.placeholder = "What does this bot help with?";
    const instructions = field(
      "Instructions",
      edit?.instructions ?? "",
      4000,
      true,
    );
    instructions.input.placeholder = "Tell your bot how to approach its work…";
    const color = el(
      "select",
      { "aria-label": "Bot color" },
      ...(["blue", "green", "orange", "purple"] as const).map((c) =>
        el("option", { value: c }, c[0]?.toUpperCase() + c.slice(1)),
      ),
    );
    color.value = edit?.color ?? "blue";
    const form = el(
      "form",
      { class: "stack" },
      name.node,
      desc.node,
      instructions.node,
      el("label", { class: "field" }, el("span", {}, "Color"), color),
    );
    formSubmit(form, edit ? "Save changes" : "Create bot", () => {
      if (!name.input.value.trim()) return;
      if (!edit && data.bots.length >= 100) {
        notice = "Your bot library is full.";
        close();
        render();
        return;
      }
      const b: Bot = {
        id: edit?.id ?? globalThis.crypto.randomUUID(),
        name: name.input.value.trim(),
        description: desc.input.value.trim(),
        instructions: instructions.input.value.trim(),
        color: color.value as Bot["color"],
      };
      data.bots = edit
        ? data.bots.map((v) => (v.id === edit.id ? b : v))
        : [...data.bots, b];
      save();
      close();
      botId = b.id;
      page = "bots";
      render();
    });
    panel.append(form);
    overlay.append(panel);
    doc.body.append(overlay);
    name.input.focus();
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) close();
    });
    panel.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
      if (event.key === "Tab") {
        const nodes = Array.from(
          panel.querySelectorAll<HTMLElement>("button,input,textarea,select"),
        );
        const first = nodes[0],
          last = nodes.at(-1);
        if (event.shiftKey && doc.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && doc.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }
    });
  }
  function rail() {
    const profile = button(
      data.profile.name.slice(0, 1).toUpperCase(),
      () => {
        profileOpen = !profileOpen;
        render();
      },
      "profile-avatar",
    );
    profile.setAttribute("aria-label", "Profile menu");
    profile.setAttribute("aria-expanded", String(profileOpen));
    const nav = (id: Page, label: string, glyph: string) => {
      const b = iconButton(
        label,
        glyph,
        () => (id === "home" ? newSession() : navigate(id)),
        page === id || (id === "bots" && page === "home") ? "selected" : "",
      );
      if (page === id) b.setAttribute("aria-current", "page");
      return b;
    };
    return el(
      "nav",
      { class: "rail", "aria-label": "Main navigation" },
      el(
        "div",
        { class: "desktop-brand" },
        button("M", () => newSession(), "brand-mark"),
      ),
      el(
        "div",
        { class: "rail-main" },
        nav("home", "New session", "home"),
        nav("bots", "Bots", "bots"),
        nav("needs", "Needs you", "needs"),
        nav("sessions", "Sessions", "sessions"),
        nav("mods", "Mods", "mods"),
        ide ? nav("editor", "Editor", "editor") : null,
        nav("knowledge", "Knowledge", "knowledge"),
        host.marsTeamChat ? nav("team", "Team Chat", "team") : null,
      ),
      el(
        "div",
        { class: "rail-bottom" },
        nav("customize", "Customizations", "customize"),
        nav("settings", "Settings", "settings"),
        nav("help", "Help", "help"),
        profile,
      ),
    );
  }
  function sidebar() {
    const needs =
      tasks.filter((t) => t.status === "paused" || t.status === "failed")
        .length + (!configured ? 1 : 0);
    const list = currentSessions();
    const input = el("input", {
      class: "search-input",
      type: "search",
      placeholder: "Search sessions…",
      "aria-label": "Search sessions",
      "data-focus": "sidebar-search",
    });
    input.value = search;
    input.addEventListener("input", () => {
      search = input.value;
      render();
    });
    return el(
      "aside",
      {
        class: `sidebar${sidebarOpen ? "" : " collapsed"}`,
        "aria-label": "Workspace sidebar",
      },
      el(
        "header",
        { class: "sidebar-header" },
        button(
          "Personal workspace",
          () => navigate("profile"),
          "workspace-switch",
          "chevron",
        ),
        iconButton("Toggle sidebar", "split", () => {
          sidebarOpen = !sidebarOpen;
          render();
        }),
      ),
      el(
        "div",
        { class: "sidebar-scroll" },
        el(
          "div",
          { class: "section-label" },
          "Bots",
          iconButton("Create bot", "plus", () => botEditor()),
        ),
        el(
          "div",
          { class: "bot-list" },
          ...data.bots.map((b) => {
            const row = button(
              "",
              () => newSession(b.id),
              `bot-row ${botId === b.id && page === "home" ? "active" : ""}`,
            );
            row.append(
              badge(b),
              el(
                "span",
                { class: "bot-row-copy" },
                el("strong", {}, b.name),
                el("small", {}, b.description || "Custom bot"),
              ),
            );
            return row;
          }),
        ),
        button("All bots", () => navigate("bots"), "sidebar-link"),
        el(
          "div",
          { class: "section-label spaced" },
          "Needs you",
          el("span", { class: "count" }, String(needs)),
        ),
        !configured
          ? button(
              "Connect your model",
              () => navigate("settings"),
              "attention-row",
              "plus",
            )
          : null,
        ...tasks
          .filter((t) => t.status === "paused" || t.status === "failed")
          .slice(0, 3)
          .map((t) =>
            button(
              t.request.slice(0, 50),
              () =>
                openSession(
                  data.sessions.find((s) => s.taskId === t.task_id)?.id ??
                    t.task_id,
                ),
              "sidebar-task",
              "needs",
            ),
          ),
        needs === 0
          ? el("p", { class: "sidebar-empty" }, "You’re all caught up")
          : null,
        el(
          "div",
          { class: "section-label spaced" },
          "Sessions",
          iconButton("New session", "plus", () => newSession()),
        ),
        input,
        list.length
          ? el(
              "div",
              { class: "session-list" },
              ...list.slice(0, 30).map((s) => {
                const b = button(
                  "",
                  () => openSession(s.id),
                  `session-row ${sessionId === s.id ? "active" : ""}`,
                );
                b.setAttribute("data-session-id", s.id);
                b.append(
                  el("span", { class: `status-dot ${s.status}` }),
                  el("span", {}, s.title || "Untitled session"),
                );
                return b;
              }),
            )
          : el(
              "div",
              { class: "sidebar-empty" },
              "Your sessions will appear here.",
            ),
      ),
      el(
        "footer",
        { class: "sidebar-footer" },
        el("span", {
          class: `status-dot ${description ? "running" : "draft"}`,
        }),
        native
          ? (description?.workspaceLabel ?? "Connecting to workbench…")
          : "Local preview",
        el("span", { class: "shortcut" }, "⌘ K"),
      ),
    );
  }
  function pageHeader(title: string, subtitle?: string, action?: HTMLElement) {
    return el(
      "header",
      { class: "page-heading" },
      el(
        "div",
        {},
        el("h1", {}, title),
        subtitle ? el("p", { class: "muted" }, subtitle) : null,
      ),
      action,
    );
  }
  function toolbar() {
    const titles: Record<Page, string> = {
      home: activeBot().name,
      bots: "Bots",
      sessions: "Sessions",
      editor: "Editor",
      knowledge: "Knowledge",
      team: "Team Chat",
      sample: "Recorded sample",
      needs: "Needs you",
      mods: "Mods",
      settings: "Settings",
      customize: "Customizations",
      profile: "Profile",
      help: "Help",
    };
    return el(
      "header",
      { class: "topbar" },
      el(
        "div",
        { class: "breadcrumb" },
        !sidebarOpen
          ? iconButton("Show sidebar", "split", () => {
              sidebarOpen = true;
              render();
            })
          : null,
        page === "home"
          ? badge(activeBot())
          : icon(page === "needs" ? "needs" : page),
        el("span", {}, titles[page]),
        el("span", { class: "crumb-divider" }, "/"),
        el(
          "span",
          { class: "muted crumb-title" },
          page === "home"
            ? (localSession()?.title ??
                chat()?.title ??
                task()?.request.slice(0, 60) ??
                "New session")
            : "Personal workspace",
        ),
      ),
      el(
        "div",
        { class: "topbar-actions" },
        !native
          ? el("span", { class: "preview-label" }, "Desktop preview")
          : el("span", { class: "local-label" }, "Local workspace"),
        iconButton("New session", "plus", () => newSession()),
        page === "home"
          ? iconButton("Toggle session details", "split", () => {
              inspectorOpen = !inspectorOpen;
              render();
            })
          : null,
      ),
    );
  }
  function checkbox(
    label: string,
    checked: boolean,
    onChange: (value: boolean) => void,
    disabled = false,
    focusKey?: string,
  ) {
    const input = el("input", { type: "checkbox" });
    if (focusKey) input.setAttribute("data-focus", focusKey);
    input.checked = checked;
    input.disabled = disabled;
    input.addEventListener("change", () => onChange(input.checked));
    return el("label", { class: "check-label" }, input, label);
  }
  function permissions() {
    const checks = description?.checks ?? [];
    return el(
      "div",
      { class: "permissions" },
      el("span", { class: "muted" }, "Allow for this session"),
      checkbox("Read files", approvals.read, (v) => {
        approvals.read = v;
      }),
      checkbox("Edit files", approvals.write, (v) => {
        approvals.write = v;
      }),
      checkbox(
        "Run commands",
        approvals.execute,
        (v) => {
          approvals.execute = v;
          render();
        },
        !description?.capabilities.execute,
      ),
      approvals.execute && checks.length
        ? el(
            "div",
            { class: "host-checks" },
            el("p", { class: "muted" }, "Host checks"),
            ...checks.map((c) =>
              checkbox(c.label, selectedCheckIds.includes(c.id), (v) => {
                selectedCheckIds = v
                  ? [...selectedCheckIds, c.id]
                  : selectedCheckIds.filter((id) => id !== c.id);
              }),
            ),
          )
        : null,
    );
  }
  function paidLaunchBlocked() {
    return (
      modelChoice === "paid" &&
      (!description?.policy?.allow_paid ||
        !paidModelId.trim() ||
        !paidTerms() ||
        !paidModelConsent ||
        paidConsentTerms !== paidTerms())
    );
  }
  function validateModel() {
    if (modelChoice !== "paid") return;
    if (!description?.policy?.allow_paid)
      throw new Error("Paid models are not enabled by this workbench.");
    if (!paidModelId.trim())
      throw new Error("Enter a host-configured paid model ID.");
    if (!paidTerms())
      throw new Error(
        "Input and output rates must be configured by the host before paid approval.",
      );
    if (!paidModelConsent || paidConsentTerms !== paidTerms())
      throw new Error("Approve paid model usage before starting this session.");
  }
  function paidModel() {
    return description?.paid_models?.find(
      (model) => model.model_id === paidModelId.trim(),
    );
  }
  function paidPricing() {
    const model = paidModel();
    if (
      !model ||
      model.input_per_million_usd === null ||
      model.output_per_million_usd === null
    )
      return;
    return {
      model_id: model.model_id,
      provider_id: model.provider_id,
      input_per_million_usd: model.input_per_million_usd,
      output_per_million_usd: model.output_per_million_usd,
    };
  }
  function paidTerms() {
    const pricing = paidPricing();
    if (!pricing) return;
    return JSON.stringify([
      workspaceKey(),
      pricing,
      task()?.budget.max_usd ?? 5,
    ]);
  }
  function modelControls() {
    const select = el(
      "select",
      {
        class: "mode-select",
        "aria-label": "Task model",
        "data-model-choice": "",
      },
      el("option", { value: "default" }, "Host default model"),
      el(
        "option",
        {
          value: "paid",
          ...(!description?.policy?.allow_paid ? { disabled: "" } : {}),
        },
        "Host-configured paid model",
      ),
    );
    select.value = modelChoice;
    select.disabled = busy;
    select.addEventListener("change", () => {
      modelChoice = select.value === "paid" ? "paid" : "default";
      paidModelConsent = false;
      render();
    });
    const controls = el("div", { class: "model-launch" }, select);
    if (modelChoice === "paid") {
      const model = paidModel();
      const terms = paidTerms();
      const input = el("input", {
        type: "text",
        maxlength: "256",
        placeholder: "Host-configured paid model ID",
        "aria-label": "Paid model ID",
        "data-focus": "paid-model-id",
      });
      input.value = paidModelId;
      input.disabled = busy;
      input.addEventListener("input", () => {
        paidModelId = input.value;
        paidModelConsent = false;
        render();
      });
      controls.append(
        el("label", { class: "field" }, "Paid model ID", input),
        el(
          "p",
          { class: "muted", "data-paid-rates": "" },
          terms && model
            ? `${model.model_id} via ${model.provider_id}: input $${model.input_per_million_usd} / 1M tokens · output $${model.output_per_million_usd} / 1M tokens.`
            : "Input and output rates unavailable. Configure both rates for this model on the host before approving paid usage.",
        ),
        el(
          "p",
          { class: "muted" },
          `Approval applies only to this session, within its $${task()?.budget.max_usd ?? 5} budget.`,
        ),
        checkbox(
          "I approve paid model usage for this session",
          paidModelConsent && paidConsentTerms === terms,
          (value) => {
            paidModelConsent = value;
            paidConsentTerms = value ? terms : undefined;
            render();
          },
          busy || !terms,
        ),
      );
    }
    return controls;
  }
  function composer() {
    const input = el("textarea", {
      class: "composer-input",
      rows: "3",
      maxlength: "8000",
      placeholder: `Ask ${activeBot().name} to build, fix, or explore something…`,
      "aria-label": "Session request",
      "data-focus": "composer",
    });
    input.value = draft;
    input.disabled = busy;
    input.addEventListener("input", () => {
      draft = input.value;
      const s = localSession();
      if (s) {
        s.draft = draft;
        save();
      }
      const submit = doc.querySelector<HTMLButtonElement>("[data-send]");
      if (submit)
        submit.disabled =
          busy || !draft.trim() || (mode === "task" && paidLaunchBlocked());
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void send();
      }
    });
    const select = el(
      "select",
      { "aria-label": "Session mode", class: "mode-select" },
      el("option", { value: "task" }, "Agent session"),
      el("option", { value: "chat" }, "Chat"),
    );
    select.value = mode;
    select.disabled = busy || Boolean(chat() || localSession()?.taskId);
    select.addEventListener("change", () => {
      mode = select.value as typeof mode;
      const s = localSession();
      if (s) {
        s.mode = mode;
        save();
      }
      render();
    });
    const submit = iconButton(
      native ? "Send request" : "Save session draft",
      "send",
      () => void send(),
      "send-button",
    );
    submit.setAttribute("data-send", "true");
    submit.disabled =
      busy || !draft.trim() || (mode === "task" && paidLaunchBlocked());
    return el(
      "div",
      { class: "composer-wrap" },
      el(
        "div",
        { class: "composer" },
        input,
        el(
          "div",
          { class: "composer-bottom" },
          el(
            "div",
            { class: "composer-options" },
            select,
            button(
              configured ? "Model connected" : "Connect model",
              () => void configure(),
              "model-chip",
              configured ? "needs" : "plus",
            ),
          ),
          el(
            "div",
            { class: "composer-submit" },
            button("Save draft", saveDraft, "text-button"),
            submit,
          ),
        ),
      ),
      mode === "task"
        ? el("div", {}, permissions(), modelControls())
        : checkbox(
            "Send this message and chat history to my model",
            chatConsent,
            (v) => {
              chatConsent = v;
              render();
            },
            busy,
            "chat-consent",
          ),
      el(
        "p",
        { class: "composer-hint" },
        mode === "task"
          ? "Runs locally with your permissions · $5 budget · 10 minute limit"
          : "Chat uses your connected model. No file or tool access.",
        el("span", {}, "Ctrl / ⌘ + Enter"),
      ),
    );
  }
  function chatMessage(role: "user" | "assistant", content: Child) {
    return el(
      "article",
      { class: `message ${role}` },
      el(
        "div",
        { class: "message-avatar" },
        role === "user" ? data.profile.name.slice(0, 1) : badge(activeBot()),
      ),
      el(
        "div",
        { class: "message-copy" },
        el(
          "strong",
          {},
          role === "user" ? data.profile.name : activeBot().name,
        ),
        el("div", { class: "message-text" }, content),
      ),
    );
  }
  function sessionView() {
    const t = task();
    const c = chat();
    const pending = pendingChat?.id === sessionId ? pendingChat : undefined;
    if (t) return taskView(t);
    const conversation = el("div", {
      class: `conversation ${c || pending ? "has-messages" : ""}`,
    });
    if (c || pending) {
      conversation.append(
        el(
          "div",
          { class: "messages" },
          ...(c?.messages ?? []).map((m, index, messages) => {
            const reply =
              m.role === "assistant"
                ? new StreamRenderer(
                    shellDoc,
                    useGenUIActions(
                      messages,
                      index,
                      busy
                        ? "Wait for the current reply."
                        : !configured
                          ? "Connect a model to send a response."
                          : !chatConsent
                            ? "Allow sharing this chat with your model to send a response."
                            : undefined,
                      chatCards,
                      (action) => void interact(action),
                    ),
                  )
                : undefined;
            reply?.append(m.content, true);
            return chatMessage(
              m.role,
              reply
                ? (reply.element as unknown as HTMLElement)
                : m.interaction
                  ? describeAction(m.interaction)
                  : m.content,
            );
          }),
          pending ? chatMessage("user", pending.prompt) : null,
          pending
            ? chatMessage(
                "assistant",
                pending.view.element as unknown as HTMLElement,
              )
            : null,
        ),
      );
    } else {
      const suggestions = [
        [
          "Build something",
          "Turn an idea into working software.",
          "Help me build ",
        ],
        [
          "Fix a bug",
          "Get to the root of an issue.",
          "Help me investigate and fix ",
        ],
        [
          "Explore a codebase",
          "Understand how things fit together.",
          "Explore this codebase and explain ",
        ],
      ];
      conversation.append(
        el(
          "section",
          { class: "welcome" },
          activeBot().id === "mars" && intro
            ? el(
                "div",
                {
                  class: "intro-slot",
                  "data-welcome-mark": "",
                  "aria-hidden": "true",
                },
                el("div", { class: "orbit-mark" }),
              )
            : badge(activeBot(), true),
          el(
            "h1",
            { id: "welcome-heading", tabindex: "-1" },
            activeBot().id === "mars"
              ? "What would you like to work on?"
              : `What’s next for ${activeBot().name}?`,
          ),
          el(
            "p",
            {},
            activeBot().id === "mars"
              ? "An idea, a tricky bug, or the next thing on your list."
              : activeBot().description,
          ),
          el(
            "div",
            { class: "suggestions" },
            ...suggestions.map(([title, sub, prompt]) =>
              buttonCard(title ?? "", sub ?? "", () => {
                draft = prompt ?? "";
                render();
                doc
                  .querySelector<HTMLTextAreaElement>(".composer-input")
                  ?.focus();
              }),
            ),
          ),
          !configured
            ? button(
                "Connect a model to start working",
                () => navigate("settings"),
                "welcome-setup",
                "plus",
              )
            : null,
          button(
            "Explore a recorded sample",
            () => navigate("sample"),
            "sample-link",
          ),
        ),
      );
    }
    conversation.append(composer());
    return el(
      "div",
      { class: "session-workspace" },
      conversation,
      inspectorOpen && !data.mods.includes("focus") ? detailPanel() : null,
    );
  }
  function buttonCard(title: string, sub: string, action: () => void) {
    const b = button("", action, "suggestion");
    b.append(
      el("strong", {}, title, el("span", { "aria-hidden": "true" }, "↗")),
      el("small", {}, sub),
    );
    return b;
  }
  function taskView(t: Task) {
    const status = t.status;
    const activity = el(
      "div",
      { class: "session-activity" },
      ...(renderTranscript(
        doc as unknown as ShellDocument,
        projectTranscript({ events }),
        events.length,
      ) as unknown as Node[]),
    );
    return el(
      "div",
      { class: "session-workspace" },
      el(
        "section",
        { class: "conversation has-messages" },
        el(
          "div",
          { class: "task-title" },
          el(
            "span",
            { class: `status-pill ${status}` },
            el("span", { class: `status-dot ${status}` }),
            status,
          ),
          el("h1", {}, localSession()?.title ?? t.request.slice(0, 100)),
        ),
        el(
          "div",
          { class: "messages" },
          el(
            "article",
            { class: "message user" },
            el(
              "div",
              { class: "message-avatar" },
              data.profile.name.slice(0, 1),
            ),
            el(
              "div",
              { class: "message-copy" },
              el("strong", {}, data.profile.name),
              el("div", { class: "message-text" }, t.request),
            ),
          ),
          el(
            "article",
            { class: "message assistant" },
            el("div", { class: "message-avatar" }, badge(activeBot())),
            el(
              "div",
              { class: "message-copy" },
              el("strong", {}, activeBot().name),
              el(
                "p",
                {},
                status === "pending"
                  ? "This session is saved and ready to start. Review the permissions below, then start when you’re ready."
                  : status === "running"
                    ? "Working in your local workspace. Session status updates automatically."
                    : status === "completed"
                      ? "The agent has finished. Review the changes and host verification before using the result."
                      : status === "paused"
                        ? "This session is paused and needs your attention."
                        : status === "failed"
                          ? "The session stopped with an error. Check your model connection and the session details."
                          : "This session was cancelled.",
              ),
              el(
                "div",
                { class: "task-actions" },
                button(
                  "Review changes",
                  () => {
                    inspectorOpen = true;
                    detailTab = "changes";
                    render();
                    void loadDetails();
                  },
                  "button",
                  "split",
                ),
                status === "pending"
                  ? button(
                      busy ? "Starting…" : "Start session",
                      () => void taskAction("start"),
                      "button primary",
                      "send",
                      busy || paidLaunchBlocked(),
                    )
                  : null,
                ["pending", "running", "paused"].includes(status)
                  ? button(
                      "Cancel session",
                      () => void taskAction("cancel"),
                      "button danger",
                    )
                  : null,
                status === "paused"
                  ? button(
                      "Resume session",
                      () => void taskAction("resume"),
                      "button primary",
                    )
                  : null,
              ),
              status === "pending"
                ? el("div", {}, permissions(), modelControls())
                : null,
            ),
          ),
        ),
        activity,
        status === "running" ? steeringComposer() : null,
        el(
          "div",
          { class: "session-bottom-note" },
          "Session activity is provided by the local workbench. Completion is not verification.",
        ),
      ),
      inspectorOpen && !data.mods.includes("focus") ? detailPanel() : null,
    );
  }
  function steeringComposer() {
    const input = el("textarea", {
      class: "steer-input",
      rows: "2",
      maxlength: "8000",
      placeholder: "Give your agent a little direction…",
      "aria-label": "Steering instruction",
      "data-focus": "steer",
    });
    input.value = steerDraft;
    input.disabled = busy;
    input.addEventListener("input", () => {
      steerDraft = input.value;
    });
    const send = button("Send direction", () => void steer(), "button");
    send.disabled = busy;
    return el("div", { class: "steering-composer" }, input, send);
  }
  async function steer() {
    const t = task();
    if (!t || !host.marsWorkbench || busy || !steerDraft.trim()) return;
    busy = true;
    render();
    try {
      const r = await host.marsWorkbench["tasks.steer"]({
        task_id: t.task_id,
        instruction: steerDraft.trim(),
      });
      if (!r.ok) throw new Error(r.error.message);
      steerDraft = "";
      notice = "Direction sent to your agent.";
    } catch (error) {
      notice =
        error instanceof Error ? error.message : "Could not send direction.";
    } finally {
      busy = false;
      render();
      void loadDetails();
    }
  }
  async function savePatch() {
    const t = task();
    const view = verification;
    if (
      !t ||
      busy ||
      view?.state !== "verified" ||
      !view.candidate ||
      !view.patch_sha256 ||
      !host.marsPatchHandoff
    )
      return;
    busy = true;
    render();
    try {
      const result = await host.marsPatchHandoff.save({
        task_id: t.task_id,
        expected_revision: view.candidate.revision,
        expected_patch_sha256: view.patch_sha256,
      });
      notice =
        result.status === "saved"
          ? `Verified patch saved to ${result.folder}.`
          : result.status === "blocked"
            ? result.reason
            : "No files saved.";
    } catch {
      notice =
        "Could not save the verified patch. Refresh the session details and try again.";
    } finally {
      busy = false;
      render();
    }
  }
  function detailPanel() {
    const t = task();
    return el(
      "aside",
      { class: "detail-panel", "aria-label": "Session details" },
      el(
        "header",
        { class: "detail-header" },
        el("strong", {}, "Session details"),
        iconButton("Close details", "close", () => {
          inspectorOpen = false;
          render();
        }),
      ),
      el(
        "div",
        {
          class: "tabs",
          role: "tablist",
          "aria-label": "Session detail sections",
        },
        ...(["overview", "changes", "checks"] as const).map((tab) => {
          const b = button(
            tab.charAt(0).toUpperCase() + tab.slice(1),
            () => {
              detailTab = tab;
              render();
              void loadDetails();
            },
            `tab ${detailTab === tab ? "active" : ""}`,
          );
          b.setAttribute("role", "tab");
          b.setAttribute("aria-selected", String(detailTab === tab));
          return b;
        }),
      ),
      el(
        "div",
        { class: "detail-body" },
        detailError ? el("p", { class: "error" }, detailError) : null,
        !t
          ? el(
              "div",
              { class: "empty-detail" },
              icon("split"),
              el("h3", {}, "A place for the details"),
              el(
                "p",
                {},
                "Changes and verification from your agent session will appear here.",
              ),
            )
          : detailTab === "overview"
            ? el(
                "div",
                { class: "stack" },
                el("h3", {}, "Workspace"),
                el("p", {}, description?.workspaceLabel ?? "Local workspace"),
                el("h3", {}, "Session status"),
                el("p", {}, t.status),
                el("h3", {}, "Acceptance criteria"),
                el(
                  "ul",
                  {},
                  ...t.acceptance_criteria.map((s) => el("li", {}, s)),
                ),
                el("h3", {}, "Budget"),
                el(
                  "p",
                  {},
                  `Up to $${t.budget.max_usd} · ${Math.round(t.budget.max_duration_ms / 60000)} minutes`,
                ),
              )
            : detailTab === "changes"
              ? el(
                  "div",
                  { class: "stack" },
                  diff?.files.length
                    ? el(
                        "div",
                        {},
                        ...diff.files.map((f) =>
                          el(
                            "details",
                            { class: "diff-file" },
                            el("summary", {}, `${f.status} · ${f.path}`),
                            el("pre", {}, f.patch),
                          ),
                        ),
                      )
                    : el(
                        "p",
                        { class: "muted" },
                        "No file changes are available for this session yet.",
                      ),
                )
              : el(
                  "div",
                  { class: "stack" },
                  el(
                    "span",
                    {
                      class: `verification-state ${verification?.state === "verified" ? "verified" : ""}`,
                    },
                    verification?.state ?? "Not checked",
                  ),
                  el(
                    "p",
                    {},
                    "Only host verification can mark a candidate as verified.",
                  ),
                  ...(verification?.reasons ?? []).map((r) =>
                    el("p", { class: "muted" }, r),
                  ),
                  ...(verification?.check_logs ?? []).flatMap((log) =>
                    log.checks.map((check) => el("pre", {}, check.output_tail)),
                  ),
                  verification?.state === "verified" &&
                    verification.candidate &&
                    verification.patch_sha256 &&
                    host.marsPatchHandoff
                    ? button(
                        "Save verified patch",
                        () => void savePatch(),
                        "button primary",
                      )
                    : null,
                ),
      ),
      t
        ? button(
            "Refresh details",
            () => void loadDetails(),
            "button detail-refresh",
          )
        : null,
    );
  }
  function botsPage() {
    const grid = el(
      "div",
      { class: "bot-grid" },
      ...data.bots.map((b) => {
        const top = el(
          "div",
          { class: "bot-card-top" },
          badge(b, true),
          b.id === "mars"
            ? el("span", { class: "subtle-badge" }, "Built-in")
            : iconButton(`Edit ${b.name}`, "settings", () => botEditor(b)),
        );
        const footer = el(
          "div",
          { class: "bot-card-footer" },
          button("New session", () => newSession(b.id), "button", "plus"),
          b.id !== "mars"
            ? button("Delete", () => confirmDeleteBot(b), "text-button danger")
            : null,
        );
        return el(
          "article",
          { class: "bot-card" },
          top,
          el("h2", {}, b.name),
          el("p", {}, b.description || "Your custom engineering assistant."),
          footer,
        );
      }),
    );
    return el(
      "div",
      { class: "page-content" },
      pageHeader(
        "Bots",
        "Your team, built around the way you work.",
        button("Create bot", () => botEditor(), "button primary", "plus"),
      ),
      grid,
      el(
        "div",
        { class: "info-note" },
        "Bots share your local workbench and model connection. Their instructions are included when you send a request.",
      ),
    );
  }
  function confirmDeleteBot(b: Bot) {
    const related = data.sessions.filter((s) => s.botId === b.id);
    related.forEach((s) => {
      s.botId = "mars";
    });
    data.bots = data.bots.filter((v) => v.id !== b.id);
    if (botId === b.id) botId = "mars";
    save();
    notice = `${b.name} deleted. Existing sessions are kept under MARS.`;
    render();
  }
  function sessionsPage() {
    const list = currentSessions();
    const input = el("input", {
      type: "search",
      class: "search-input page-search",
      placeholder: "Search all sessions…",
      "aria-label": "Search all sessions",
      "data-focus": "page-search",
    });
    input.value = search;
    input.addEventListener("input", () => {
      search = input.value;
      render();
    });
    return el(
      "div",
      { class: "page-content" },
      pageHeader(
        "Sessions",
        "Every idea, investigation, and piece of work in one place.",
        button("New session", () => newSession(), "button primary", "plus"),
      ),
      renderProjectProgress(shellDoc, {
        tasks,
        available: workbenchAvailable,
      }) as unknown as HTMLElement,
      input,
      list.length
        ? el(
            "div",
            { class: "session-table" },
            el(
              "div",
              { class: "table-heading" },
              el("span", {}, "Session"),
              el("span", {}, "Bot"),
              el("span", {}, "Status"),
            ),
            ...list.map((s) => {
              const b = button(
                "",
                () => openSession(s.id),
                "session-table-row",
              );
              b.append(
                el(
                  "span",
                  { class: "session-table-title" },
                  icon("sessions"),
                  s.title,
                ),
                el(
                  "span",
                  { class: "muted" },
                  data.bots.find((v) => v.id === s.bot)?.name ?? "MARS",
                ),
                el(
                  "span",
                  { class: "table-status" },
                  el("span", { class: `status-dot ${s.status}` }),
                  s.status,
                ),
              );
              const local = data.sessions.find((local) => local.id === s.id);
              return local
                ? el(
                    "div",
                    { class: "local-session-row" },
                    b,
                    iconButton("Remove local copy", "close", () => {
                      const close = modal(
                        "Remove local session copy?",
                        el(
                          "p",
                          {},
                          local.taskId || chat()?.id === s.id
                            ? "This removes only the local draft and bot association. Workbench tasks and chat history are kept."
                            : "This deletes the saved draft from this device.",
                        ),
                        button(
                          "Remove local copy",
                          () => {
                            data.sessions = data.sessions.filter(
                              (row) => row.id !== s.id,
                            );
                            if (sessionId === s.id) {
                              sessionId = undefined;
                              draft = "";
                            }
                            save();
                            close();
                            render();
                          },
                          "button danger",
                        ),
                      );
                    }),
                  )
                : b;
            }),
          )
        : empty(
            "sessions",
            search ? "No matching sessions" : "A fresh start",
            search
              ? "Try a different search."
              : "Start a session with any bot. Your work will be waiting right here.",
            button("Start a session", () => newSession(), "button"),
          ),
    );
  }
  function empty(
    glyph: string,
    title: string,
    body: string,
    action?: HTMLElement,
  ) {
    return el(
      "section",
      { class: "empty-state" },
      el("div", { class: "empty-icon" }, icon(glyph)),
      el("h2", {}, title),
      el("p", {}, body),
      action,
    );
  }
  function needsPage() {
    const needs = tasks.filter(
      (t) => t.status === "paused" || t.status === "failed",
    );
    return el(
      "div",
      { class: "page-content" },
      pageHeader(
        "Needs you",
        "The things that need a human, all in one place.",
      ),
      !configured
        ? el(
            "article",
            { class: "inbox-card" },
            el("span", { class: "inbox-icon" }, icon("plus")),
            el(
              "div",
              { class: "inbox-copy" },
              el("h3", {}, "Connect your model"),
              el(
                "p",
                {},
                "Bring your own OpenRouter key to start agent sessions and chat.",
              ),
            ),
            button("Set up", () => navigate("settings"), "button"),
          )
        : null,
      ...needs.map((t) =>
        el(
          "article",
          { class: "inbox-card" },
          icon("needs"),
          el(
            "div",
            { class: "inbox-copy" },
            el("h3", {}, t.request.slice(0, 100)),
            el(
              "p",
              {},
              t.status === "failed"
                ? "Session failed · Review your model and session details"
                : "Session paused · Your attention is needed",
            ),
          ),
          button(
            "Open session",
            () => {
              inspectorOpen = true;
              openSession(
                data.sessions.find((s) => s.taskId === t.task_id)?.id ??
                  t.task_id,
              );
            },
            "button",
          ),
        ),
      ),
      configured && needs.length === 0
        ? empty(
            "needs",
            "You’re all caught up",
            "When a session needs your attention, you’ll find it here.",
          )
        : null,
    );
  }
  async function extensionAction(item: ExtensionItem) {
    if (busy || !host.marsExtensions) return;
    busy = true;
    notice = "";
    render();
    try {
      const r = item.installed
        ? await host.marsExtensions.remove?.(item.id)
        : await host.marsExtensions.install(item.id);
      notice =
        r === "installed"
          ? `${item.name} installed.`
          : r === "removed"
            ? `${item.name} removed.`
            : r === "cancelled"
              ? "No changes made."
              : "This add-on is not available.";
      extensions = await host.marsExtensions.list();
    } catch {
      notice = "The add-on could not be changed. Try again.";
    } finally {
      busy = false;
      render();
    }
  }
  function modsPage() {
    const presets = [
      {
        id: "compact",
        name: "Compact layout",
        description: "A little less space. A little more room to work.",
        symbol: "▤",
        category: "Layout",
      },
      {
        id: "focus",
        name: "Focus mode",
        description:
          "Keep conversations front and center. Hide the details panel.",
        symbol: "◎",
        category: "Workspace",
      },
      {
        id: "midnight",
        name: "Midnight",
        description: "A quiet, dark workspace for your late-night ideas.",
        symbol: "◐",
        category: "Appearance",
      },
    ];
    return el(
      "div",
      { class: "page-content" },
      pageHeader("Mods", "Make MARS work your way."),
      el(
        "div",
        { class: "section-intro" },
        el("h2", {}, "Workspace mods"),
        el(
          "p",
          { class: "muted" },
          "Small changes to the way your app looks and feels. No code execution or extra permissions.",
        ),
      ),
      el(
        "div",
        { class: "mod-grid" },
        ...presets.map((m) =>
          el(
            "article",
            { class: "mod-card" },
            el(
              "div",
              { class: `mod-art mod-${m.id}` },
              el("span", {}, m.symbol),
              el("div", { class: "mini-lines" }, el("i"), el("i"), el("i")),
            ),
            el(
              "div",
              { class: "mod-copy" },
              el("small", { class: "muted" }, m.category),
              el("h3", {}, m.name),
              el("p", {}, m.description),
              button(
                data.mods.includes(m.id) ? "Uninstall" : "Install mod",
                () => {
                  data.mods = data.mods.includes(m.id)
                    ? data.mods.filter((id) => id !== m.id)
                    : [...data.mods, m.id];
                  save();
                  notice = `${m.name} ${data.mods.includes(m.id) ? "installed" : "uninstalled"}.`;
                  render();
                },
                `button ${data.mods.includes(m.id) ? "installed" : ""}`,
              ),
            ),
          ),
        ),
      ),
      el(
        "div",
        { class: "section-intro" },
        el("h2", {}, "Tools & skills"),
        el(
          "p",
          { class: "muted" },
          "Extend your agents with verified tools and reusable workflows. Desktop installation requires a permissions review.",
        ),
      ),
      extensions.length
        ? el(
            "div",
            { class: "addon-list" },
            ...extensions.map((item) => {
              const b = button(
                busy
                  ? "Please wait…"
                  : item.installed
                    ? item.removable
                      ? "Remove"
                      : "Installed"
                    : "Add to MARS",
                () => void extensionAction(item),
                "button",
              );
              b.disabled = busy || (item.installed && !item.removable);
              return el(
                "article",
                { class: "addon-row" },
                el(
                  "span",
                  { class: "addon-icon" },
                  icon(item.kind === "skill" ? "sessions" : "mods"),
                ),
                el(
                  "div",
                  { class: "addon-copy" },
                  el(
                    "h3",
                    {},
                    item.name,
                    el("small", { class: "subtle-badge" }, item.kind),
                  ),
                  el("p", {}, item.description),
                  el("small", { class: "muted" }, item.permissions.join(" · ")),
                ),
                b,
              );
            }),
          )
        : el(
            "div",
            { class: "info-note" },
            native
              ? "The add-on library is unavailable. Try refreshing."
              : "Open the installed desktop app to browse and install tools and skills.",
          ),
    );
  }
  function settingsPage() {
    return el(
      "div",
      { class: "page-content narrow" },
      pageHeader("Settings", "Your workspace, your connections."),
      el(
        "div",
        { class: "settings-tabs" },
        el("span", { class: "active" }, "General"),
        button("Appearance", () => navigate("customize"), "text-button"),
        button("Profile", () => navigate("profile"), "text-button"),
      ),
      el(
        "section",
        { class: "settings-section" },
        el("h2", {}, "Model connection"),
        el(
          "p",
          { class: "muted" },
          "One OpenRouter key for chat and agent sessions. Your key stays in the native desktop app, never in browser storage.",
        ),
        el(
          "div",
          { class: "setting-row" },
          el(
            "div",
            {},
            el("strong", {}, "OpenRouter"),
            el(
              "p",
              {},
              configured
                ? "Connected to your model provider"
                : "No model connected",
            ),
          ),
          button(
            configured ? "Manage connection" : "Connect model",
            () => void configure(),
            "button",
          ),
        ),
      ),
      el(
        "section",
        { class: "settings-section" },
        el("h2", {}, "Workspace"),
        el(
          "div",
          { class: "setting-row" },
          el(
            "div",
            {},
            el("strong", {}, "Local execution"),
            el(
              "p",
              {},
              native
                ? (description?.workspaceLabel ?? "Connecting…")
                : "Browser preview · execution is only available in the desktop app",
            ),
          ),
          el(
            "span",
            { class: "subtle-badge" },
            description ? "Connected" : "Local",
          ),
        ),
        el(
          "div",
          { class: "setting-row" },
          el(
            "div",
            {},
            el("strong", {}, "Session permissions"),
            el(
              "p",
              {},
              "File edits and command execution are off by default. Review them before starting each session.",
            ),
          ),
        ),
      ),
      el(
        "section",
        { class: "settings-section" },
        el("h2", {}, "About MARS"),
        el(
          "p",
          { class: "muted" },
          "MARS Desktop · A local workspace for your AI engineering team.",
        ),
        button("Help & getting started", () => navigate("help"), "button"),
      ),
    );
  }
  function customizePage() {
    return el(
      "div",
      { class: "page-content narrow" },
      pageHeader("Customizations", "A workspace that feels like yours."),
      el(
        "section",
        { class: "settings-section" },
        el("h2", {}, "Appearance"),
        el("p", { class: "muted" }, "Choose how MARS looks on this device."),
        el(
          "div",
          { class: "theme-options" },
          ...(["light", "dark", "system"] as const).map((theme) => {
            const b = button(
              "",
              () => {
                data.appearance = theme;
                data.mods = data.mods.filter((m) => m !== "midnight");
                save();
                render();
              },
              `theme-card ${data.appearance === theme ? "chosen" : ""}`,
            );
            b.append(
              el(
                "div",
                { class: `theme-preview theme-${theme}` },
                el("span"),
                el("div", {}, el("i"), el("i"), el("i")),
              ),
              el("strong", {}, theme.charAt(0).toUpperCase() + theme.slice(1)),
              ...(data.appearance === theme
                ? [el("span", { class: "theme-check" }, "✓")]
                : []),
            );
            b.setAttribute("aria-pressed", String(data.appearance === theme));
            return b;
          }),
        ),
      ),
      el(
        "section",
        { class: "settings-section" },
        el("h2", {}, "Go a little further"),
        el(
          "p",
          { class: "muted" },
          "Install mods to change density, focus your workspace, and add new capabilities.",
        ),
        button("Explore mods", () => navigate("mods"), "button", "mods"),
      ),
    );
  }
  function profilePage() {
    const name = field("Display name", data.profile.name, 60);
    name.input.required = true;
    const role = field("Workspace name", data.profile.role, 100);
    const form = el(
      "form",
      { class: "stack profile-form" },
      name.node,
      role.node,
    );
    formSubmit(form, "Save changes", () => {
      if (!name.input.value.trim()) return;
      data.profile = {
        name: name.input.value.trim(),
        role: role.input.value.trim(),
      };
      save();
      notice = "Profile saved on this device.";
      render();
    });
    return el(
      "div",
      { class: "page-content narrow" },
      pageHeader("Profile", "The person behind the work."),
      el(
        "section",
        { class: "settings-section" },
        el(
          "div",
          { class: "profile-banner" },
          el(
            "span",
            { class: "profile-avatar large" },
            data.profile.name.slice(0, 1).toUpperCase(),
          ),
          el(
            "div",
            {},
            el("h2", {}, data.profile.name),
            el("p", { class: "muted" }, data.profile.role),
          ),
        ),
        form,
      ),
      el(
        "p",
        { class: "muted" },
        "This is a local profile, not an online account. Your bots, drafts, and preferences are saved on this device.",
      ),
    );
  }
  function helpPage() {
    const items = [
      [
        "What is a bot?",
        "A bot is a reusable name, role, and set of instructions. Create bots for code review, frontend work, or any other workflow. Instructions are included with each request you send.",
      ],
      [
        "How do I start a session?",
        "Choose a bot, write your request, and connect your model. Agent sessions run in your local workbench. Review file and command permissions before starting. Chat sends conversation messages to your connected model without file or tool access.",
      ],
      [
        "What does Needs you show?",
        "Model setup and paused or failed agent sessions that need your attention. Session status comes from your local workbench, not a simulated activity feed.",
      ],
      [
        "What are mods?",
        "Workspace mods change this app’s appearance or layout. Tools and skills extend agents and use the desktop’s verified installer and native permissions review. Arbitrary third-party code cannot be installed from this screen.",
      ],
      [
        "Does completed mean verified?",
        "No. A completed agent session is not proof of correctness. Session details show changes and the host verification state. Only the workbench’s checks can report verified results.",
      ],
      [
        "Where is my data stored?",
        "Bots, profile, drafts, and appearance are stored locally on this device. Task data and chat history are managed by the desktop workbench. API keys are handled by native model settings, not this UI.",
      ],
      [
        "Keyboard shortcuts",
        "Ctrl or ⌘ + K opens Sessions search. Ctrl or ⌘ + N starts a new session. Ctrl or ⌘ + Enter sends your request. Escape closes dialogs and the profile menu.",
      ],
    ];
    return el(
      "div",
      { class: "page-content narrow" },
      pageHeader("Help", "A little guidance, whenever you need it."),
      el(
        "div",
        { class: "help-intro" },
        badge(activeBot(), true),
        el(
          "div",
          {},
          el("h2", {}, "Meet your new workspace"),
          el(
            "p",
            { class: "muted" },
            "Bots, sessions, and a clear place for the things that need you.",
          ),
        ),
      ),
      el(
        "div",
        { class: "faq-list" },
        ...items.map(([q, a]) =>
          el("details", { class: "faq" }, el("summary", {}, q), el("p", {}, a)),
        ),
      ),
      button("Start a session", () => newSession(), "button primary", "plus"),
    );
  }
  function render() {
    if (disposed) return;
    const focus =
      doc.activeElement?.getAttribute("data-focus") ??
      doc.activeElement?.getAttribute("data-focus-key");
    const scrollSelector =
      ".rail,.sidebar-scroll,.page-content,.conversation,.detail-body,.team-messages,.knowledge-main,.recorded-sample";
    const active = doc.activeElement;
    const selection =
      active instanceof HTMLTextAreaElement ||
      active instanceof HTMLInputElement
        ? { start: active.selectionStart, end: active.selectionEnd }
        : undefined;
    const scroll = Array.from(
      root?.querySelectorAll<HTMLElement>(scrollSelector) ?? [],
    ).map((node) => ({ className: node.className, top: node.scrollTop }));
    const dark =
      data.appearance === "dark" ||
      data.mods.includes("midnight") ||
      (data.appearance === "system" &&
        host.matchMedia?.("(prefers-color-scheme: dark)").matches);
    doc.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    root?.setAttribute(
      "class",
      `${data.mods.includes("compact") ? "compact" : ""} ${sidebarOpen ? "" : "sidebar-hidden"}`,
    );
    const content =
      page === "home"
        ? sessionView()
        : page === "bots"
          ? botsPage()
          : page === "sessions"
            ? sessionsPage()
            : page === "needs"
              ? needsPage()
              : page === "editor"
                ? (ide?.element as unknown as HTMLElement | undefined)
                : page === "knowledge"
                  ? (renderKnowledge(shellDoc, {
                      tasks: workbenchAvailable ? tasks : [],
                      knowledge,
                      ...(contextTask ? { selectedTask: contextTask } : {}),
                      ...(contextError ? { eventsError: contextError } : {}),
                      onInspectContext: (id) => void inspectContext(id),
                      onRefresh: () => {
                        const selected = contextTask ?? task() ?? tasks[0];
                        if (selected) void inspectContext(selected.task_id);
                      },
                    }) as unknown as HTMLElement)
                  : page === "team"
                    ? (renderTeamChatPane(
                        shellDoc,
                        team.view(teamAgentsFromContext(contextTask)),
                      ) as unknown as HTMLElement)
                    : page === "sample"
                      ? (renderSample(
                          shellDoc,
                          () => newSession(),
                          () => navigate("home"),
                        ) as unknown as HTMLElement)
                      : page === "mods"
                        ? modsPage()
                        : page === "settings"
                          ? settingsPage()
                          : page === "customize"
                            ? customizePage()
                            : page === "profile"
                              ? profilePage()
                              : helpPage();
    root?.replaceChildren(
      rail(),
      sidebar(),
      el(
        "main",
        { class: "main-pane", id: "main-content" },
        toolbar(),
        notice
          ? el(
              "div",
              { class: "notice", role: "status" },
              el("span", {}, notice),
              iconButton("Dismiss notification", "close", () => {
                notice = "";
                render();
              }),
            )
          : null,
        !storageAvailable
          ? el(
              "div",
              { class: "notice warning", role: "status" },
              "Local storage is unavailable. Changes may not survive closing the app.",
            )
          : null,
        content,
      ),
      profileOpen
        ? el(
            "div",
            { class: "profile-menu" },
            el(
              "div",
              { class: "profile-menu-heading" },
              el("strong", {}, data.profile.name),
              el("small", { class: "muted" }, data.profile.role),
            ),
            button("Profile", () => navigate("profile"), "menu-item"),
            button("Customizations", () => navigate("customize"), "menu-item"),
            button("Settings", () => navigate("settings"), "menu-item"),
            button("Help", () => navigate("help"), "menu-item"),
            el("div", { class: "menu-footer" }, "MARS · Local workspace"),
          )
        : el("span", { hidden: "" }),
    );
    intro?.inspect(
      page === "home" && !task() && !chat() && activeBot().id === "mars"
        ? initialLoad
          ? "loading"
          : "welcome"
        : "other",
    );
    for (const item of scroll) {
      const node = Array.from(
        root?.querySelectorAll<HTMLElement>(scrollSelector) ?? [],
      ).find((n) => n.className === item.className);
      if (node) node.scrollTop = item.top;
    }
    if (focus) {
      const next = Array.from(
        root?.querySelectorAll<HTMLElement>("[data-focus], [data-focus-key]") ??
          [],
      ).find(
        (n) =>
          (n.getAttribute("data-focus") ?? n.getAttribute("data-focus-key")) ===
          focus,
      );
      next?.focus({ preventScroll: true });
      if (
        selection &&
        (next instanceof HTMLTextAreaElement ||
          next instanceof HTMLInputElement) &&
        next.type !== "search"
      )
        try {
          next.setSelectionRange(selection.start, selection.end);
        } catch {}
    }
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      if (page === "editor") return;
      event.preventDefault();
      navigate("sessions");
      doc.querySelector<HTMLInputElement>(".page-search")?.focus();
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "n") {
      event.preventDefault();
      newSession();
      doc.querySelector<HTMLTextAreaElement>(".composer-input")?.focus();
    }
    if (event.key === "Escape" && profileOpen) {
      profileOpen = false;
      render();
    }
  };
  doc.addEventListener("keydown", onKey);
  host.marsAssistant?.onWorkbenchChanged?.(() => {
    stash();
    workspaceGeneration++;
    clearPendingChat();
    events = [];
    payloadCache.clear();
    detailsNeedRefresh = true;
    paidModelConsent = false;
    verification = undefined;
    diff = undefined;
    detailGeneration++;
    description = undefined;
    workbenchAvailable = false;
    tasks = [];
    clearContext();
    chats = [];
    chatCards.clear();
    chatConsent = false;
    configured = false;
    chatWorkspace = undefined;
    render();
    void refresh();
    if (page === "editor") void ide?.load();
  });
  const stopExtensions = host.marsExtensions?.onChanged?.(
    () => void loadExtensions(),
  );
  async function loadExtensions() {
    try {
      extensions = (await host.marsExtensions?.list()) ?? [];
      if (!disposed) render();
    } catch {}
  }
  const timer = setInterval(() => {
    if (!busy && !doc.querySelector(".modal-overlay")) {
      void refresh();
      if (task()?.status === "running") void loadDetails();
    }
  }, 5000);
  const dispose = () => {
    disposed = true;
    clearInterval(timer);
    stopExtensions?.();
    stopChatDeltas?.();
    clearPendingChat();
    ide?.dispose();
    intro?.dispose();
    team.close();
    doc.removeEventListener("keydown", onKey);
    stash();
  };
  host.addEventListener("pagehide", dispose, { once: true });
  render();
  void loadExtensions();
  const ready = refresh();
  return { dispose, ready };
}
