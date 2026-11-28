import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createIdeController } from "../src/renderer/ide-controller";
import type { IdeApi, IdeRequest, IdeResult } from "../src/shared/ide";
import { findAll, MiniDocument, type MiniElement } from "./mini-dom";

const tick = () => Bun.sleep(10);
function fixture(storage?: {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}) {
  let project = "a".repeat(64),
    available = true;
  const files = new Map([
    ["src/main.ts", "const value = 1;\r\n"],
    ["README.md", "# Project\n"],
  ]);
  const requests: IdeRequest[] = [];
  const api: IdeApi = {
    async call(request): Promise<IdeResult> {
      requests.push(request);
      if (!available) return { ok: false, error: "Workspace unavailable." };
      if (request.action === "workspace")
        return {
          ok: true,
          kind: "workspace",
          workspace: { id: project, label: project[0] ?? "Project" },
        };
      if (request.action === "list")
        return {
          ok: true,
          kind: "list",
          capped: false,
          entries: request.path
            ? [{ path: "src/main.ts", name: "main.ts", directory: false }]
            : [
                { path: "src", name: "src", directory: true },
                { path: "README.md", name: "README.md", directory: false },
              ],
        };
      if (request.action === "read")
        return {
          ok: true,
          kind: "file",
          file: {
            path: request.path,
            text: files.get(request.path) ?? "",
            hash: createHash("sha256")
              .update(files.get(request.path) ?? "")
              .digest("hex"),
          },
        };
      if (request.action === "save") {
        files.set(request.path, request.text);
        return {
          ok: true,
          kind: "file",
          file: {
            path: request.path,
            text: request.text,
            hash: "b".repeat(64),
          },
        };
      }
      return { ok: true, kind: "done" };
    },
  };
  const doc = new MiniDocument(),
    values = new Map<string, string>(),
    controller = createIdeController(
      doc,
      api,
      storage ?? {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
        removeItem: (key) => {
          values.delete(key);
        },
      },
    );
  doc.root.append(controller.element);
  const key = (name: string): MiniElement => {
    const element = findAll(
      doc.root,
      (element) => element.getAttribute("data-focus-key") === `ide-${name}`,
    )[0];
    if (!element) throw Error(`Missing ${name}`);
    return element;
  };
  const edit = (text: string) => {
    const input = key("editor");
    input.value = text;
    input.dispatch("input");
  };
  const open = async () => {
    await controller.load();
    key("file-src").click();
    await tick();
    key("file-src/main.ts").click();
    await tick();
    key("control").click();
  };
  return {
    controller,
    api,
    doc,
    files,
    requests,
    key,
    edit,
    open,
    available: (value: boolean) => {
      available = value;
    },
    project: (value: string) => {
      project = value;
    },
  };
}

test("save preserves CRLF and native editor identity; tab switches retain buffers and undo nodes", async () => {
  const f = fixture();
  try {
    await f.open();
    const editor = f.key("editor");
    expect(editor.value).toBe("const value = 1;\n");
    f.edit("const value = 2;\n");
    f.key("save").click();
    await tick();
    expect(f.files.get("src/main.ts")).toBe("const value = 2;\r\n");
    expect(f.key("editor")).toBe(editor);
    f.edit("unsaved\n");
    f.key("file-README.md").click();
    await tick();
    f.key("tab-src/main.ts").click();
    expect(f.key("editor")).toBe(editor);
    expect(editor.value).toBe("unsaved\n");
    f.key("close-src/main.ts").click();
    f.key("keep").click();
    expect(f.key("editor")).toBe(editor);
  } finally {
    f.controller.dispose();
  }
});

test("unavailable/switching projects cannot discard drafts; reopening restores only that project's buffers", async () => {
  const f = fixture();
  try {
    await f.open();
    f.edit("my draft\n");
    f.available(false);
    await f.controller.load();
    expect(f.key("editor").value).toBe("my draft\n");
    expect(f.key("editor").getAttribute("readonly")).toBe("");
    f.available(true);
    f.project("c".repeat(64));
    await f.controller.load();
    expect(
      findAll(
        f.doc.root,
        (element) => element.getAttribute("data-focus-key") === "ide-editor",
      ),
    ).toHaveLength(0);
    f.project("a".repeat(64));
    await f.controller.load();
    expect(f.key("editor").value).toBe("my draft\n");
  } finally {
    f.controller.dispose();
  }
});

