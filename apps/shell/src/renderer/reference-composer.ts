import type { MentionIndex, ReferenceInput } from "@mars/team-chat";
import {
  MAX_PATH_LENGTH,
  normalizePathSearchText,
} from "../../../../packages/code-refs/src/path-rules";
import {
  chipLabel,
  MAX_MENTION_CANDIDATES,
  type MentionCandidate,
  mentionCandidates,
} from "../../../../packages/team-chat/src/mentions";
import { ReferenceInputSchema } from "../../../../packages/team-chat/src/schemas";
import {
  TEAM_CHAT_CODE_REPO_ID_PATTERN,
  TEAM_CHAT_MAX_CODE_QUERY_CHARS,
  TEAM_CHAT_MAX_CODE_REPO_ID_CHARS,
  TEAM_CHAT_MAX_REFERENCES_PER_MESSAGE,
  type TeamChatBridgeApi,
  type TeamCodeMatch,
} from "../shared/team-chat";
import { h, type ShellDocument, type ShellElement } from "./dom";

/** Only records supplied by the workbench; never infer agents from messages. */
export interface TeamAgent {
  id: string;
  role: string;
  parent_id: string | null;
}

function codeQuery(value: string) {
  const input = value.trim();
  const separator = input.indexOf("::");
  const prefix = separator > 0 ? input.slice(0, separator) : "";
  const repo_id =
    prefix.length <= TEAM_CHAT_MAX_CODE_REPO_ID_CHARS &&
    TEAM_CHAT_CODE_REPO_ID_PATTERN.test(prefix)
      ? prefix
      : undefined;
  const query = repo_id ? input.slice(separator + 2).trim() : input;
  const range = /:(\d+)(?:-(\d+))?$/.exec(query);
  return range
    ? {
        path: query.slice(0, range.index).trimEnd(),
        repo_id,
        start: Number(range[1]),
        end: Number(range[2] ?? range[1]),
      }
    : { path: query, repo_id, start: null, end: null };
}

function codeSearchPrefix(path: string) {
  const normalized = normalizePathSearchText(path);
  let prefix = normalized.slice(0, TEAM_CHAT_MAX_CODE_QUERY_CHARS);
  const last = prefix.charCodeAt(prefix.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) prefix = prefix.slice(0, -1);
  return prefix.trimEnd();
}

function codeCandidate(
  match: TeamCodeMatch,
  { start, end }: ReturnType<typeof codeQuery>,
): MentionCandidate[] {
  const { repo_name, repo_id, commit_sha, path } = match;
  const kind = start === null ? "file" : "range";
  const reference = ReferenceInputSchema.safeParse({
    kind,
    repo_id,
    commit_sha,
    path,
    line_start: start,
    line_end: end,
    symbol: null,
  });
  if (!reference.success) return [];
  const label = kind === "range" ? `${path}:${start}-${end}` : path;
  return [
    {
      kind,
      repo_id,
      repo_name,
      label,
      key: `${repo_id}@${commit_sha}:${label}`,
      detail: `${repo_name === repo_id ? repo_id : `${repo_name} (${repo_id})`} @ ${commit_sha.slice(0, 7)}`,
      reference: reference.data,
    },
  ];
}

/** Accept additive context-map records from newer workbenches, not synthetic roles. */
export function teamAgentsFromContext(task: unknown): TeamAgent[] {
  if (!task || typeof task !== "object" || !("context_map" in task)) return [];
  const context = task.context_map;
  if (
    !context ||
    typeof context !== "object" ||
    !("agents" in context) ||
    !Array.isArray(context.agents)
  )
    return [];
  const ids = new Set<string>();
  return context.agents.slice(0, 500).flatMap((agent: unknown) => {
    if (
      !agent ||
      typeof agent !== "object" ||
      !("id" in agent) ||
      !("role" in agent) ||
      !("parent_id" in agent)
    )
      return [];
    if (
      typeof agent.id !== "string" ||
      !agent.id ||
      typeof agent.role !== "string" ||
      !(agent.parent_id === null || typeof agent.parent_id === "string") ||
      ids.has(agent.id)
    )
      return [];
    ids.add(agent.id);
    return [{ id: agent.id, role: agent.role, parent_id: agent.parent_id }];
  });
}

