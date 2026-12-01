import { h, type ShellDocument, type ShellElement } from "./dom";
import { knowledgeSvg as svg } from "./knowledge-svg";
import { untrusted } from "./untrusted";
import type { ShellState } from "./view";

type KnowledgeState = Pick<
  ShellState,
  | "tasks"
  | "selectedTask"
  | "knowledge"
  | "onInspectContext"
  | "onRefresh"
  | "eventsError"
>;

type Node = { id: string; label: string; kind: string; detail: string };
type Edge = {
  source: string;
  target: string;
  relation: string;
  confidence: string;
};

export type KnowledgeViewState = {
  query: string;
  kind: string;
  selectedId?: string | undefined;
  zoom?: number;
  pendingTaskId?: string;
};

/** Project source data into a display graph without inferring semantic links. */
export function knowledgeData(state: KnowledgeState): {
  nodes: Node[];
  edges: Edge[];
} {
  if (state.knowledge?.pendingTaskId) return { nodes: [], edges: [] };
  const map = state.selectedTask?.context_map;
  const graph = map?.graph.state === "ready" ? map.graph : undefined;
  const nodes: Node[] = (graph?.nodes ?? []).map((node) => ({
    id: `code:${node.id}`,
    label: node.label,
    kind: node.kind,
    detail: `${node.label}\n${node.source_file ?? "No source file recorded"}\nWorkspace revision ${graph?.revision ?? "unknown"}\nDerived code evidence · not authoritative memory`,
  }));
  const edges: Edge[] = (graph?.edges ?? []).map((edge) => ({
    ...edge,
    source: `code:${edge.source}`,
    target: `code:${edge.target}`,
  }));
  if (map?.memory?.text) {
    try {
      const entries: unknown = JSON.parse(map.memory.text);
      if (Array.isArray(entries))
        for (const raw of entries) {
          if (!raw || typeof raw !== "object") continue;
          const entry = raw as Record<string, unknown>;
          if (
            typeof entry.entry_id !== "string" ||
            typeof entry.fact !== "string"
          )
            continue;
          const id = `memory:${entry.entry_id}`;
          nodes.push({
            id,
            label: entry.fact,
            kind: "memory",
            detail: `${entry.fact}\n${entry.target === "profile" ? "Profile" : "Project"} memory · launch revision ${map.memory.revision}\nEntry ${entry.entry_id}`,
          });
          if (Array.isArray(entry.source_event_ids))
            for (const source of entry.source_event_ids) {
              if (typeof source !== "string") continue;
              const sourceId = `event:${source}`;
              if (!nodes.some((node) => node.id === sourceId))
                nodes.push({
                  id: sourceId,
                  label: source,
                  kind: "source",
                  detail: `Source event ${source}\nProvenance recorded by memory store`,
                });
              edges.push({
                source: sourceId,
                target: id,
                relation: "source evidence",
                confidence: "EXTRACTED",
              });
            }
        }
    } catch {
      /* Older hosts may redact a snapshot; do not invent entries. */
    }
  }
  return { nodes, edges };
}

function selectTask(doc: ShellDocument, state: KnowledgeState): ShellElement {
  const select = h(
    doc,
    "select",
    {
      "aria-label": "Knowledge session",
      "data-focus-key": "knowledge-session",
      disabled: state.tasks.length === 0,
    },
    ...(state.tasks.length === 0
      ? [h(doc, "option", { value: "" }, "No sessions yet")]
      : []),
    ...state.tasks.map((task) =>
      h(
        doc,
        "option",
        {
          value: task.task_id,
          selected:
            task.task_id ===
            (state.knowledge?.pendingTaskId ?? state.selectedTask?.task_id),
        },
        task.request.slice(0, 80),
      ),
    ),
  );
  select.value =
    state.knowledge?.pendingTaskId ?? state.selectedTask?.task_id ?? "";
  select.addEventListener("change", () =>
    state.onInspectContext?.(select.value ?? ""),
  );
  return select;
}

