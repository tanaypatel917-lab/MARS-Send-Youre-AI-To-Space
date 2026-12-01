import { diffChars } from "diff/lib/diff/character.js";
import type { IdeApi, IdeRequest, IdeResult } from "../shared/ide";
import { h, type ShellDocument, type ShellElement } from "./dom";
import { IdeHistory } from "./ide-history";
import {
  type IdeActions,
  type IdeTab,
  type IdeViewState,
  renderIde,
  updateIdeEditor,
  updateIdeNotice,
} from "./ide-view";

const normalizeLineEndings = (text: string) => text.replace(/\r\n?/g, "\n");

function restoreLineEndings(text: string, tab: IdeTab): string | undefined {
  const endings = tab.savedWithLineEndings.match(/\r\n?|\n/g) ?? [];
  const first = endings[0] ?? "\n";
  if (endings.every((ending) => ending === first))
    return text.replace(/\n/g, first);

  // Map surviving newlines to the original bytes; only new lines take a
  // nearby style. Don't silently rewrite mixed endings if the diff is capped.
  const changes = diffChars(tab.saved, text, {
    maxEditLength: 4096,
    timeout: 100,
  });
  if (!changes) return undefined;
  let index = 0;
  let bareCr = false;
  const parts: string[] = [];
  for (const change of changes) {
    if (change.removed) {
      index += change.value.match(/\n/g)?.length ?? 0;
      continue;
    }
    for (const [line, content] of change.value.split("\n").entries()) {
      if (line > 0) {
        const ending = change.added
          ? (endings[index - 1] ?? endings[index] ?? first)
          : (endings[index++] ?? first);
        // Avoid fusing a bare CR and the next logical newline into one CRLF.
        parts.push(bareCr && ending === "\n" ? "\r\n" : ending);
        bareCr = ending === "\r";
      }
      if (content) {
        parts.push(content);
        bareCr = false;
      }
    }
  }
  return parts.join("");
}

function initial(): IdeViewState {
  return {
    loading: false,
    mode: "explorer",
    sidebar: true,
    entries: new Map(),
    expanded: new Set([""]),
    tabs: [],
    writable: false,
    saving: false,
    query: "",
    matches: [],
    searching: false,
    capped: false,
    quick: false,
    quickQuery: "",
    quickMatches: [],
    findOpen: false,
    findQuery: "",
    changes: [],
    changesLoaded: false,
    terminal: false,
    command: "",
    running: false,
    runs: [],
  };
}

type KeyEvent = {
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  preventDefault?(): void;
};
type DraftStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};
type UnloadEvent = { preventDefault(): void; returnValue?: string };
type DraftWindow = {
  localStorage?: DraftStorage;
  addEventListener?(
    type: "beforeunload",
    listener: (event: UnloadEvent) => void,
  ): void;
  removeEventListener?(
    type: "beforeunload",
    listener: (event: UnloadEvent) => void,
  ): void;
};