type Options = {
  index: MentionIndex;
  references: ReferenceInput[];
  agents: TeamAgent[];
  searchPaths?: TeamChatBridgeApi["team.searchCode"] | undefined;
  onReferences: (refs: ReferenceInput[]) => void;
  onMention: (text: string) => void;
};

/** The service rechecks every immutable locator against the receiving audience. */
export function renderReferenceComposer(
  doc: ShellDocument,
  options: Options,
): ShellElement {
  let references = [...options.references];
  const status = h(doc, "p", { class: "muted reference-help", role: "status" });
  const chips = h(doc, "div", {
    class: "reference-chips",
    "aria-label": "Quoted code",
  });
  const drawChips = () => {
    chips.replaceChildren(
      ...references.map((ref, index) => {
        const repo =
          options.index.repos.find((item) => item.repo_id === ref.repo_id)
            ?.name ?? ref.repo_id;
        const label = chipLabel(ref, repo);
        const remove = h(
          doc,
          "button",
          {
            type: "button",
            class: "reference-chip",
            "aria-label": `Remove ${label}`,
            "data-focus-key": `team-reference-${index}`,
          },
          `${label} ×`,
        );
        remove.addEventListener("click", () => {
          references = references.filter((_, i) => i !== index);
          options.onReferences(references);
          status.textContent = "";
          drawChips();
        });
        return remove;
      }),
    );
  };
  drawChips();
  const panel = h(doc, "div", { class: "reference-picker", hidden: true });
  const toggle = h(
    doc,
    "button",
    {
      type: "button",
      class: "reference-picker-toggle",
      "aria-expanded": "false",
      "data-focus-key": "team-reference-toggle",
    },
    "@ Mention / quote code",
  );
  const query = h(doc, "input", {
    type: "text",
    class: "reference-query",
    placeholder: "Person, agent, file, symbol, or path:10-20",
    "aria-label": "Find a person, agent, or code reference",
    maxlength: String(
      MAX_PATH_LENGTH +
        TEAM_CHAT_MAX_CODE_REPO_ID_CHARS +
        "::".length +
        ":10000000-10000000".length,
    ),
    "data-focus-key": "reference-query",
  });
  const results = h(doc, "div", {
    class: "reference-results",
    "aria-label": "Mention candidates",
  });
  let open = false;
  let version = 0;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelSearch = () => {
    clearTimeout(searchTimer);
    return ++version;
  };
  const close = () => {
    open = false;
    cancelSearch();
    panel.setAttribute("hidden", "");
    toggle.setAttribute("aria-expanded", "false");
  };
  const drawResults = (matches: TeamCodeMatch[] = [], hint?: string) => {
    // @MARS is an execution invocation, not a passive mention. The desktop
    // bridge has no preview/consent operation, so never offer it here.
    const value = query.value ?? "";
    const request = codeQuery(value);
    const local = mentionCandidates(
      { ...options.index, agent_available: false },
      value,
      null,
    );
    const candidates = [
      ...new Map(
        [
          ...local,
          ...matches.flatMap((match) => codeCandidate(match, request)),
        ].map((candidate) => [candidate.key, candidate] as const),
      ).values(),
    ].slice(0, MAX_MENTION_CANDIDATES);
    const nodes = candidates.map((candidate) => {
      const button = h(
        doc,
        "button",
        {
          type: "button",
          class: "reference-option",
          "data-reference-candidate": candidate.key,
        },
        h(doc, "strong", {}, candidate.label),
        h(doc, "small", {}, candidate.detail),
      );
      button.addEventListener("click", () => {
        if (candidate.kind === "user")
          options.onMention(`@${candidate.handle}`);
        else if (candidate.kind !== "agent") {
          const duplicate = references.some(
            (ref) =>
              JSON.stringify(ref) === JSON.stringify(candidate.reference),
          );
          if (
            !duplicate &&
            references.length >= TEAM_CHAT_MAX_REFERENCES_PER_MESSAGE
          ) {
            status.textContent = `A message can quote at most ${TEAM_CHAT_MAX_REFERENCES_PER_MESSAGE} code references. Remove one first.`;
            return;
          }
          if (!duplicate) {
            references = [...references, candidate.reference];
            options.onReferences(references);
            drawChips();
          }
        }
        close();
        toggle.focus();
      });
      return button;
    });
    const term = (query.value ?? "").toLowerCase();
    for (const agent of options.agents
      .filter((a) => `${a.id} ${a.role}`.toLowerCase().includes(term))
      .slice(0, 8)) {
      const button = h(
        doc,
        "button",
        { type: "button", class: "reference-option" },
        h(doc, "strong", {}, `@${agent.id}`),
        h(
          doc,
          "small",
          {},
          `${agent.role} · ${agent.parent_id ? "Subagent" : "Head agent"} · reference only`,
        ),
      );
      button.addEventListener("click", () => {
        options.onMention(`@${agent.id}`);
        close();
      });
      nodes.push(button);
    }
    results.replaceChildren(
      ...(nodes.length
        ? nodes
        : [
            h(
              doc,
              "p",
              { class: "muted" },
              hint ??
                "No accessible matches. Code quotes appear when a repository is connected; use path:10-20 for exact lines.",
            ),
          ]),
    );
  };
  const updateResults = () => {
    const request = cancelSearch();
    const { path, repo_id } = codeQuery(query.value ?? "");
    const prefix = codeSearchPrefix(path);
    const search = options.searchPaths;
    const willSearch = Boolean(search && prefix);
    drawResults(
      [],
      willSearch ? "Searching accessible repositories…" : undefined,
    );
    if (!search || !willSearch) return;
    searchTimer = setTimeout(async () => {
      const response = await search({ query: prefix, repo_id }).catch(
        () => undefined,
      );
      if (!open || request !== version) return;
      if (response?.ok) drawResults(response.value);
      else drawResults([], "Could not search code paths. Try again.");
    }, 200);
  };
  toggle.addEventListener("click", () => {
    if (open) {
      close();
      return;
    }
    open = true;
    panel.removeAttribute("hidden");
    toggle.setAttribute("aria-expanded", "true");
    updateResults();
    query.focus();
  });
  query.addEventListener("input", updateResults);
  query.addEventListener("keydown", (event) => {
    if ((event as typeof event & { key?: string }).key === "Escape") {
      close();
      toggle.focus();
    }
  });
  panel.append(
    query,
    h(
      doc,
      "p",
      { class: "muted reference-help" },
      options.searchPaths
        ? "Quotes are pinned to a commit. Use repo-id::path to choose a repository. Mentions do not start execution."
        : "Code quotes are pinned to the listed commit. Mentions reference people or agents; they do not start execution.",
    ),
    results,
  );
  return h(
    doc,
    "div",
    { class: "reference-composer" },
    chips,
    toggle,
    status,
    panel,
  );
}

