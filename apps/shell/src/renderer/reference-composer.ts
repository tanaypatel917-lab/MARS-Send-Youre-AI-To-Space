import type { MentionIndex, ReferenceInput } from "@mars/team-chat";
import {
  chipLabel,
  mentionCandidates,
} from "../../../../packages/team-chat/src/mentions";
import { TEAM_CHAT_MAX_REFERENCES_PER_MESSAGE } from "../shared/team-chat";
import { h, type ShellDocument, type ShellElement } from "./dom";

/** Only records supplied by the workbench; never infer agents from messages. */
export interface TeamAgent {
  id: string;
  role: string;
  parent_id: string | null;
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
    maxlength: "200",
    "data-focus-key": "reference-query",
  });
  const results = h(doc, "div", {
    class: "reference-results",
    "aria-label": "Mention candidates",
  });
  let open = false;
  const close = () => {
    open = false;
    panel.setAttribute("hidden", "");
    toggle.setAttribute("aria-expanded", "false");
  };
  const drawResults = () => {
    // @MARS is an execution invocation, not a passive mention. The desktop
    // bridge has no preview/consent operation, so never offer it here.
    const candidates = mentionCandidates(
      { ...options.index, agent_available: false },
      query.value ?? "",
      null,
    );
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
              "No accessible matches. Code quotes appear when a repository is connected; use path:10-20 for exact lines.",
            ),
          ]),
    );
  };
  toggle.addEventListener("click", () => {
    if (open) {
      close();
      return;
    }
    open = true;
    panel.removeAttribute("hidden");
    toggle.setAttribute("aria-expanded", "true");
    drawResults();
    query.focus();
  });
  query.addEventListener("input", drawResults);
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
      "Code quotes are pinned to the listed commit. Mentions reference people or agents; they do not start execution.",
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