export function renderKnowledge(
  doc: ShellDocument,
  state: KnowledgeState,
): ShellElement {
  const data = knowledgeData(state);
  const map = state.selectedTask?.context_map;
  const view: KnowledgeViewState = state.knowledge ?? {
    query: "",
    kind: "all",
  };
  const search = h(doc, "input", {
    type: "search",
    placeholder: "Find a memory, file, or symbol…",
    "aria-label": "Search knowledge graph",
    "data-focus-key": "knowledge-search",
  });
  const filter = h(
    doc,
    "select",
    { "aria-label": "Knowledge type", "data-focus-key": "knowledge-type" },
    ...["all", "memory", "file", "symbol", "source", "other"].map((kind) =>
      h(doc, "option", { value: kind }, kind === "all" ? "All types" : kind),
    ),
  );
  search.value = view.query;
  filter.value = view.kind;
  const canvas = h(doc, "div", { class: "graph-canvas" });
  const inspector = h(doc, "aside", {
    class: "graph-inspector",
    "aria-label": "Knowledge details",
    "aria-live": "polite",
  });
  const list = h(doc, "div", {
    class: "graph-node-list",
    role: "group",
    "aria-label": "Knowledge nodes",
  });
  const summary = h(doc, "p", { class: "muted", role: "status" });
  const controls = h(doc, "div", {
    class: "knowledge-zoom",
    role: "group",
    "aria-label": "Graph zoom",
  });
  const zoomButtons = (
    [
      ["−", "Zoom out", () => Math.max(1, (view.zoom ?? 1) - 0.5)],
      ["Fit", "Fit graph", () => 1],
      ["+", "Zoom in", () => Math.min(3, (view.zoom ?? 1) + 0.5)],
    ] as const
  ).map(([label, description, next]) => {
    const button = h(
      doc,
      "button",
      {
        type: "button",
        "aria-label": description,
        "data-focus-key": `knowledge-zoom:${description}`,
        disabled: data.nodes.length === 0,
      },
      label,
    );
    button.addEventListener("click", () => {
      view.zoom = next();
      draw();
    });
    return button;
  });
  controls.append(...zoomButtons);
  let selected = view.selectedId;
  const draw = () => {
    const focus = doc.activeElement?.getAttribute("data-focus-key");
    const query = (search.value ?? "").toLowerCase();
    const matches = data.nodes.filter(
      (node) =>
        (filter.value === "all" || node.kind === filter.value) &&
        `${node.label} ${node.detail}`.toLowerCase().includes(query),
    );
    const shown = matches.slice(0, 70);
    const chosenMatch = matches.find((node) => node.id === selected);
    if (chosenMatch && !shown.includes(chosenMatch))
      shown[shown.length - 1] = chosenMatch;
    const ids = new Set(shown.map((node) => node.id));
    const edges = data.edges.filter(
      (edge) => ids.has(edge.source) && ids.has(edge.target),
    );
    if (!shown.some((node) => node.id === selected)) selected = shown[0]?.id;
    view.selectedId = selected;
    summary.textContent = `${shown.length} of ${data.nodes.length} nodes · ${edges.length} visible relationships${matches.length > 70 ? " · refine search to see more" : ""}`;
    const positions = new Map(
      shown.map((node, i) => {
        const angle = i * Math.PI * (3 - Math.sqrt(5));
        const radius = 45 + 200 * Math.sqrt(i / Math.max(1, shown.length - 1));
        return [
          node.id,
          {
            x: 340 + Math.cos(angle) * radius * 1.15,
            y: 270 + Math.sin(angle) * radius,
          },
        ];
      }),
    );
    const zoom = view.zoom ?? 1;
    const center = positions.get(selected ?? "") ?? { x: 340, y: 270 };
    const width = 680 / zoom;
    const height = 540 / zoom;
    const graph = svg(
      doc,
      "svg",
      {
        viewBox:
          zoom === 1
            ? "0 0 680 540"
            : `${center.x - width / 2} ${center.y - height / 2} ${width} ${height}`,
        class: "knowledge-network",
        role: "group",
        "aria-label":
          "Knowledge relationship map. Use the node list to inspect every visible node.",
      },
      ...edges.map((edge) => {
        const a = positions.get(edge.source);
        const b = positions.get(edge.target);
        return svg(
          doc,
          "line",
          {
            x1: a?.x ?? 0,
            y1: a?.y ?? 0,
            x2: b?.x ?? 0,
            y2: b?.y ?? 0,
            class: `graph-edge ${edge.source === selected || edge.target === selected ? "connected" : ""} confidence-${edge.confidence.toLowerCase()}`,
          },
          svg(doc, "title", {}, `${edge.relation} · ${edge.confidence}`),
        );
      }),
      ...shown.map((node) => {
        const p = positions.get(node.id);
        const group = svg(
          doc,
          "g",
          {
            class: `graph-node node-${node.kind}${selected === node.id ? " active" : ""}`,
            role: "button",
            tabindex: 0,
            "aria-label": `Inspect ${node.label}`,
            "aria-pressed": String(selected === node.id),
            "data-focus-key": `knowledge-node:${node.id}`,
            "data-knowledge-node": node.id,
          },
          svg(doc, "circle", {
            cx: p?.x ?? 0,
            cy: p?.y ?? 0,
            r: selected === node.id ? 12 : 8,
          }),
          svg(
            doc,
            "text",
            { x: p?.x ?? 0, y: (p?.y ?? 0) + 26, "text-anchor": "middle" },
            node.label.length > 20 ? `${node.label.slice(0, 19)}…` : node.label,
          ),
        );
        const choose = () => {
          selected = node.id;
          draw();
        };
        group.addEventListener("click", choose);
        group.addEventListener("keydown", (event) => {
          const key = event as typeof event & { key?: string };
          if (key.key === "Enter" || key.key === " ") {
            event.preventDefault?.();
            choose();
          }
        });
        return group;
      }),
    );
    canvas.replaceChildren(
      shown.length
        ? graph
        : h(
            doc,
            "p",
            { class: "knowledge-no-matches" },
            "No matching knowledge. Try another search or type.",
          ),
    );
    const chosen = data.nodes.find((node) => node.id === selected);
    inspector.replaceChildren(
      h(doc, "p", { class: "eyebrow" }, chosen?.kind ?? "Knowledge"),
      h(doc, "h2", {}, chosen ? "Source details" : "No matching nodes"),
      ...(chosen
        ? [
            untrusted(doc, chosen.detail, "knowledge evidence"),
            h(doc, "h3", {}, "Relationships"),
            ...data.edges
              .filter(
                (edge) => edge.source === selected || edge.target === selected,
              )
              .slice(0, 30)
              .map((edge) => {
                const other = data.nodes.find(
                  (node) =>
                    node.id ===
                    (edge.source === selected ? edge.target : edge.source),
                );
                const button = h(
                  doc,
                  "button",
                  { type: "button", class: "related-node" },
                  `${edge.relation} → ${other?.label ?? "Unknown"} · ${edge.confidence.toLowerCase()}`,
                );
                button.addEventListener("click", () => {
                  selected = other?.id;
                  search.value = "";
                  filter.value = "all";
                  view.query = "";
                  view.kind = "all";
                  draw();
                });
                return button;
              }),
          ]
        : [h(doc, "p", { class: "muted" }, "Try a different type or search.")]),
    );
    list.replaceChildren(
      ...shown.map((node) => {
        const button = h(
          doc,
          "button",
          {
            type: "button",
            class: `node-list-item${selected === node.id ? " selected" : ""}`,
            "aria-pressed": String(selected === node.id),
            "data-knowledge-list-node": node.id,
            "data-focus-key": `knowledge-list:${node.id}`,
          },
          h(doc, "small", {}, node.kind),
          node.label,
        );
        button.addEventListener("click", () => {
          selected = node.id;
          draw();
        });
        return button;
      }),
    );
    if (
      focus?.startsWith("knowledge-node:") ||
      focus?.startsWith("knowledge-list:")
    )
      [
        ...Array.from(canvas.querySelectorAll("[data-focus-key]")),
        ...Array.from(list.querySelectorAll("[data-focus-key]")),
      ]
        .find((element) => element.getAttribute("data-focus-key") === focus)
        ?.focus({ preventScroll: true });
  };
  search.addEventListener("input", () => {
    view.query = search.value ?? "";
    draw();
  });
  filter.addEventListener("change", () => {
    view.kind = filter.value ?? "all";
    draw();
  });
  const refresh = h(
    doc,
    "button",
    { type: "button", "data-focus-key": "knowledge-refresh" },
    "Refresh",
  );
  refresh.addEventListener("click", () => state.onRefresh?.());
  draw();
  return h(
    doc,
    "main",
    {
      class: "main knowledge-main",
      "data-scroll-key": "knowledge",
      "aria-busy": view.pendingTaskId ? "true" : "false",
    },
    h(
      doc,
      "header",
      { class: "knowledge-heading" },
      h(doc, "p", { class: "knowledge-breadcrumb" }, "Workspace / Knowledge"),
      h(
        doc,
        "h1",
        { "data-focus-key": "heading", tabindex: "-1" },
        "Knowledge graph",
      ),
      h(
        doc,
        "p",
        { class: "muted" },
        "Explore saved memories, code, and the evidence connecting them.",
      ),
    ),
    h(
      doc,
      "div",
      { class: "knowledge-toolbar" },
      selectTask(doc, state),
      search,
      filter,
      refresh,
    ),
    h(
      doc,
      "p",
      { class: "source-note" },
      view.pendingTaskId
        ? "Waiting for the selected session’s knowledge."
        : `Code graph: ${map?.graph.state.replaceAll("_", " ") ?? "unavailable"} · Memory: ${map?.memory ? `frozen at launch revision ${map.memory.revision}` : "not loaded at launch"}${map?.graph.truncated ? " · graph is bounded; search applies to loaded nodes" : ""}${map?.memory?.omitted_entries ? ` · ${map.memory.omitted_entries} memory entries omitted at launch` : ""}. This is a read-only view; a graph is not a memory writer.`,
    ),
    state.eventsError
      ? h(doc, "p", { role: "alert" }, state.eventsError)
      : null,
    view.pendingTaskId
      ? h(doc, "p", { role: "status" }, "Loading selected session…")
      : data.nodes.length
        ? h(
            doc,
            "div",
            {},
            h(doc, "div", { class: "knowledge-statusbar" }, summary, controls),
            h(
              doc,
              "div",
              { class: "knowledge-layout surface-card" },
              canvas,
              inspector,
            ),
            list,
          )
        : h(
            doc,
            "section",
            { class: "knowledge-empty", "data-knowledge-empty": "true" },
            h(doc, "h2", {}, "Knowledge starts with real work."),
            h(
              doc,
              "p",
              { class: "muted" },
              "Select a session launched with read access and saved memory, or ask MARS to build its code graph. Unbuilt and stale graphs are never replaced with sample nodes.",
            ),
          ),
  );
}