/** Nested branches retain the backend's parent links; cycles cannot recurse forever. */
export function renderTeamAgents(
  doc: ShellDocument,
  agents: readonly TeamAgent[],
): ShellElement {
  const seen = new Set<string>();
  const ids = new Set(agents.map((a) => a.id));
  const branch = (agent: TeamAgent): ShellElement => {
    seen.add(agent.id);
    const children = agents.filter(
      (a) => a.parent_id === agent.id && !seen.has(a.id),
    );
    return h(
      doc,
      "li",
      { class: "team-agent-node", "data-agent-id": agent.id },
      h(
        doc,
        "div",
        { class: "team-agent-card" },
        h(doc, "span", { class: "team-agent-name" }, agent.id),
        h(
          doc,
          "small",
          { class: "muted" },
          `${agent.role} · ${agent.parent_id ? "Subagent" : "Head agent"}`,
        ),
      ),
      children.length
        ? h(
            doc,
            "ul",
            {},
            ...children.filter((a) => !seen.has(a.id)).map(branch),
          )
        : null,
    );
  };
  const roots = agents.filter((a) => !a.parent_id || !ids.has(a.parent_id));
  const nodes = roots.filter((a) => !seen.has(a.id)).map(branch);
  for (const agent of agents)
    if (!seen.has(agent.id)) nodes.push(branch(agent));
  return h(
    doc,
    "section",
    { class: "team-agent-hierarchy", "aria-label": "Agent hierarchy" },
    h(doc, "h2", { class: "eyebrow" }, "Agent hierarchy"),
    agents.length
      ? h(doc, "ul", { class: "team-agent-tree" }, ...nodes)
      : h(
          doc,
          "p",
          { class: "muted team-agent-empty" },
          "No agents yet. Head agents, specialists, and subagents appear here when this task runs them.",
        ),
  );
}
