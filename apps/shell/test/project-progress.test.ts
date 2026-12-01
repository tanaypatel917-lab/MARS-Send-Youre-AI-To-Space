import { expect, test } from "bun:test";
import type { Task } from "@mars/contracts";
import type { AssistantViewState } from "../src/renderer/assistant-view";
import { createController } from "../src/renderer/controller";
import { renderProjectProgress } from "../src/renderer/project-progress-view";
import { renderShell } from "../src/renderer/view";
import { findAll, MiniDocument, type MiniElement, serialize } from "./mini-dom";
import { fakeBridge, loadFixtureData } from "./test-utils";

const assistant: AssistantViewState = {
  activeId: "new",
  sessions: [],
  draft: "",
  configured: false,
  consent: false,
  busy: false,
  loading: false,
};

async function tasksWithStatuses(statuses: Task["status"][]): Promise<Task[]> {
  const fixture = (await loadFixtureData()).tasks[0];
  if (!fixture) throw new Error("Task fixture missing.");
  return statuses.map((status, index) => ({
    ...fixture,
    task_id: `progress-${index}`,
    status,
  }));
}

test("progress counts every task status, without treating cancelled or failed as completed", async () => {
  const doc = new MiniDocument();
  const statuses: Task["status"][] = [
    "completed",
    "completed",
    "running",
    "pending",
    "paused",
    "failed",
    "cancelled",
    "cancelled",
  ];
  const view = renderProjectProgress(doc, {
    tasks: await tasksWithStatuses(statuses),
    available: true,
    workspaceLabel: "My project",
  }) as MiniElement;
  expect(view.textContent).toContain("25%");
  expect(view.textContent).toContain("2 of 8 tasks completed");
  const meters = findAll(view, (el) => el.tagName === "METER");
  expect(meters.map((el) => el.getAttribute("value"))).toEqual([
    "2",
    "2",
    "1",
    "1",
    "1",
    "1",
    "2",
  ]);
  expect(meters.every((el) => el.getAttribute("max") === "8")).toBe(true);
  expect(meters.every((el) => el.getAttribute("aria-label"))).toBe(true);
});

test("empty and unavailable graphs contain no fabricated activity, counts, or percentages", async () => {
  const doc = new MiniDocument();
  for (const available of [true, false]) {
    const view = renderProjectProgress(doc, {
      // A failed refresh must not display the previous snapshot as current.
      tasks: available ? [] : await tasksWithStatuses(["completed"]),
      available,
    }) as MiniElement;
    expect(view.getAttribute("data-project-progress")).toBe(
      available ? "empty" : "unavailable",
    );
    expect(findAll(view, (el) => el.tagName === "METER")).toHaveLength(0);
    expect(view.textContent).not.toContain("%");
    expect(view.textContent).not.toContain("0 of 0");
    expect(view.textContent).toContain(
      available ? "when this project has tasks" : "Connect a workbench",
    );
  }
});

test("real zero completion and full completion remain distinct from an empty graph", async () => {
  for (const [status, expected] of [
    ["running", "0%"],
    ["completed", "100%"],
  ] as const) {
    const view = renderProjectProgress(new MiniDocument(), {
      tasks: await tasksWithStatuses([status]),
      available: true,
    }) as MiniElement;
    expect(view.getAttribute("data-project-progress")).toBe("ready");
    expect(view.textContent).toContain(expected);
  }
});

test("home graphs follow the welcome, open real tasks, and stay out of active conversations", async () => {
  const fixture = await loadFixtureData();
  const pages: string[] = [];
  const state = {
    page: "chat" as const,
    assistant,
    describe: fixture.describe,
    tasks: fixture.tasks,
    events: [],
    artifacts: [],
    onPage: (page: string) => pages.push(page),
  };
  const view = renderShell(new MiniDocument(), state) as MiniElement;
  const html = serialize(view);
  expect(html.indexOf('class="assistant-welcome"')).toBeLessThan(
    html.indexOf('class="project-progress"'),
  );
  const open = findAll(
    view,
    (el) => el.getAttribute("data-focus-key") === "project-progress-tasks",
  )[0];
  expect(open).toBeDefined();
  open?.click();
  expect(pages).toEqual(["tasks"]);

  const active = renderShell(new MiniDocument(), {
    ...state,
    assistant: {
      ...assistant,
      sessions: [
        {
          id: "new",
          title: "A conversation",
          messages: [{ role: "user" as const, content: "Hello" }],
        },
      ],
    },
  }) as MiniElement;
  expect(serialize(active)).not.toContain('class="project-progress"');
  expect(active.textContent).toContain("Hello");
});