test("refresh reloads expanded folders and clean disk contents but retains dirty buffers", async () => {
  const f = fixture();
  try {
    await f.open();
    f.files.set("src/main.ts", "external update\r\n");
    await f.controller.load();
    expect(f.key("editor").value).toBe("external update\n");
    expect(
      f.requests.filter(
        (request) => request.action === "list" && request.path === "src",
      ).length,
    ).toBeGreaterThan(1);
    f.edit("keep this draft\n");
    f.files.set("src/main.ts", "second disk update\n");
    await f.controller.load();
    expect(f.key("editor").value).toBe("keep this draft\n");
    expect(f.doc.root.textContent).toContain("unsaved buffer was retained");
  } finally {
    f.controller.dispose();
  }
});

test("renderer reload recovers unsaved tabs from window session storage", async () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const f = fixture(storage);
  await f.open();
  f.edit("draft surviving native project reload\n");
  f.controller.dispose();
  const next = createIdeController(f.doc, f.api, storage);
  f.doc.root.replaceChildren(next.element);
  try {
    await next.load();
    expect(f.key("editor").value).toBe(
      "draft surviving native project reload\n",
    );
    expect(f.doc.root.textContent).toContain("Recovered unsaved edits");
    f.key("close-src/main.ts").click();
    f.key("discard").click();
    expect(values.size).toBe(0);
  } finally {
    next.dispose();
  }
});

test("menu undo and redo survive Save and tab reparenting without changing saved disk bytes", async () => {
  const f = fixture();
  const command = (detail: string) =>
    (f.controller.element as MiniElement).dispatch("mars-ide-edit", { detail });
  try {
    await f.open();
    f.edit("const value = 2;\n");
    f.key("save").click();
    await tick();
    command("undo");
    expect(f.key("editor").value).toBe("const value = 1;\n");
    expect(f.files.get("src/main.ts")).toBe("const value = 2;\r\n");
    expect(f.key("tab-src/main.ts").textContent).toContain("●");
    command("redo");
    expect(f.key("editor").value).toBe("const value = 2;\n");
    f.edit("const value = 3;\n");
    f.key("file-README.md").click();
    await tick();
    f.key("tab-src/main.ts").click();
    command("undo");
    expect(f.key("editor").value).toBe("const value = 2;\n");
    command("redo");
    expect(f.key("editor").value).toBe("const value = 3;\n");
    f.key("control").click();
    command("undo");
    expect(f.key("editor").value).toBe("const value = 3;\n");
  } finally {
    f.controller.dispose();
  }
});

test("IME candidates form one committed undo step; a one-character paste is separate from typing", async () => {
  const f = fixture();
  const command = () =>
    (f.controller.element as MiniElement).dispatch("mars-ide-edit", {
      detail: "undo",
    });
  try {
    await f.open();
    let input = f.key("editor");
    input.dispatch("compositionstart");
    input.value = "candidate";
    input.dispatch("input", {
      isComposing: true,
      inputType: "insertCompositionText",
    });
    input.value = "世界";
    input.dispatch("input", {
      isComposing: true,
      inputType: "insertCompositionText",
    });
    input.dispatch("compositionend");
    command();
    expect(f.key("editor").value).toBe("const value = 1;\n");
    input = f.key("editor");
    input.value = "const value = 1;\nx";
    input.dispatch("input", { inputType: "insertFromPaste" });
    input.value += "y";
    input.dispatch("input", { inputType: "insertText" });
    command();
    expect(f.key("editor").value).toBe("const value = 1;\nx");
    command();
    expect(f.key("editor").value).toBe("const value = 1;\n");
  } finally {
    f.controller.dispose();
  }
});
