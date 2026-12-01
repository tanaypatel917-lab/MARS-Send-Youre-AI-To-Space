import { expect, test } from "bun:test";
import { createController } from "../src/renderer/controller";
import { h } from "../src/renderer/dom";
import { renderShell, type ShellState } from "../src/renderer/view";
import { findAll, MiniDocument, type MiniElement } from "./mini-dom";
import { fakeBridge, loadFixtureData } from "./test-utils";

const hasClass = (el: MiniElement, cls: string) =>
  (el.getAttribute("class") ?? "").split(" ").includes(cls);

test("shell navigation preserves the chat draft and selects real session views", async () => {
  const doc = new MiniDocument();
  const ctl = createController(
    fakeBridge(await loadFixtureData()),
    doc,
    doc.root,
    undefined,
    {
      request: async () => ({
        ok: true,
        configured: false,
        canConfigure: true,
        sessions: [],
        workspace: "a".repeat(64),
      }),
    },
  );
  try {
    await ctl.load();
    const key = (id: string) =>
      findAll(doc.root, (el) => el.getAttribute("data-focus-key") === id)[0];
    const input = key("assistant-input");
    if (!input) throw new Error("Expected the real chat composer.");
    input.value = "Keep this unsent idea";
    input.dispatch("input");
    const breadcrumb = () =>
      findAll(
        doc.root,
        (el) => el.getAttribute("aria-label") === "Current workspace view",
      )[0]?.textContent;
    key("nav-ide")?.click();
    expect(doc.root.textContent).toContain("No project editor connected");
    expect(key("nav-ide")?.getAttribute("aria-pressed")).toBe("true");
    expect(breadcrumb()).toContain("Editor");
    expect(
      findAll(
        doc.root,
        (el) =>
          el.getAttribute("data-task-id") !== null && el.tagName === "BUTTON",
      ),
    ).toHaveLength(0);
    key("nav-tasks")?.click();
    expect(key("nav-tasks")?.textContent).toBe("Sessions");
    expect(doc.root.textContent).not.toContain("No project editor connected");
    key("nav-knowledge")?.click();
    expect(breadcrumb()).toContain("Knowledge");
    key("nav-chat")?.click();
    expect(key("assistant-input")?.value).toBe("Keep this unsent idea");
    expect(key("nav-chat")?.getAttribute("aria-pressed")).toBe("true");
    ctl.openSample();
    expect(breadcrumb()).toContain("Sample run");
  } finally {
    ctl.dispose();
  }
});

test("IDE integration has a shell slot without a placeholder project or tool history", () => {
  const doc = new MiniDocument();
  const state = {
    page: "ide",
    tasks: [],
    events: [],
    artifacts: [],
    renderIde: () =>
      h(doc, "main", { "data-panel": "real-ide" }, "Connected project"),
  } satisfies ShellState;
  const root = renderShell(doc, state) as MiniElement;
  expect(
    findAll(root, (el) => el.getAttribute("data-panel") === "real-ide"),
  ).toHaveLength(1);
  expect(root.textContent).not.toContain("No project editor connected");
});

test("persistent shell chrome renders workspace labels as text and reports disconnects", async () => {
  const data = await loadFixtureData();
  const doc = new MiniDocument();
  const state = {
    page: "tasks",
    tasks: [],
    events: [],
    artifacts: [],
    assistant: {
      sessions: [],
      activeId: "",
      draft: "",
      configured: false,
      consent: false,
      busy: false,
      loading: false,
    },
    describe: { ...data.describe, workspaceLabel: "<img onerror=alert(1)>" },
    error: "Workbench unavailable",
  } satisfies ShellState;
  const root = renderShell(doc, state) as MiniElement;
  const status = findAll(root, (el) => hasClass(el, "workspace-connection"))[0];
  expect(status?.textContent).toBe("○ Offline");
  expect(
    findAll(root, (el) => hasClass(el, "status-bar"))[0]?.textContent,
  ).toContain("Workbench offline");
  expect(
    findAll(root, (el) => hasClass(el, "workspace-breadcrumb"))[0]?.textContent,
  ).toBe("<img onerror=alert(1)>");
  expect(findAll(root, (el) => el.tagName === "IMG")).toHaveLength(0);
  expect(
    findAll(root, (el) => el.getAttribute("role") === "alert").length,
  ).toBeGreaterThan(0);
});