test("workspace names stay inert and workbench errors hide stale progress", async () => {
  const fixture = await loadFixtureData();
  const view = renderShell(new MiniDocument(), {
    page: "chat",
    assistant,
    describe: {
      ...fixture.describe,
      workspaceLabel: '<img src=x onerror="alert(1)">',
    },
    tasks: await tasksWithStatuses(["completed"]),
    events: [],
    artifacts: [],
    error: "Workbench disconnected",
  }) as MiniElement;
  const html = serialize(view);
  expect(html).toContain('data-project-progress="unavailable"');
  expect(html).toContain("&lt;img");
  expect(findAll(view, (el) => el.tagName === "IMG")).toHaveLength(0);
  expect(html).not.toContain("100%");
});

test("idle home detects disconnects and reconnects automatically, including projects with no tasks", async () => {
  for (const empty of [false, true]) {
    const data = await loadFixtureData();
    data.tasks = empty
      ? []
      : data.tasks.map((task) => ({ ...task, status: "completed" }));
    const base = fakeBridge(data);
    const doc = new MiniDocument();
    let offline = false;
    let tick: (() => void) | undefined;
    let delay: number | undefined;
    let inspections = 0;
    let assistantLoads = 0;
    const controller = createController(
      {
        ...base,
        "workbench.describe": async (params) => {
          if (offline) throw new Error("Workbench disconnected");
          return base["workbench.describe"](params);
        },
        "tasks.inspect": async (params) => {
          inspections++;
          return base["tasks.inspect"](params);
        },
      },
      doc,
      doc.root,
      undefined,
      {
        request: async () => {
          assistantLoads++;
          return {
            ok: true,
            workspace: "progress-test",
            sessions: [],
            configured: false,
            canConfigure: false,
          };
        },
      },
      undefined,
      (callback, ms) => {
        tick = callback;
        delay = ms;
        return () => {
          tick = undefined;
          delay = undefined;
        };
      },
    );
    await controller.load();
    const initialDelay = delay;
    expect(initialDelay).toBe(2000);
    const initialInspections = inspections;
    const initialAssistantLoads = assistantLoads;
    const graphs = () =>
      findAll(
        doc.root,
        (el) => el.getAttribute("data-project-progress") !== null,
      )[0];
    const homePane = () =>
      findAll(
        doc.root,
        (el) => el.getAttribute("data-panel") === "assistant",
      )[0];
    const draft = () =>
      findAll(
        doc.root,
        (el) => el.getAttribute("data-focus-key") === "assistant-input",
      )[0];
    const pane = homePane();
    const input = draft();
    if (!pane || !input) throw new Error("Expected home and chat composer.");
    pane.scrollTop = 180;
    if (!tick) throw new Error("Expected an automatic home refresh");
    tick();
    await controller.settled();
    expect(homePane()?.scrollTop).toBe(180);
    const currentInput = draft();
    if (!currentInput) throw new Error("Expected chat composer after refresh.");
    currentInput.focus();
    currentInput.value = "Keep this unsent draft";
    currentInput.dispatch("input");
    currentInput.setSelectionRange(3, 9, "backward");
    const poll = async () => {
      if (!tick) throw new Error("Expected an automatic home refresh");
      tick();
      await controller.settled();
      expect(homePane()?.scrollTop).toBe(180);
      expect(draft()?.value).toBe("Keep this unsent draft");
      expect(doc.activeElement).toBe(draft() ?? null);
      expect(draft()?.selectionStart).toBe(3);
      expect(draft()?.selectionEnd).toBe(9);
      expect(draft()?.selectionDirection).toBe("backward");
    };

    offline = true;
    await poll();
    expect(graphs()?.getAttribute("data-project-progress")).toBe("unavailable");
    expect(doc.root.textContent).toContain("Workbench offline");
    expect(findAll(doc.root, (el) => el.tagName === "METER")).toHaveLength(0);
    expect(delay).toBe(4000);
    await poll();
    expect(delay).toBe(8000);

    offline = false;
    await poll();
    expect(graphs()?.getAttribute("data-project-progress")).toBe(
      empty ? "empty" : "ready",
    );
    expect(doc.root.textContent).toContain("Workbench online");
    expect(delay).toBe(initialDelay);
    expect(inspections).toBe(initialInspections);
    expect(assistantLoads).toBe(initialAssistantLoads);

    // Polling resumes when returning home, even with no running task.
    findAll(
      doc.root,
      (el) => el.getAttribute("data-page") === "tasks",
    )[0]?.click();
    expect(tick).toBeUndefined();
    findAll(
      doc.root,
      (el) => el.getAttribute("data-page") === "chat",
    )[0]?.click();
    expect(delay).toBe(initialDelay);
    controller.dispose();
    expect(tick).toBeUndefined();
  }
});

