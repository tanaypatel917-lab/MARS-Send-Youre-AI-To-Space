import { expect, test } from "bun:test";
import { createController } from "../src/renderer/controller";
import { knowledgeData, renderKnowledge } from "../src/renderer/knowledge-view";
import { renderShell, type ShellState } from "../src/renderer/view";
import { bridgeFailure, type ShellBridge } from "../src/shared/methods";
import { findAll, MiniDocument, type MiniElement, serialize } from "./mini-dom";
import { fakeBridge, loadFixtureData } from "./test-utils";

function find(root: MiniElement, attr: string, value: string): MiniElement {
  const element = findAll(root, (node) => node.getAttribute(attr) === value)[0];
  if (!element) throw new Error(`Missing ${attr}=${value}`);
  return element;
}

async function populated(): Promise<ShellState> {
  const data = await loadFixtureData();
  const task = data.tasks[0];
  if (!task) throw new Error("Missing fixture task");
  return {
    tasks: data.tasks,
    selectedTask: {
      ...task,
      context_map: {
        memory: {
          revision: 3,
          omitted_entries: 1,
          text: JSON.stringify([
            {
              entry_id: "m1",
              fact: "Run the protected checks",
              target: "project",
              source_event_ids: ["event-1"],
            },
          ]),
        },
        graph: {
          state: "ready",
          revision: "r1",
          truncated: false,
          nodes: [
            {
              id: "a",
              label: "<img src=x onerror=alert(1)>",
              kind: "file",
              source_file: "src/a.ts",
            },
            {
              id: "b",
              label: "verify",
              kind: "symbol",
              source_file: "src/b.ts",
            },
          ],
          edges: [
            {
              source: "a",
              target: "b",
              relation: "calls",
              confidence: "INFERRED",
            },
          ],
        },
      },
    },
    knowledge: { query: "", kind: "all" },
    events: [],
    artifacts: [],
  };
}

test("no source data, stale graphs, and older hosts never create sample nodes", async () => {
  const doc = new MiniDocument();
  const empty: ShellState = { tasks: [], events: [], artifacts: [] };
  const view = renderKnowledge(doc, empty) as MiniElement;
  expect(view.textContent).toContain("Knowledge starts with real work");
  expect(findAll(view, (node) => node.tagName === "SVG")).toHaveLength(0);
  expect(
    find(view, "aria-label", "Knowledge session").attributes.has("disabled"),
  ).toBe(true);
  const state = await populated();
  if (!state.selectedTask?.context_map) throw new Error("Missing map");
  state.selectedTask.context_map.graph.state = "stale";
  const projected = knowledgeData(state);
  expect(projected.nodes.map((node) => node.kind)).toEqual([
    "memory",
    "source",
  ]);
  expect(projected.edges.map((edge) => edge.relation)).toEqual([
    "source evidence",
  ]);
  delete state.selectedTask.context_map;
  expect(knowledgeData(state)).toEqual({ nodes: [], edges: [] });
});

test("real code edges and memory provenance remain distinct and render as text", async () => {
  const state = await populated();
  const graph = knowledgeData(state);
  expect(graph.nodes).toHaveLength(4);
  expect(graph.edges).toEqual([
    {
      source: "code:a",
      target: "code:b",
      relation: "calls",
      confidence: "INFERRED",
    },
    {
      source: "event:event-1",
      target: "memory:m1",
      relation: "source evidence",
      confidence: "EXTRACTED",
    },
  ]);
  const doc = new MiniDocument();
  const view = renderKnowledge(doc, state) as MiniElement;
  expect(serialize(view)).toContain("&lt;img src=x onerror=alert(1)&gt;");
  expect(findAll(view, (node) => node.tagName === "IMG")).toHaveLength(0);
  expect(view.textContent).toContain("frozen at launch revision 3");
  expect(view.textContent).toContain("1 memory entries omitted");
});

