import type {
  IdeChange,
  IdeEntry,
  IdeFile,
  IdeMatch,
  IdeWorkspace,
} from "../shared/ide";
import { h, type ShellDocument, type ShellElement } from "./dom";

export type IdeTab = IdeFile & {
  saved: string;
  savedWithLineEndings: string;
  recovered?: boolean;
  line: number;
  column: number;
  selectionStart: number;
  selectionEnd: number;
};
export type IdeRun = {
  command: string;
  output?: string;
  exitCode?: number | null;
  stopped?: boolean;
};
export type IdeViewState = {
  workspace?: IdeWorkspace;
  loading: boolean;
  error?: string;
  notice?: string;
  mode: "explorer" | "search" | "changes";
  sidebar: boolean;
  entries: Map<string, IdeEntry[]>;
  expanded: Set<string>;
  tabs: IdeTab[];
  active?: string;
  writable: boolean;
  saving: boolean;
  query: string;
  matches: IdeMatch[];
  searching: boolean;
  capped: boolean;
  quick: boolean;
  quickQuery: string;
  quickMatches: IdeMatch[];
  findOpen: boolean;
  findQuery: string;
  changes: IdeChange[];
  branch?: string;
  changesLoaded: boolean;
  changesIncomplete?: boolean;
  diff?: { path: string; text: string };
  terminal: boolean;
  command: string;
  running: boolean;
  runs: IdeRun[];
  closePending?: string;
};

export type IdeActions = {
  editorLayout(path: string, create: () => ShellElement): ShellElement;
  refresh(): void;
  mode(mode: IdeViewState["mode"]): void;
  folder(path: string): void;
  open(path: string, line?: number): void;
  tab(path: string): void;
  close(path: string, discard?: boolean): void;
  keep(): void;
  edit(text: string, typing?: boolean): void;
  selection(start: number, end: number): void;
  save(): void;
  writable(): void;
  query(query: string, quick?: boolean): void;
  quick(open: boolean): void;
  find(query?: string): void;
  diff(path: string): void;
  editor(): void;
  terminal(): void;
  command(command: string): void;
  run(): void;
  stop(): void;
  copy(): void;
};

function button(
  doc: ShellDocument,
  label: string,
  key: string,
  action: () => void,
  attrs: Record<string, string | boolean> = {},
) {
  const element = h(
    doc,
    "button",
    {
      type: "button",
      class: "ide-button",
      "data-focus-key": `ide-${key}`,
      ...attrs,
    },
    label,
  );
  element.addEventListener("click", action);
  return element;
}

const nameOf = (path: string) => path.split("/").at(-1) ?? path;
export function ideLanguage(path: string): string {
  const extension = path.split(".").at(-1)?.toLowerCase();
  return (
    (
      {
        ts: "TypeScript",
        tsx: "TypeScript React",
        js: "JavaScript",
        jsx: "JavaScript React",
        json: "JSON",
        md: "Markdown",
        py: "Python",
        rs: "Rust",
        css: "CSS",
        html: "HTML",
        sh: "Shell",
        yml: "YAML",
        yaml: "YAML",
        go: "Go",
        toml: "TOML",
      } as Record<string, string>
    )[extension ?? ""] ?? "Plain Text"
  );
}