test("the first task discovered by home polling opens without a manual refresh", async () => {
  for (const initiallyOffline of [false, true]) {
    const data = await loadFixtureData();
    const fixture = data.tasks[0];
    if (!fixture) throw new Error("Task fixture missing.");
    const first = { ...fixture, status: "completed" as const };
    data.tasks = [];
    const base = fakeBridge(data);
    const doc = new MiniDocument();
    let offline = initiallyOffline;
    let tick: (() => void) | undefined;
    let inspections = 0;
    const controller = createController(
      {
        ...base,
        "workbench.describe": async (params) => {
          if (offline) throw new Error("Workbench disconnected");
          return base["workbench.describe"](params);
        },
        "tasks.inspect": async (params) => {
          inspections++;
          return base["tasks.inspect"](params);
        },
      },
      doc,
      doc.root,
      undefined,
      {
        request: async () => ({
          ok: true,
          workspace: "progress-test",
          sessions: [],
          configured: false,
          canConfigure: false,
        }),
      },
      undefined,
      (callback) => {
        tick = callback;
        return () => {
          tick = undefined;
        };
      },
    );
    await controller.load();
    offline = false;
    data.tasks = [first];
    expect(tick).toBeDefined();
    tick?.();
    await controller.settled();
    expect(doc.root.textContent).toContain("100%");
    expect(inspections).toBe(0);
    findAll(
      doc.root,
      (el) => el.getAttribute("data-focus-key") === "project-progress-tasks",
    )[0]?.click();
    findAll(
      doc.root,
      (el) => el.getAttribute("data-task-id") === first.task_id,
    )[0]?.click();
    await controller.settled();
    expect(inspections).toBe(1);
    expect(
      findAll(
        doc.root,
        (el) => el.getAttribute("data-task-id") === first.task_id,
      )[0]?.getAttribute("aria-pressed"),
    ).toBe("true");
    controller.dispose();
  }
});

test("active chat keeps its distinct inner transcript scroll on a composer rerender", async () => {
  const doc = new MiniDocument();
  const controller = createController(
    fakeBridge(await loadFixtureData()),
    doc,
    doc.root,
    undefined,
    {
      request: async () => ({
        ok: true,
        workspace: "progress-test",
        sessions: [
          {
            id: "saved",
            title: "Saved conversation",
            messages: [{ role: "user", content: "Earlier message" }],
          },
        ],
        configured: true,
        canConfigure: false,
      }),
    },
  );
  await controller.load();
  const transcript = () =>
    findAll(
      doc.root,
      (el) => el.getAttribute("class") === "assistant-scroll",
    )[0];
  const pane = transcript();
  if (!pane) throw new Error("Expected saved chat transcript.");
  pane.scrollTop = 240;
  const consent = findAll(
    doc.root,
    (el) => el.getAttribute("data-focus-key") === "chat-consent",
  )[0];
  if (!consent) throw new Error("Expected chat consent control.");
  consent.checked = true;
  consent.dispatch("change");
  expect(transcript()?.scrollTop).toBe(240);
  expect(serialize(doc.root)).not.toContain('class="project-progress"');
  controller.dispose();
});