/** Owns a stable subtree, so background task refreshes don't destroy editor undo. */
export function createIdeController(
  doc: ShellDocument,
  api?: IdeApi,
  storage?: DraftStorage,
) {
  const lifecycle = globalThis as unknown as DraftWindow;
  if (!storage) {
    try {
      storage = lifecycle.localStorage;
    } catch {}
  }
  const element = h(doc, "main", {
    class: "main ide-main",
    "aria-label": "Built-in code editor",
  });
  let state = initial();
  const workspaces = new Map<string, IdeViewState>();
  const editors = new Map<string, ShellElement>();
  const histories = new WeakMap<IdeTab, IdeHistory>();
  const history = (tab: IdeTab) => {
    let value = histories.get(tab);
    if (!value || value.text !== tab.text) {
      value = new IdeHistory(tab.text);
      histories.set(tab, value);
    }
    return value;
  };
  let disposed = false;
  let generation = 0;
  let loadVersion = 0;
  let openVersion = 0;
  let searchVersion = 0;
  let quickVersion = 0;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let quickTimer: ReturnType<typeof setTimeout> | undefined;
  let activeEditor: ShellElement | undefined;
  let restoredEditor: string | undefined;

  const current = () => state.tabs.find((tab) => tab.path === state.active);
  function persist(workspaceState = state) {
    const workspace = workspaceState.workspace?.id;
    if (!workspace) return true;
    const drafts = workspaceState.tabs.filter((tab) => tab.text !== tab.saved);
    if (!storage) {
      if (drafts.length)
        state.error =
          "Draft recovery storage is unavailable. Save or copy your edits before closing this window.";
      return drafts.length === 0;
    }
    try {
      const key = `mars-ide-drafts:${workspace}`;
      if (drafts.length)
        storage.setItem(
          key,
          JSON.stringify(
            drafts.map(
              ({ saved: _saved, recovered: _recovered, ...draft }) => draft,
            ),
          ),
        );
      else storage.removeItem(key);
      return true;
    } catch {
      state.error =
        "Draft recovery storage is full or unavailable. Save or copy your edits before closing this window.";
      return false;
    }
  }
  function restore(workspace: string) {
    if (state.tabs.length || !storage) return;
    try {
      const value: unknown = JSON.parse(
        storage.getItem(`mars-ide-drafts:${workspace}`) ?? "[]",
      );
      if (!Array.isArray(value)) return;
      for (const tab of value) {
        if (
          !tab ||
          typeof tab.path !== "string" ||
          typeof tab.text !== "string" ||
          typeof tab.savedWithLineEndings !== "string" ||
          !/^[a-f0-9]{64}$/.test(tab.hash)
        )
          continue;
        state.tabs.push({
          ...tab,
          saved: normalizeLineEndings(tab.savedWithLineEndings),
          recovered: true,
          line: 1,
          column: 1,
          selectionStart: 0,
          selectionEnd: 0,
        });
      }
      if (state.tabs.length) state.active = state.tabs[0]?.path ?? "";
    } catch {
      state.error = "Unsaved draft recovery was unavailable.";
    }
  }
  const beforeUnload = (event: UnloadEvent) => {
    const activeSaved = persist();
    let inactiveSaved = true;
    for (const workspace of workspaces.values()) {
      if (!persist(workspace)) inactiveSaved = false;
    }
    if (!activeSaved || !inactiveSaved) {
      event.preventDefault();
      event.returnValue = "";
      render();
    }
  };
  lifecycle.addEventListener?.("beforeunload", beforeUnload);
  const focus = (key: string) =>
    Array.from(element.querySelectorAll("[data-focus-key]"))
      .find((item) => item.getAttribute("data-focus-key") === `ide-${key}`)
      ?.focus({ preventScroll: true });

  const call = async (request: IdeRequest): Promise<IdeResult> => {
    if (!api)
      return {
        ok: false,
        error:
          "Open the MARS desktop app and a local project to use the code editor.",
      };
    try {
      return await api.call(request);
    } catch {
      return {
        ok: false,
        error: "The code editor is unavailable. Refresh and try again.",
      };
    }
  };

  function render() {
    if (disposed) return;
    persist();
    const active = doc.activeElement;
    const key = active?.getAttribute("data-focus-key");
    const start = active?.selectionStart;
    const end = active?.selectionEnd;
    const scrolls = new Map(
      Array.from(element.querySelectorAll("[data-scroll-key]")).map((item) => [
        item.getAttribute("data-scroll-key"),
        { top: item.scrollTop, left: item.scrollLeft },
      ]),
    );
    const tab = current();
    const sameFile = restoredEditor === tab?.path;
    const editorScroll = sameFile
      ? {
          top: activeEditor?.scrollTop ?? 0,
          left: activeEditor?.scrollLeft ?? 0,
        }
      : { top: 0, left: 0 };
    element.replaceChildren(renderIde(doc, state, actions));
    activeEditor = Array.from(
      element.querySelectorAll("[data-focus-key]"),
    ).find((item) => item.getAttribute("data-focus-key") === "ide-editor");
    restoredEditor = tab?.path;
    if (activeEditor && tab) {
      activeEditor.setSelectionRange?.(tab.selectionStart, tab.selectionEnd);
      activeEditor.scrollTop = editorScroll.top;
      activeEditor.scrollLeft = editorScroll.left;
    }
    for (const item of Array.from(
      element.querySelectorAll("[data-scroll-key]"),
    )) {
      const offset = scrolls.get(item.getAttribute("data-scroll-key"));
      if (offset) {
        item.scrollTop = offset.top;
        item.scrollLeft = offset.left;
      }
    }
    if (key && key !== "ide-editor") {
      const next = Array.from(
        element.querySelectorAll("[data-focus-key]"),
      ).find((item) => item.getAttribute("data-focus-key") === key);
      next?.focus({ preventScroll: true });
      if (
        typeof start === "number" &&
        typeof end === "number" &&
        next?.tagName !== "BUTTON"
      )
        next?.setSelectionRange?.(start, end);
    } else if (key === "ide-editor")
      activeEditor?.focus({ preventScroll: true });
  }

  const show = (message: string, error = false) => {
    if (error) {
      state.error = message;
      delete state.notice;
    } else {
      state.notice = message;
      delete state.error;
    }
  };

  async function list(path: string) {
    const workspace = state.workspace?.id;
    if (!workspace) return;
    const stamp = generation;
    const result = await call({ action: "list", workspace, path });
    if (disposed || stamp !== generation) return;
    if (result.ok && result.kind === "list") {
      state.entries.set(path, result.entries);
      if (result.capped)
        show(
          "This folder has more than 2,000 entries. Use quick open to find files.",
        );
    } else if (!result.ok) {
      state.entries.delete(path);
      show(result.error, true);
    }
    render();
  }

  async function refreshChanges() {
    const workspace = state.workspace?.id;
    if (!workspace) return;
    const stamp = generation;
    const result = await call({ action: "changes", workspace });
    if (disposed || stamp !== generation) return;
    if (result.ok && result.kind === "changes") {
      state.changes = result.changes;
      state.changesIncomplete = result.capped ?? false;
      state.branch = result.branch;
      state.changesLoaded = true;
      if (result.capped)
        show(
          "Git results are incomplete because a command or output limit was reached. Refresh to retry.",
        );
    } else if (!result.ok) {
      state.changesLoaded = false;
      show(result.error, true);
    }
    render();
  }

  async function load() {
    const version = ++loadVersion;
    state.loading = true;
    delete state.error;
    render();
    const result = await call({ action: "workspace" });
    if (disposed || version !== loadVersion) return;
    if (result.ok && result.kind === "workspace") {
      if (state.workspace?.id !== result.workspace.id) {
        ++generation;
        editors.clear();
        if (state.workspace) {
          state.loading = false;
          state.saving = false;
          state.running = false;
          state.writable = false;
          workspaces.set(state.workspace.id, state);
        }
        state = workspaces.get(result.workspace.id) ?? initial();
        workspaces.delete(result.workspace.id);
        if (
          [...workspaces.values()].some((workspace) =>
            workspace.tabs.some((tab) => tab.text !== tab.saved),
          )
        )
          show(
            "Unsaved edits belong to another project. Reopen that project to continue editing.",
          );
      }
      state.workspace = result.workspace;
      restore(result.workspace.id);
      state.loading = false;
      render();
      for (const path of [...state.expanded]) {
        if (disposed || version !== loadVersion) return;
        await list(path);
      }
      const workspace = result.workspace.id;
      const stamp = generation;
      for (const tab of [...state.tabs]) {
        const hash = tab.hash;
        const file = await call({ action: "read", workspace, path: tab.path });
        if (disposed || stamp !== generation || version !== loadVersion) return;
        if (!state.tabs.includes(tab) || tab.hash !== hash) continue;
        if (!file.ok) {
          show(
            `${tab.path}: ${file.error} The open buffer was retained.`,
            true,
          );
          continue;
        }
        if (file.kind !== "file" || file.file.hash === tab.hash) continue;
        if (tab.text !== tab.saved) {
          show(
            `${tab.path} changed on disk. Your unsaved buffer was retained; copy it before reopening the file.`,
            true,
          );
          continue;
        }
        tab.text = normalizeLineEndings(file.file.text);
        editors.delete(tab.path);
        tab.saved = tab.text;
        tab.hash = file.file.hash;
        tab.savedWithLineEndings = file.file.text;
        tab.selectionStart = Math.min(tab.selectionStart, tab.text.length);
        tab.selectionEnd = Math.min(tab.selectionEnd, tab.text.length);
      }
      render();
      if (state.mode === "changes") await refreshChanges();
    } else if (!result.ok) {
      // A transient failure must not destroy the only copy of unsaved edits.
      ++generation;
      state.loading = false;
      state.writable = false;
      state.saving = false;
      state.running = false;
      show(
        state.tabs.length
          ? `${result.error} Open buffers are retained read-only. Reopen their original project to save.`
          : result.error,
        true,
      );
      render();
    }
  }

  function select(tab: IdeTab, line?: number) {
    state.active = tab.path;
    delete state.diff;
    state.quick = false;
    if (line !== undefined) {
      const offset =
        tab.text
          .split("\n")
          .slice(0, Math.max(0, line - 1))
          .join("\n").length + (line > 1 ? 1 : 0);
      tab.selectionStart = Math.min(offset, tab.text.length);
      tab.selectionEnd = tab.selectionStart;
      tab.line = line;
      tab.column = 1;
    }
    render();
    focus("editor");
    if (line !== undefined && activeEditor) {
      activeEditor.scrollTop = Math.max(0, (line - 5) * 22);
      syncPaintScroll();
    }
  }

  async function openFile(path: string, line?: number) {
    const existing = state.tabs.find((tab) => tab.path === path);
    if (existing) {
      select(existing, line);
      return;
    }
    const workspace = state.workspace?.id;
    if (!workspace) return;
    const stamp = generation;
    const version = ++openVersion;
    const result = await call({ action: "read", workspace, path });
    if (disposed || stamp !== generation || version !== openVersion) return;
    if (result.ok && result.kind === "file") {
      const tab: IdeTab = {
        ...result.file,
        text: normalizeLineEndings(result.file.text),
        saved: normalizeLineEndings(result.file.text),
        savedWithLineEndings: result.file.text,
        line: 1,
        column: 1,
        selectionStart: 0,
        selectionEnd: 0,
      };
      state.tabs.push(tab);
      delete state.error;
      delete state.notice;
      select(tab, line);
    } else if (!result.ok) {
      show(result.error, true);
      render();
    }
  }

  function syncPaintScroll() {
    const pre = element.querySelectorAll("[data-ide-paint]")[0];
    const gutter = element.querySelectorAll("[data-ide-gutter]")[0];
    if (pre && activeEditor) {
      pre.scrollTop = activeEditor.scrollTop;
      pre.scrollLeft = activeEditor.scrollLeft;
    }
    if (gutter && activeEditor) gutter.scrollTop = activeEditor.scrollTop;
  }

  function updateDirty() {
    const tab = current();
    if (!tab) return;
    const title = Array.from(element.querySelectorAll("[data-ide-tab]")).find(
      (item) => item.getAttribute("data-ide-tab") === tab.path,
    );
    if (title)
      title.textContent = `${tab.path.split("/").at(-1)}${tab.text !== tab.saved ? " ●" : ""}`;
    const save = Array.from(element.querySelectorAll("[data-focus-key]")).find(
      (item) => item.getAttribute("data-focus-key") === "ide-save",
    );
    if (save) {
      save.disabled = !state.writable || tab.text === tab.saved || state.saving;
      if (save.disabled) save.setAttribute("disabled", "");
      else save.removeAttribute("disabled");
    }
  }

  async function save() {
    const workspace = state.workspace?.id;
    const tab = current();
    if (
      !workspace ||
      !tab ||
      !state.writable ||
      state.saving ||
      tab.text === tab.saved
    )
      return;
    const text = tab.text;
    const fileText = restoreLineEndings(text, tab);
    if (fileText === undefined) {
      show(
        "This edit is too large to preserve mixed line endings. Copy your edits or save smaller changes.",
        true,
      );
      render();
      return;
    }
    const stamp = generation;
    state.saving = true;
    history(tab).boundary();
    updateDirty();
    const result = await call({
      action: "save",
      workspace,
      path: tab.path,
      text: fileText,
      hash: tab.hash,
    });
    if (disposed || stamp !== generation) return;
    state.saving = false;
    if (result.ok && result.kind === "file") {
      tab.hash = result.file.hash;
      tab.saved = text;
      tab.savedWithLineEndings = fileText;
      delete tab.recovered;
      show(`Saved ${tab.path}.`);
      if (state.mode === "changes") void refreshChanges();
    } else if (!result.ok) show(result.error, true);
    render();
    syncPaintScroll();
  }

  function query(value: string, quick = false) {
    const version = quick ? ++quickVersion : ++searchVersion;
    if (quick) {
      state.quickQuery = value;
      clearTimeout(quickTimer);
    } else {
      state.query = value;
      clearTimeout(searchTimer);
    }
    if (!value.trim()) {
      if (quick) state.quickMatches = [];
      else {
        state.matches = [];
        state.searching = false;
      }
      render();
      return;
    }
    if (!quick) state.searching = true;
    const workspace = state.workspace?.id;
    if (!workspace) return;
    const stamp = generation;
    const timer = setTimeout(async () => {
      const result = await call({
        action: "find",
        workspace,
        query: value,
        contents: !quick,
      });
      if (
        disposed ||
        stamp !== generation ||
        version !== (quick ? quickVersion : searchVersion)
      )
        return;
      if (quick)
        state.quickMatches =
          result.ok && result.kind === "find" ? result.matches : [];
      else {
        state.searching = false;
        if (result.ok && result.kind === "find") {
          state.matches = result.matches;
          state.capped = result.capped;
        }
      }
      if (!result.ok) show(result.error, true);
      render();
    }, 180);
    if (quick) quickTimer = timer;
    else searchTimer = timer;
  }

  async function run() {
    const workspace = state.workspace?.id;
    const command = state.command.trim();
    if (!workspace || !command || !state.writable || state.running) return;
    const stamp = generation;
    state.running = true;
    state.command = "";
    const record = { command } as IdeViewState["runs"][number];
    state.runs.push(record);
    if (state.runs.length > 20) state.runs.shift();
    render();
    const result = await call({ action: "run", workspace, command });
    if (disposed || stamp !== generation) return;
    state.running = false;
    if (result.ok && result.kind === "run") {
      record.output = result.output;
      record.exitCode = result.exitCode;
      record.stopped = result.stopped;
    } else if (!result.ok) record.output = result.error;
    render();
    focus("command");
    const output = element.querySelectorAll("[data-ide-terminal-output]")[0];
    if (output) output.scrollTop = Number.MAX_SAFE_INTEGER;
    if (state.mode === "changes") void refreshChanges();
  }

  function find(value?: string) {
    const tab = current();
    if (!tab) return;
    if (value !== undefined) state.findQuery = value;
    if (!state.findQuery) {
      state.findOpen = false;
      render();
      focus("editor");
      return;
    }
    const start = value !== undefined ? 0 : tab.selectionEnd;
    let index = tab.text
      .toLowerCase()
      .indexOf(state.findQuery.toLowerCase(), start);
    if (index < 0)
      index = tab.text.toLowerCase().indexOf(state.findQuery.toLowerCase());
    if (index >= 0) {
      tab.selectionStart = index;
      tab.selectionEnd = index + state.findQuery.length;
      tab.line = tab.text.slice(0, index).split("\n").length;
      tab.column = index - tab.text.lastIndexOf("\n", index - 1);
    }
    render();
    if (activeEditor) activeEditor.scrollTop = Math.max(0, (tab.line - 5) * 22);
    syncPaintScroll();
    if (value === undefined) focus("editor");
  }

  const actions: IdeActions = {
    editorLayout(path, create) {
      const cached = editors.get(path);
      if (cached) return cached;
      const layout = create();
      editors.set(path, layout);
      return layout;
    },
    refresh: () => void load(),
    mode(mode) {
      state.sidebar = state.mode !== mode || !state.sidebar;
      state.mode = mode;
      render();
      if (mode === "changes" && state.sidebar) void refreshChanges();
      if (mode === "search" && state.sidebar) focus("search");
    },
    folder(path) {
      if (state.expanded.has(path)) {
        state.expanded.delete(path);
        render();
      } else {
        state.expanded.add(path);
        render();
        void list(path);
      }
    },
    open: (path, line) => void openFile(path, line),
    tab: (path) => {
      const tab = state.tabs.find((item) => item.path === path);
      if (tab) {
        ++openVersion;
        select(tab);
      }
    },
    close(path, discard = false) {
      const tab = state.tabs.find((item) => item.path === path);
      if (tab && tab.text !== tab.saved && !discard) {
        state.closePending = path;
        render();
        focus("keep");
        return;
      }
      const index = state.tabs.findIndex((item) => item.path === path);
      state.tabs = state.tabs.filter((item) => item.path !== path);
      editors.delete(path);
      if (state.active === path) {
        const next = state.tabs[Math.max(0, index - 1)];
        if (next) state.active = next.path;
        else delete state.active;
      }
      delete state.closePending;
      render();
    },
    keep() {
      delete state.closePending;
      render();
      focus("editor");
    },
    edit(text, typing = false) {
      const tab = current();
      if (tab && state.writable) {
        const wasDirty = tab.text !== tab.saved;
        history(tab).record(text, Date.now(), typing);
        tab.text = text;
        const persisted = persist();
        updateDirty();
        if (!persisted || wasDirty !== (text !== tab.saved))
          updateIdeNotice(element, state);
      }
    },
    selection(start, end) {
      const tab = current();
      if (!tab) return;
      tab.selectionStart = start;
      tab.selectionEnd = end;
      tab.line = tab.text.slice(0, start).split("\n").length;
      tab.column = start - tab.text.lastIndexOf("\n", start - 1);
      const position = element.querySelectorAll("[data-ide-position]")[0];
      if (position) position.textContent = `Ln ${tab.line}, Col ${tab.column}`;
    },
    save: () => void save(),
    writable() {
      state.writable = !state.writable;
      render();
      if (state.writable) focus("editor");
    },
    query,
    quick(open) {
      state.quick = open;
      render();
      focus(open ? "quick-query" : "editor");
    },
    find,
    async diff(path) {
      const workspace = state.workspace?.id;
      if (!workspace) return;
      const stamp = generation;
      const result = await call({ action: "diff", workspace, path });
      if (disposed || stamp !== generation) return;
      if (result.ok && result.kind === "diff")
        state.diff = { path, text: result.text };
      else if (!result.ok) show(result.error, true);
      render();
    },
    editor() {
      delete state.diff;
      render();
      focus("editor");
    },
    terminal() {
      state.terminal = !state.terminal;
      render();
      if (state.terminal) focus("command");
    },
    command(command) {
      state.command = command;
    },
    run: () => void run(),
    stop: () => {
      const workspace = state.workspace?.id;
      if (workspace) void call({ action: "stop", workspace });
    },
    async copy() {
      const tab = current();
      const workspace = state.workspace?.id;
      if (!tab || !workspace) return;
      const first = tab.text.slice(0, tab.selectionStart).split("\n").length;
      const last = tab.text
        .slice(0, Math.max(tab.selectionStart, tab.selectionEnd - 1))
        .split("\n").length;
      const text = tab.text
        .split("\n")
        .slice(first - 1, last)
        .join("\n");
      const result = await call({
        action: "copy",
        workspace,
        text: `${tab.path}:${first}${last === first ? "" : `-${last}`}\n\n\`\`\`\n${text}\n\`\`\``,
      });
      if (disposed) return;
      show(
        result.ok
          ? "Copied source lines. This reference includes unsaved edits, not a committed revision."
          : result.error,
        !result.ok,
      );
      render();
    },
  };

  function undo(redo = false) {
    if (activeEditor?.getAttribute("data-ide-composing") === "true") return;
    const tab = current();
    if (
      !tab ||
      !state.writable ||
      state.diff ||
      state.closePending ||
      state.quick
    )
      return;
    const result = history(tab).apply(redo);
    if (!result) return;
    tab.text = result.text;
    tab.selectionStart = tab.selectionEnd = result.caret;
    tab.line = tab.text.slice(0, result.caret).split("\n").length;
    tab.column =
      result.caret - tab.text.slice(0, result.caret).lastIndexOf("\n");
    const layout = editors.get(tab.path);
    if (layout) updateIdeEditor(doc, layout, tab.text);
    render();
    focus("editor");
  }
  element.addEventListener("mars-ide-edit", (event) => {
    const action = (event as unknown as { detail?: unknown }).detail;
    if (action === "undo" || action === "redo") undo(action === "redo");
  });

  element.addEventListener("keydown", (raw) => {
    if ((raw as unknown as { isComposing?: boolean }).isComposing) return;
    const event = raw as KeyEvent;
    if (event.key === "Tab" && (state.quick || state.closePending)) {
      const modal = element.querySelectorAll("[data-ide-modal]")[0];
      const controls = modal
        ? Array.from(modal.querySelectorAll("[data-focus-key]"))
        : [];
      const index = controls.findIndex((item) => item === doc.activeElement);
      if (
        controls.length &&
        (event.shiftKey ? index <= 0 : index === controls.length - 1)
      ) {
        event.preventDefault?.();
        controls[event.shiftKey ? controls.length - 1 : 0]?.focus();
      }
    }
    if (event.key === "Escape") {
      if (state.quick) actions.quick(false);
      else if (state.closePending) actions.keep();
      else if (state.findOpen) {
        state.findOpen = false;
        render();
        focus("editor");
      }
      return;
    }
    if (
      event.key === "Enter" &&
      doc.activeElement?.getAttribute("data-focus-key") === "ide-quick-query"
    ) {
      event.preventDefault?.();
      const first = state.quickMatches[0];
      if (first) void openFile(first.path);
      return;
    }
    if (
      event.key === "Enter" &&
      doc.activeElement?.getAttribute("data-focus-key") === "ide-find"
    ) {
      event.preventDefault?.();
      find();
      return;
    }
    if (!event.ctrlKey && !event.metaKey) return;
    const key = event.key?.toLowerCase();
    if (
      (key === "z" || key === "y") &&
      doc.activeElement?.getAttribute("data-focus-key") === "ide-editor"
    ) {
      event.preventDefault?.();
      undo(key === "y" || Boolean(event.shiftKey));
      return;
    }
    if (key === "s") {
      event.preventDefault?.();
      void save();
    }
    if (key === "p") {
      event.preventDefault?.();
      actions.quick(true);
    }
    if (key === "f" && current()) {
      event.preventDefault?.();
      state.findOpen = true;
      render();
      focus("find");
    }
    if (key === "`" || key === "j") {
      event.preventDefault?.();
      actions.terminal();
    }
  });
  render();
  return {
    element,
    load,
    dispose() {
      persist();
      lifecycle.removeEventListener?.("beforeunload", beforeUnload);
      disposed = true;
      ++generation;
      clearTimeout(searchTimer);
      clearTimeout(quickTimer);
    },
  };
}