test("search, type filtering, selection, relationships and zoom work without losing state", async () => {
  const state = await populated();
  const doc = new MiniDocument();
  const view = renderKnowledge(doc, state) as MiniElement;
  doc.root.append(view);
  find(view, "data-knowledge-list-node", "code:b").click();
  expect(state.knowledge?.selectedId).toBe("code:b");
  expect(find(view, "aria-label", "Knowledge details").textContent).toContain(
    "src/b.ts",
  );
  const initialBox = findAll(
    view,
    (node) => node.tagName === "SVG",
  )[0]?.getAttribute("viewBox");
  find(view, "aria-label", "Zoom in").click();
  expect(
    findAll(view, (node) => node.tagName === "SVG")[0]?.getAttribute("viewBox"),
  ).not.toBe(initialBox);
  const search = find(view, "aria-label", "Search knowledge graph");
  search.value = "protected";
  search.dispatch("input");
  expect(
    findAll(view, (node) => node.getAttribute("data-knowledge-node") !== null),
  ).toHaveLength(1);
  expect(state.knowledge?.query).toBe("protected");
  const refreshed = renderKnowledge(doc, state) as MiniElement;
  expect(find(refreshed, "aria-label", "Search knowledge graph").value).toBe(
    "protected",
  );
  search.value = "";
  search.dispatch("input");
  const type = find(view, "aria-label", "Knowledge type");
  type.value = "symbol";
  type.dispatch("change");
  expect(
    findAll(view, (node) => node.getAttribute("data-knowledge-node") !== null),
  ).toHaveLength(1);
  search.value = "no-matches";
  search.dispatch("input");
  expect(view.textContent).toContain("No matching knowledge");
});

test("knowledge navigation and session selection stay in the knowledge section", async () => {
  const data = await loadFixtureData();
  const doc = new MiniDocument();
  const controller = createController(fakeBridge(data), doc, doc.root);
  await controller.load();
  find(doc.root, "data-page", "knowledge").click();
  const select = find(doc.root, "aria-label", "Knowledge session");
  const next = data.tasks.find((task) => task.task_id !== select.value);
  if (!next) throw new Error("Expected another fixture session");
  select.value = next.task_id;
  select.dispatch("change");
  expect(doc.root.textContent).toContain("Loading selected session…");
  expect(find(doc.root, "aria-label", "Knowledge session").value).toBe(
    next.task_id,
  );
  expect(findAll(doc.root, (node) => node.tagName === "SVG")).toHaveLength(0);
  await controller.settled();
  expect(doc.root.textContent).not.toContain("Loading selected session…");
  expect(
    find(doc.root, "data-page", "knowledge").getAttribute("aria-pressed"),
  ).toBe("true");
  expect(find(doc.root, "aria-label", "Knowledge session").value).toBe(
    next.task_id,
  );
  controller.dispose();
  const shell = renderShell(doc, {
    tasks: [],
    events: [],
    artifacts: [],
    page: "knowledge",
    inspectorOpen: true,
  }) as MiniElement;
  expect(shell.getAttribute("class")).toContain("inspector-hidden");
});

test("pending session selection immediately hides the previous graph and memory provenance", async () => {
  const state = await populated();
  state.knowledge = {
    query: "",
    kind: "all",
    pendingTaskId: "another-session",
  };
  expect(knowledgeData(state)).toEqual({ nodes: [], edges: [] });
  const doc = new MiniDocument();
  const view = renderKnowledge(doc, state) as MiniElement;
  expect(view.getAttribute("aria-busy")).toBe("true");
  expect(view.textContent).toContain("Loading selected session…");
  expect(view.textContent).not.toContain("Run the protected checks");
  expect(view.textContent).not.toContain("frozen at launch revision");
  expect(findAll(view, (node) => node.tagName === "SVG")).toHaveLength(0);
});

test("Knowledge keeps older workbenches usable without a context projection", async () => {
  const delegate = fakeBridge(await loadFixtureData());
  const attempts: Parameters<ShellBridge["tasks.inspect"]>[0][] = [];
  const bridge: ShellBridge = {
    ...delegate,
    "tasks.inspect": async (params) => {
      attempts.push(params);
      return params.include_context_map
        ? bridgeFailure("protocol")
        : delegate["tasks.inspect"](params);
    },
  };
  const doc = new MiniDocument();
  const controller = createController(bridge, doc, doc.root);
  try {
    await controller.load();
    find(doc.root, "data-page", "knowledge").click();
    const select = find(doc.root, "aria-label", "Knowledge session");
    select.value = "fixture-pending";
    select.dispatch("change");
    await controller.settled();
    expect(
      attempts.filter(({ task_id }) => task_id === "fixture-pending"),
    ).toEqual([
      { task_id: "fixture-pending", include_context_map: true },
      { task_id: "fixture-pending" },
    ]);
    expect(doc.root.textContent).not.toContain("invalid response");
    expect(findAll(doc.root, (node) => node.tagName === "SVG")).toHaveLength(0);
  } finally {
    controller.dispose();
  }
});