function highlighted(doc: ShellDocument, text: string): ShellElement {
  const pre = h(doc, "pre", {
    class: "ide-code",
    "data-ide-paint": "",
    "aria-hidden": "true",
  });
  // Text nodes only: source code is never interpreted as markup.
  if (text.length > 80_000) {
    pre.textContent = `${text}\n`;
    return pre;
  }
  const token =
    /(\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(import|from|export|default|const|let|var|function|return|async|await|if|else|for|while|class|extends|new|type|interface|public|private|readonly|throw|try|catch|def|in|None|True|False|true|false|null|undefined)\b|\b(\d+(?:\.\d+)?)\b/g;
  let offset = 0;
  for (const match of text.matchAll(token)) {
    const index = match.index ?? 0;
    if (index > offset)
      pre.append(doc.createTextNode(text.slice(offset, index)));
    const kind = match[1]
      ? "comment"
      : match[2]
        ? "string"
        : match[3]
          ? "keyword"
          : "number";
    pre.append(h(doc, "span", { class: `ide-token-${kind}` }, match[0]));
    offset = index + match[0].length;
  }
  pre.append(doc.createTextNode(`${text.slice(offset)}\n`));
  return pre;
}

export function updateIdeEditor(
  doc: ShellDocument,
  layout: ShellElement,
  text: string,
) {
  const input = Array.from(layout.querySelectorAll("[data-focus-key]")).find(
    (item) => item.getAttribute("data-focus-key") === "ide-editor",
  );
  const paint = layout.querySelectorAll("[data-ide-paint-container]")[0];
  const gutter = layout.querySelectorAll("[data-ide-gutter]")[0];
  if (input && input.value !== text) input.value = text;
  const next = highlighted(doc, text);
  paint?.replaceChildren(next);
  next.scrollTop = input?.scrollTop ?? 0;
  next.scrollLeft = input?.scrollLeft ?? 0;
  if (gutter)
    gutter.textContent = Array.from(
      { length: text.split("\n").length },
      (_, index) => String(index + 1),
    ).join("\n");
}

function explorer(
  doc: ShellDocument,
  state: IdeViewState,
  actions: IdeActions,
  path = "",
): ShellElement {
  const entries = state.entries.get(path);
  return h(
    doc,
    "div",
    { class: path ? "ide-folder-children" : "ide-tree", role: "group" },
    ...(entries?.map((entry) =>
      h(
        doc,
        "div",
        { class: "ide-tree-entry" },
        button(
          doc,
          `${entry.directory ? (state.expanded.has(entry.path) ? "⌄" : "›") : "·"}  ${entry.name}`,
          `file-${entry.path}`,
          () =>
            entry.directory
              ? actions.folder(entry.path)
              : actions.open(entry.path),
          {
            class: `ide-tree-row${entry.path === state.active ? " selected" : ""}`,
            title: entry.path,
            ...(entry.directory
              ? { "aria-expanded": String(state.expanded.has(entry.path)) }
              : {}),
          },
        ),
        entry.directory && state.expanded.has(entry.path)
          ? explorer(doc, state, actions, entry.path)
          : null,
      ),
    ) ?? [h(doc, "p", { class: "ide-hint" }, "Loading folder…")]),
    entries?.length === 0
      ? h(
          doc,
          "p",
          { class: "ide-hint" },
          path ? "Empty folder" : "This project has no files.",
        )
      : null,
  );
}

function search(doc: ShellDocument, state: IdeViewState, actions: IdeActions) {
  const input = h(doc, "input", {
    class: "ide-input",
    type: "search",
    placeholder: "Search in files",
    "aria-label": "Search in files",
    "data-focus-key": "ide-search",
    value: state.query,
  });
  input.value = state.query;
  input.addEventListener("input", () => actions.query(input.value ?? ""));
  return h(
    doc,
    "div",
    { class: "ide-search" },
    input,
    h(
      doc,
      "p",
      { class: "ide-hint", role: "status" },
      state.searching
        ? "Searching…"
        : state.query
          ? `${state.matches.length} matches${state.capped ? " · limited results" : ""}`
          : "Search the opened project.",
    ),
    ...state.matches.map((match) =>
      button(
        doc,
        `${match.path}:${match.line}\n${match.text}`,
        `match-${match.path}-${match.line}`,
        () => actions.open(match.path, match.line),
        { class: "ide-search-result", title: match.text },
      ),
    ),
  );
}

function changes(doc: ShellDocument, state: IdeViewState, actions: IdeActions) {
  return h(
    doc,
    "div",
    { class: "ide-changes" },
    h(
      doc,
      "p",
      { class: "ide-hint" },
      state.changesLoaded
        ? `${state.changesIncomplete ? "At least " : ""}${state.changes.length} changed files${state.changesIncomplete ? " · incomplete results" : ""}`
        : "Loading Git changes…",
    ),
    ...state.changes.map((change) =>
      button(
        doc,
        `${change.status.trim()}  ${change.path}`,
        `change-${change.path}`,
        () => actions.diff(change.path),
        { class: "ide-tree-row", title: change.path },
      ),
    ),
    state.changesLoaded &&
      !state.changesIncomplete &&
      state.changes.length === 0
      ? h(doc, "p", { class: "ide-hint" }, "Your working tree is clean.")
      : null,
  );
}

function editor(doc: ShellDocument, state: IdeViewState, actions: IdeActions) {
  const tab = state.tabs.find((item) => item.path === state.active);
  if (state.diff) {
    const code = h(doc, "pre", { class: "ide-diff-code" });
    let previousKind: string | undefined;
    let run: string[] = [];
    const flush = () => {
      if (run.length) {
        code.append(
          h(doc, "span", { class: previousKind ?? "" }, run.join("")),
        );
        run = [];
      }
    };
    for (const line of state.diff.text.split("\n")) {
      const kind = line.startsWith("+")
        ? "ide-diff-add"
        : line.startsWith("-")
          ? "ide-diff-remove"
          : line.startsWith("@@")
            ? "ide-diff-hunk"
            : "";
      if (kind !== previousKind) flush();
      previousKind = kind;
      run.push(`${line}\n`);
    }
    flush();
    return h(
      doc,
      "section",
      {
        class: "ide-diff",
        "aria-label": `Changes to ${state.diff.path}`,
        "data-scroll-key": `ide-diff-${state.diff.path}`,
      },
      h(
        doc,
        "div",
        { class: "ide-breadcrumb" },
        state.diff.path,
        button(doc, "Back to editor", "back-editor", actions.editor),
      ),
      code,
    );
  }
  if (!tab)
    return h(
      doc,
      "section",
      { class: "ide-editor-empty" },
      h(doc, "div", { class: "ide-empty-mark", "aria-hidden": "true" }, "⌘"),
      h(doc, "h2", {}, "Your code, in focus"),
      h(doc, "p", {}, "Open a file to explore your project."),
      button(doc, "Go to file", "go-file", () => actions.quick(true), {
        disabled: !state.workspace,
      }),
      h(doc, "small", {}, "Ctrl / ⌘ P  ·  Quick open"),
      h(doc, "small", {}, "Ctrl / ⌘ S  ·  Save file"),
    );
  const layout = actions.editorLayout(tab.path, () => {
    const input = h(doc, "textarea", {
      class: "ide-editor-input",
      "aria-label": `Editor: ${tab.path}`,
      "data-focus-key": "ide-editor",
      spellcheck: "false",
      wrap: "off",
      readonly: !state.writable,
      "aria-readonly": String(!state.writable),
      autocapitalize: "off",
      autocomplete: "off",
      autocorrect: "off",
    });
    input.value = tab.text;
    const code = highlighted(doc, tab.text);
    const gutter = h(
      doc,
      "pre",
      {
        class: "ide-line-numbers",
        "data-ide-gutter": "",
        "aria-hidden": "true",
      },
      Array.from({ length: tab.text.split("\n").length }, (_, index) =>
        String(index + 1),
      ).join("\n"),
    );
    let composing = false;
    input.addEventListener("compositionstart", () => {
      composing = true;
      input.setAttribute("data-ide-composing", "true");
    });
    input.addEventListener("compositionend", () => {
      composing = false;
      input.removeAttribute("data-ide-composing");
      actions.edit(input.value ?? "", false);
      updateIdeEditor(doc, layout, input.value ?? "");
    });
    input.addEventListener("input", (raw) => {
      const event = raw as unknown as {
        isComposing?: boolean;
        inputType?: string;
      };
      // Provisional IME candidates are paint-only; commit one atomic edit.
      if (!composing && !event.isComposing)
        actions.edit(input.value ?? "", event.inputType === "insertText");
      updateIdeEditor(doc, layout, input.value ?? "");
    });
    const selection = () =>
      actions.selection(input.selectionStart ?? 0, input.selectionEnd ?? 0);
    input.addEventListener("select", selection);
    input.addEventListener("keyup", selection);
    input.addEventListener("click", selection);
    const paint = h(
      doc,
      "div",
      { class: "ide-code-paint", "data-ide-paint-container": "" },
      code,
    );
    input.addEventListener("scroll", () => {
      gutter.scrollTop = input.scrollTop;
      const painted = paint.querySelectorAll("[data-ide-paint]")[0];
      if (painted) {
        painted.scrollTop = input.scrollTop;
        painted.scrollLeft = input.scrollLeft;
      }
    });
    const layout = h(
      doc,
      "div",
      { class: "ide-code-layout" },
      gutter,
      h(doc, "div", { class: "ide-code-surface" }, paint, input),
    );
    return layout;
  });
  const editor = Array.from(layout.querySelectorAll("[data-focus-key]")).find(
    (item) => item.getAttribute("data-focus-key") === "ide-editor",
  );
  if (editor) {
    if (state.writable) editor.removeAttribute("readonly");
    else editor.setAttribute("readonly", "");
    editor.setAttribute("aria-readonly", String(!state.writable));
  }
  const find = h(doc, "input", {
    class: "ide-input",
    type: "search",
    "aria-label": "Find in file",
    "data-focus-key": "ide-find",
    placeholder: "Find in file",
    value: state.findQuery,
  });
  find.value = state.findQuery;
  find.addEventListener("input", () => actions.find(find.value ?? ""));
  return h(
    doc,
    "section",
    {
      class: `ide-editor${state.findOpen ? " ide-find-open" : ""}`,
      "aria-label": "Code editor",
    },
    h(
      doc,
      "div",
      { class: "ide-breadcrumb" },
      tab.path.split("/").join("  ›  "),
      h(
        doc,
        "span",
        { class: "ide-read-mode" },
        state.writable ? "Editing source project" : "Read only",
      ),
    ),
    state.findOpen
      ? h(
          doc,
          "div",
          { class: "ide-find-bar" },
          find,
          button(doc, "Next", "find-next", () => actions.find()),
          button(doc, "×", "find-close", () => actions.find(""), {
            "aria-label": "Close find",
          }),
        )
      : null,
    layout,
  );
}

function terminal(
  doc: ShellDocument,
  state: IdeViewState,
  actions: IdeActions,
) {
  const command = h(doc, "input", {
    class: "ide-command-input",
    type: "text",
    placeholder: state.writable
      ? "Run a command in the source project…"
      : "Enable editing to run local commands",
    "aria-label": "Terminal command",
    "data-focus-key": "ide-command",
    disabled: !state.writable || state.running,
  });
  command.value = state.command;
  command.addEventListener("input", () => actions.command(command.value ?? ""));
  const form = h(
    doc,
    "form",
    { class: "ide-command-form" },
    h(doc, "span", { "aria-hidden": "true" }, "❯"),
    command,
    button(
      doc,
      state.running ? "Stop" : "Run",
      "run",
      state.running ? actions.stop : actions.run,
      { disabled: !state.writable, class: "ide-button ide-run" },
    ),
  );
  form.addEventListener("submit", (event) => {
    event.preventDefault?.();
    if (!state.running) actions.run();
  });
  return h(
    doc,
    "section",
    { class: "ide-terminal", "aria-label": "Local command panel" },
    h(
      doc,
      "header",
      { class: "ide-panel-header" },
      h(doc, "span", {}, "TERMINAL"),
      h(doc, "span", { class: "ide-hint" }, "Local source · non-interactive"),
      button(doc, "×", "hide-terminal", actions.terminal, {
        "aria-label": "Hide terminal",
      }),
    ),
    h(
      doc,
      "div",
      {
        class: "ide-terminal-output",
        "data-ide-terminal-output": "",
        "data-scroll-key": "ide-terminal-output",
        role: "log",
      },
      state.runs.length
        ? null
        : h(
            doc,
            "p",
            { class: "ide-hint" },
            "No commands have been run. Commands run locally after confirmation, not in the agent sandbox.",
          ),
      ...state.runs.map((run) =>
        h(
          doc,
          "article",
          { class: "ide-command-entry" },
          h(doc, "p", { class: "ide-command-label" }, `❯ ${run.command}`),
          h(doc, "pre", {}, run.output ?? "Running…"),
          run.output !== undefined
            ? h(
                doc,
                "small",
                { class: "ide-hint" },
                run.stopped
                  ? "Stopped · time, output limit or cancellation"
                  : `Exit ${run.exitCode ?? "unavailable"}`,
              )
            : null,
        ),
      ),
    ),
    form,
  );
}

export function updateIdeNotice(root: ShellElement, state: IdeViewState) {
  const notice = root.querySelectorAll("[data-ide-notice]")[0];
  if (!notice) return;
  const recovered = state.tabs.some(
    (tab) => tab.recovered && tab.text !== tab.saved,
  )
    ? "Recovered unsaved edits from the desktop profile. Review or save them before continuing."
    : "";
  const message =
    state.error ?? [state.notice, recovered].filter(Boolean).join(" ");
  if (notice.textContent !== message) notice.textContent = message;
  notice.setAttribute(
    "class",
    state.error ? "ide-notice ide-error" : "ide-notice",
  );
  notice.setAttribute("role", state.error ? "alert" : "status");
  if (message) notice.removeAttribute("hidden");
  else notice.setAttribute("hidden", "");
}

export function renderIde(
  doc: ShellDocument,
  state: IdeViewState,
  actions: IdeActions,
): ShellElement {
  const tab = state.tabs.find((item) => item.path === state.active);
  const root = h(
    doc,
    "div",
    {
      class: `ide-workbench${state.sidebar ? "" : " ide-sidebar-hidden"}${state.terminal ? " ide-terminal-open" : ""}`,
    },
    h(
      doc,
      "header",
      { class: "ide-toolbar" },
      h(
        doc,
        "div",
        { class: "ide-title" },
        "Editor",
        h(doc, "span", {}, state.workspace?.label ?? "No project open"),
      ),
      button(doc, "⌕  Go to file", "quick-open", () => actions.quick(true), {
        class: "ide-quick-trigger",
        disabled: !state.workspace,
      }),
      h(
        doc,
        "div",
        { class: "ide-toolbar-actions" },
        button(doc, "Refresh", "refresh", actions.refresh, {
          disabled: state.loading,
        }),
        button(doc, "Copy lines", "copy", actions.copy, {
          disabled: !tab || Boolean(state.diff),
          title: "Copy selected lines as a code reference",
        }),
        button(doc, "Save", "save", actions.save, {
          disabled:
            !tab ||
            tab.text === tab.saved ||
            !state.writable ||
            state.saving ||
            Boolean(state.diff),
        }),
        button(
          doc,
          state.writable ? "Read only" : "Edit files",
          "control",
          actions.writable,
          {
            title: state.writable
              ? "Switch to read only"
              : "Enable editing for this project",
            disabled: !state.workspace,
            class: "ide-button ide-take-control",
          },
        ),
      ),
    ),
    h(doc, "div", { "data-ide-notice": "" }),
    h(
      doc,
      "nav",
      { class: "ide-activity", "aria-label": "Editor tools" },
      ...(
        [
          ["explorer", "▱", "Explorer"],
          ["search", "⌕", "Search"],
          ["changes", "⑂", "Source control"],
        ] as const
      ).map(([mode, icon, label]) =>
        button(doc, icon, mode, () => actions.mode(mode), {
          class: `ide-activity-button${state.mode === mode && state.sidebar ? " selected" : ""}`,
          title: label,
          "aria-label": label,
          "aria-pressed": String(state.mode === mode && state.sidebar),
        }),
      ),
      button(doc, "›_", "terminal", actions.terminal, {
        class: `ide-activity-button ide-terminal-toggle${state.terminal ? " selected" : ""}`,
        title: "Toggle terminal",
        "aria-label": "Toggle terminal",
        "aria-pressed": String(state.terminal),
      }),
    ),
    h(
      doc,
      "aside",
      {
        class: "ide-sidebar",
        "aria-label":
          state.mode === "explorer"
            ? "File explorer"
            : state.mode === "search"
              ? "Project search"
              : "Source control",
        "data-scroll-key": "ide-sidebar",
      },
      h(
        doc,
        "div",
        { class: "ide-sidebar-heading" },
        state.mode === "explorer"
          ? "EXPLORER"
          : state.mode === "search"
            ? "SEARCH"
            : "SOURCE CONTROL",
      ),
      state.workspace
        ? h(
            doc,
            "div",
            { class: "ide-sidebar-content" },
            state.mode === "explorer"
              ? explorer(doc, state, actions)
              : state.mode === "search"
                ? search(doc, state, actions)
                : changes(doc, state, actions),
          )
        : h(
            doc,
            "p",
            { class: "ide-hint" },
            "Open a local project from the Project menu.",
          ),
    ),
    h(
      doc,
      "div",
      { class: "ide-center" },
      h(
        doc,
        "div",
        {
          class: "ide-tabs",
          role: "tablist",
          "aria-label": "Open files",
          "data-scroll-key": "ide-tabs",
        },
        ...state.tabs.map((item) =>
          h(
            doc,
            "div",
            {
              class: `ide-tab${item.path === state.active && !state.diff ? " active" : ""}`,
            },
            button(
              doc,
              `${nameOf(item.path)}${item.text !== item.saved ? " ●" : ""}`,
              `tab-${item.path}`,
              () => actions.tab(item.path),
              {
                role: "tab",
                "aria-selected": String(
                  item.path === state.active && !state.diff,
                ),
                title: item.path,
                "data-ide-tab": item.path,
              },
            ),
            button(
              doc,
              "×",
              `close-${item.path}`,
              () => actions.close(item.path),
              { class: "ide-tab-close", "aria-label": `Close ${item.path}` },
            ),
          ),
        ),
        state.diff
          ? h(
              doc,
              "span",
              { class: "ide-diff-tab" },
              `${nameOf(state.diff.path)} · Changes`,
            )
          : null,
      ),
      editor(doc, state, actions),
      state.terminal ? terminal(doc, state, actions) : null,
    ),
    h(
      doc,
      "footer",
      { class: "ide-status" },
      h(
        doc,
        "span",
        {},
        state.branch
          ? `⑂ ${state.branch}`
          : state.workspace
            ? "Local project"
            : "No project",
      ),
      h(
        doc,
        "span",
        { class: "ide-status-position", "data-ide-position": "" },
        tab ? `Ln ${tab.line}, Col ${tab.column}` : "",
      ),
      h(
        doc,
        "span",
        {},
        tab ? (tab.text.includes("\r\n") ? "CRLF" : "LF") : "",
      ),
      h(doc, "span", {}, tab ? "UTF-8" : ""),
      h(doc, "span", {}, tab ? ideLanguage(tab.path) : ""),
    ),
  );
  if (state.quick) {
    const input = h(doc, "input", {
      class: "ide-input",
      placeholder: "Search files by name…",
      "aria-label": "Go to file",
      "data-focus-key": "ide-quick-query",
      type: "search",
    });
    input.value = state.quickQuery;
    input.addEventListener("input", () =>
      actions.query(input.value ?? "", true),
    );
    root.append(
      h(
        doc,
        "div",
        { class: "ide-modal-shade" },
        h(
          doc,
          "section",
          {
            class: "ide-quick-dialog",
            "data-ide-modal": "",
            role: "dialog",
            "aria-modal": "true",
            "aria-label": "Go to file",
          },
          h(
            doc,
            "header",
            {},
            input,
            button(doc, "×", "quick-close", () => actions.quick(false), {
              "aria-label": "Close quick open",
            }),
          ),
          state.quickMatches.length
            ? null
            : h(
                doc,
                "p",
                { class: "ide-hint" },
                state.quickQuery
                  ? "No matching files."
                  : "Type a filename. Press Escape to close.",
              ),
          ...state.quickMatches.map((match) =>
            button(
              doc,
              match.path,
              `quick-${match.path}`,
              () => actions.open(match.path),
              { class: "ide-quick-result" },
            ),
          ),
        ),
      ),
    );
  }
  if (state.closePending)
    root.append(
      h(
        doc,
        "div",
        { class: "ide-modal-shade" },
        h(
          doc,
          "section",
          {
            class: "ide-quick-dialog ide-discard-dialog",
            "data-ide-modal": "",
            role: "dialog",
            "aria-modal": "true",
            "aria-label": "Unsaved changes",
          },
          h(doc, "h3", {}, "Keep your changes?"),
          h(doc, "p", {}, `${nameOf(state.closePending)} has unsaved changes.`),
          button(doc, "Keep editing", "keep", actions.keep),
          button(doc, "Discard changes", "discard", () =>
            actions.close(state.closePending ?? "", true),
          ),
        ),
      ),
    );
  updateIdeNotice(root, state);
  return root;
}
