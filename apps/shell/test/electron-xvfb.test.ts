import { expect, test } from "bun:test";

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { serveWorkbench, WorkbenchError } from "@mars/workbench";
import shellManifest from "../package.json" with { type: "json" };
import { buildShell } from "../scripts/build";
import {
  canonicalPatchBytes,
  createFixtureOperations,
  type FixtureData,
  sha256Hex,
} from "../scripts/fixture-workbench";
import { buildLabel } from "../src/shared/build-info";
import { BRIDGE_METHODS } from "../src/shared/methods";
import { TEAM_CHAT_METHODS } from "../src/shared/team-chat";

const ELECTRON_BIN = decodeURIComponent(
  new URL("../node_modules/electron/dist/electron", import.meta.url).pathname,
);
const HAS_ELECTRON = existsSync(ELECTRON_BIN);
const HAS_XVFB = process.platform === "linux" && Bun.which("xvfb-run") !== null;
const CAN_RUN_ELECTRON_XVFB = HAS_ELECTRON && HAS_XVFB;
/** CI sets this so a missing Electron binary or Xvfb fails instead of skipping. */
const REQUIRE_ELECTRON_XVFB = process.env.MARS_REQUIRE_ELECTRON_XVFB === "1";
const PACKAGED_ELECTRON = process.env.MARS_PACKAGED_ELECTRON;
const REPO_ROOT = resolve(import.meta.dir, "../../..");

function stopXvfb(child: ReturnType<typeof spawn> | undefined) {
  if (child?.pid === undefined || child.exitCode !== null) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

test.skipIf(!CAN_RUN_ELECTRON_XVFB)(
  "Chromium welcome timeline covers the app and blocks input until reveal",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "mars-intro-"));
    try {
      const result = await Bun.build({
        entrypoints: [join(import.meta.dir, "fixtures/intro-lifecycle.ts")],
        outdir: dir,
        target: "browser",
      });
      if (!result.success) throw new Error(result.logs.join("\n"));
      await copyFile(
        new URL("../src/renderer/shell.css", import.meta.url),
        join(dir, "shell.css"),
      );
      await copyFile(
        new URL("../assets/CommitMono-Regular.woff2", import.meta.url),
        join(dir, "CommitMono-Regular.woff2"),
      );
      await writeFile(
        join(dir, "index.html"),
        `<!doctype html><link rel="stylesheet" href="./shell.css"><div id="app"><nav class="rail"><button class="brand-mark">M</button></nav><main class="main-pane"><button class="task">Start</button><textarea>my draft</textarea></main></div><script type="module" src="./intro-lifecycle.js"></script>`,
      );
      await writeFile(
        join(dir, "test.cjs"),
        `
      const {app,BrowserWindow}=require('electron');
      const timer=setTimeout(()=>app.exit(2),12000);
      app.whenReady().then(()=>{
        const w=new BrowserWindow({width:1280,height:840,webPreferences:{backgroundThrottling:false}});
        w.on('page-title-updated',(_,title)=>{
          if(title==='PASS'||title.startsWith('FAIL:')){console.log(title);clearTimeout(timer);app.exit(title==='PASS'?0:1);}
        });
        w.loadFile(require('node:path').join(__dirname,'index.html'));
      });
    `,
      );
      const proc = Bun.spawn(
        [
          "xvfb-run",
          "-a",
          ELECTRON_BIN,
          join(dir, "test.cjs"),
          "--disable-gpu",
        ],
        { env: { ...process.env, HOME: dir }, stdout: "pipe", stderr: "pipe" },
      );
      const [status, out, err] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      if (status !== 0) throw new Error(out + err);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  20000,
);

test.skipIf(!CAN_RUN_ELECTRON_XVFB)(
  "a crashed renderer recovers in the same window and a crash loop stops on a static page",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "mars-shell-crash-"));
    try {
      const dist = join(home, "dist");
      const entry = join(dist, "crash-renderer.cjs");
      await buildShell(dist);
      await copyFile(
        new URL("./fixtures/crash-renderer.cjs", import.meta.url),
        entry,
      );
      const child = Bun.spawn(
        ["xvfb-run", "-a", ELECTRON_BIN, entry, "--disable-gpu"],
        {
          env: {
            ...process.env,
            HOME: home,
            ELECTRON_ENABLE_LOGGING: "1",
            MARS_SHELL_CONNECTION: join(home, "not-connected"),
          },
          stderr: "pipe",
        },
      );
      const [exit, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ]);
      if (exit !== 0) throw new Error(`Electron exited ${exit}: ${stderr}`);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  30_000,
);

test.skipIf(!REQUIRE_ELECTRON_XVFB)(
  "Electron binary and xvfb-run are present when required",
  () => {
    expect({ electron: HAS_ELECTRON, xvfb: HAS_XVFB }).toEqual({
      electron: true,
      xvfb: true,
    });
  },
);

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("failed to allocate port")));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

interface CdpTarget {
  type?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

class CdpProtocolError extends Error {
  readonly code: number | undefined;

  constructor(error: { code?: number; message?: string }) {
    super(error.message ?? "CDP error");
    this.code = error.code;
  }
}

class CdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : "";
      const parsed = JSON.parse(raw) as {
        id?: number;
        result?: unknown;
        error?: { code?: number; message?: string };
      };
      if (typeof parsed.id !== "number") return;
      const entry = this.pending.get(parsed.id);
      if (!entry) return;
      this.pending.delete(parsed.id);
      if (parsed.error) entry.reject(new CdpProtocolError(parsed.error));
      else entry.resolve(parsed.result);
    });
    ws.addEventListener("close", () => {
      for (const entry of this.pending.values())
        entry.reject(new Error("CDP connection closed"));
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener(
        "error",
        () => reject(new Error("CDP WebSocket failed")),
        { once: true },
      );
    });
    return new CdpClient(ws);
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    const id = this.nextId++;
    const payload = JSON.stringify({ id, method, params });
    return await new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(payload);
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const response = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: {
        text?: string;
        exception?: { description?: string };
      };
    };
    if (response.exceptionDetails) {
      throw new Error(
        response.exceptionDetails.exception?.description ??
          response.exceptionDetails.text ??
          "Renderer evaluation threw an exception",
      );
    }
    return response.result?.value as T;
  }

  close(): void {
    this.ws.close();
  }
}

async function waitForPageTarget(
  port: number,
  timeoutMs = 15_000,
  targetType: "page" | "node" = "page",
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json`);
      if (response.ok) {
        const targets = (await response.json()) as CdpTarget[];
        const page = targets.find(
          (target) =>
            target.type === targetType &&
            (targetType === "node" ||
              target.url?.startsWith("mars-shell://app/")) &&
            typeof target.webSocketDebuggerUrl === "string",
        );
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // Retry until DevTools endpoint starts listening.
    }
    await Bun.sleep(150);
  }
  throw new Error(
    `Timed out waiting for mars-shell://app page on CDP port ${port}`,
  );
}

async function waitForCondition(
  cdp: Pick<CdpClient, "evaluate">,
  expression: string,
  description: string,
  timeoutMs = 10_000,
): Promise<void> {
  // The target can appear in /json before Chromium creates its main context.
  // Retry read-only probes, never actions like button clicks.
  const read = async <T>(probe: string): Promise<T | undefined> => {
    try {
      return await cdp.evaluate<T>(probe);
    } catch (error) {
      if (
        error instanceof CdpProtocolError &&
        error.code === -32000 &&
        error.message === "Cannot find default execution context"
      )
        return undefined;
      throw error;
    }
  };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const matched = await read<boolean>(expression);
    if (matched) return;
    await Bun.sleep(100);
  }
  const snapshot = await read<string>(
    "document.body ? document.body.textContent.slice(0, 800) : ''",
  );
  throw new Error(
    `Timed out waiting for ${description}. Body snapshot: ${snapshot ?? "(renderer context unavailable)"}`,
  );
}

test("readiness polling retries when CDP has not created the default context", async () => {
  let attempts = 0;
  await waitForCondition(
    {
      async evaluate<T>() {
        if (++attempts === 1)
          throw new CdpProtocolError({
            code: -32000,
            message: "Cannot find default execution context",
          });
        return true as T;
      },
    },
    "true",
    "the renderer",
  );
  expect(attempts).toBe(2);
});

test("readiness polling does not retry renderer exceptions", async () => {
  const exception = new Error("Cannot find default execution context");
  let attempts = 0;
  await expect(
    waitForCondition(
      {
        async evaluate() {
          attempts++;
          throw exception;
        },
      },
      "true",
      "the renderer",
    ),
  ).rejects.toBe(exception);
  expect(attempts).toBe(1);
});

test.skipIf(!PACKAGED_ELECTRON || process.platform !== "linux")(
  "installed MARS opens its own workbench and workspace mods without a connection file",
  async () => {
    if (!Bun.which("bwrap"))
      throw new Error("bubblewrap is required to hide the build checkout");
    const home = await mkdtemp(join(tmpdir(), "mars-installed-"));
    const children: ReturnType<typeof spawn>[] = [];
    const config = join(home, "config");
    let loadedAddon: string | undefined;
    const launch = async () => {
      const port = await freePort();
      const mainPort = await freePort();
      const child = spawn(
        "xvfb-run",
        [
          "-a",
          "bwrap",
          "--ro-bind",
          "/",
          "/",
          "--bind",
          "/tmp",
          "/tmp",
          "--dev-bind",
          "/dev",
          "/dev",
          "--proc",
          "/proc",
          "--tmpfs",
          REPO_ROOT,
          "--chdir",
          "/tmp",
          "--",
          PACKAGED_ELECTRON as string,
          `--inspect=${mainPort}`,
          `--remote-debugging-port=${port}`,
          "--disable-gpu",
        ],
        {
          detached: true,
          stdio: "ignore",
          env: {
            ...process.env,
            HOME: home,
            XDG_CONFIG_HOME: config,
            MARS_SHELL_CONNECTION: "",
            MARS_DESKTOP_TEAM_URL: "",
            MARS_DESKTOP_TEAM_TOKEN: "",
            MARS_DESKTOP_GRAPHIFY_WRAPPER: "",
          },
        },
      );
      children.push(child);
      const exited = new Promise<number | null>((resolve) =>
        child.once("exit", resolve),
      );
      const renderer = await CdpClient.connect(await waitForPageTarget(port));
      await waitForCondition(
        renderer,
        "!!window.marsIde && document.readyState === 'complete'",
        "packaged renderer to finish loading",
      );
      const main = await CdpClient.connect(
        await waitForPageTarget(mainPort, 15_000, "node"),
      );
      try {
        const native = await main.evaluate<{
          path: string | null;
          resourcesPath: string;
        }>(`(() => {
          const fs = process.getBuiltinModule("fs");
          const entry = fs.readFileSync("/proc/self/maps", "utf8")
            .split("\\n")
            .find((line) => line.includes("pi_natives.") && line.includes(".node"));
          return {
            path: entry ? entry.slice(entry.indexOf("/")) : null,
            resourcesPath: process.resourcesPath,
          };
        })()`);
        const nativePath = native.path ?? "";
        expect(nativePath).toContain(
          `${native.resourcesPath}/workbench/node_modules/.bun/`,
        );
        expect(nativePath).toMatch(
          /pi_natives\.linux-(?:x64|arm64)(?:-(?:baseline|modern))?\.node/,
        );
        if (loadedAddon !== nativePath) {
          loadedAddon = nativePath;
          console.log(`Installed MARS loaded ${loadedAddon}`);
        }
        await main.evaluate(`const dialog = process.getBuiltinModule("module").createRequire(process.resourcesPath+"/app/main.cjs")("electron").dialog;
          const show = dialog.showMessageBox;
          dialog.showMessageBox = (...args) => args.at(-1)?.detail?.startsWith("Git status and diff")
            ? Promise.resolve({ response: 1, checkboxChecked: false }) : show(...args);
          undefined`);
      } finally {
        main.close();
      }
      return { renderer, exited };
    };
    const quit = async (
      renderer: CdpClient,
      exited: Promise<number | null>,
    ) => {
      void renderer.send("Browser.close").catch(() => {});
      expect(
        await Promise.race([exited, Bun.sleep(10_000).then(() => "timeout")]),
      ).toBe(0);
      renderer.close();
    };
    let cdp: CdpClient | undefined;
    try {
      const first = await launch();
      cdp = first.renderer;
      await waitForCondition(
        cdp,
        "document.querySelector('.sidebar-footer')?.textContent.includes('demo-project')",
        "the bundled workbench to connect",
        20_000,
      );
      await waitForCondition(
        cdp,
        "!document.querySelector('.intro-stage')",
        "the opening intro to finish",
        15_000,
      );
      const describe = await cdp.evaluate<{
        ok: boolean;
        result?: { workspaceLabel: string };
      }>("window.marsWorkbench['workbench.describe']({})");
      expect(describe.ok).toBe(true);
      expect(describe.result?.workspaceLabel).toBe("demo-project");
      expect(
        await cdp.evaluate(
          "window.marsExtensions.list().then(entries => Object.fromEntries(['mcp','skill','plugin'].map(kind => [kind, entries.filter(e => e.kind === kind && !e.installed).length])))",
        ),
      ).toEqual({ mcp: 5, skill: 5, plugin: 3 });
      for (const spec of ['12px "Commit Mono"', '14px "Inter"']) {
        expect(
          await cdp.evaluate(
            `document.fonts.load(${JSON.stringify(spec)}, "0123").then(fonts => fonts.length)`,
          ),
        ).toBe(1);
      }
      await cdp.evaluate(
        "document.querySelector('.rail [aria-label=Mods]').click()",
      );
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Compact layout')",
        "workspace mods to open",
      );
      await cdp.evaluate(
        "document.querySelector('.rail [aria-label=Sessions]').click()",
      );
      await waitForCondition(
        cdp,
        "document.querySelector('.project-progress')?.textContent.includes('No task status data yet.')",
        "progress to stay empty for a new workspace",
      );
      await cdp.evaluate(
        "document.querySelector('.rail [aria-label=Knowledge]').click()",
      );
      await waitForCondition(
        cdp,
        "document.querySelector('.knowledge-main')?.textContent.includes('No sessions yet')",
        "knowledge to stay empty without a session",
      );
      await cdp.evaluate(
        "document.querySelector('.rail [aria-label=\"Team Chat\"]').click()",
      );
      await waitForCondition(
        cdp,
        "document.querySelector('.team-pane')?.textContent.includes('Not connected') && !document.querySelector('.team-conv-btn')",
        "disconnected Team Chat to stay empty",
      );
      await cdp.evaluate(
        "document.querySelector('.rail [aria-label=\"New session\"]').click()",
      );
      await waitForCondition(
        cdp,
        "!!document.querySelector('.sample-link')",
        "the sample link",
      );
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1920,
        height: 909,
        deviceScaleFactor: 1,
        mobile: false,
      });
      expect(
        await cdp.evaluate(`(() => {
          const rect = selector => document.querySelector(selector).getBoundingClientRect();
          const center = selector => rect(selector).top + rect(selector).height / 2;
          const current = document.querySelector('.rail [aria-current=page]');
          const highlight = getComputedStyle(current).backgroundColor;
          return {
            highlighted: [...document.querySelectorAll('.rail .icon-button')]
              .filter(b => getComputedStyle(b).backgroundColor === highlight)
              .map(b => b.getAttribute('aria-label')),
            actionOffset: Math.round(Math.abs(center('.welcome-setup') - center('.sample-link'))),
          };
        })()`),
      ).toEqual({ highlighted: ["New session"], actionOffset: 0 });
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 360,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      });
      expect(
        await cdp.evaluate(`(() => {
          const setup = document.querySelector('.welcome-setup').getBoundingClientRect();
          const sample = document.querySelector('.sample-link').getBoundingClientRect();
          const welcome = document.querySelector('.welcome').getBoundingClientRect();
          return setup.bottom <= sample.top && [setup, sample].every(
            rect => rect.left >= welcome.left && rect.right <= welcome.right
          );
        })()`),
      ).toBe(true);
      await cdp.send("Emulation.clearDeviceMetricsOverride");
      await cdp.evaluate("document.querySelector('.sample-link').click()");
      await waitForCondition(
        cdp,
        "!!document.querySelector('.recorded-sample')",
        "the separate recorded sample",
      );
      const profile = (await readdir(config)).find((dir) =>
        existsSync(
          join(config, dir, "local-workbench", "demo-project", "README.md"),
        ),
      );
      if (!profile) throw new Error("Managed desktop profile was not found");
      const project = join(home, "editor-project");
      await mkdir(project);
      const baseline = "# A real project\r\n";
      await writeFile(join(project, "README.md"), baseline);
      const csv = `${"x\n".repeat(149_999)}z\n`;
      expect(Bun.spawnSync(["git", "init", "-q", project]).exitCode).toBe(0);
      await writeFile(join(project, "large.csv"), csv);
      await quit(cdp, first.exited);
      await writeFile(
        join(config, profile, "local-workbench", "project.txt"),
        project,
      );
      const second = await launch();
      cdp = second.renderer;
      const projectReady =
        "document.querySelector('.sidebar-footer')?.textContent.includes('editor-project')";
      await waitForCondition(
        cdp,
        projectReady,
        "the selected project to connect",
      );
      const openEditor =
        "document.querySelector('.rail [aria-label=Editor]').click()";
      await cdp.evaluate(openEditor);
      await waitForCondition(
        cdp,
        "!!document.querySelector('[data-focus-key=\"ide-file-README.md\"]')",
        "editor to list real project files",
      );
      await cdp.evaluate(
        "document.querySelector('[data-focus-key=\"ide-file-README.md\"]').click()",
      );
      await waitForCondition(
        cdp,
        "!!document.querySelector('.ide-editor-input')",
        "README editor",
      );
      await cdp.evaluate(
        "document.querySelector('[data-focus-key=ide-control]').click()",
      );
      await waitForCondition(
        cdp,
        "!document.querySelector('.ide-editor-input').readOnly",
        "local editing enabled",
      );
      const draft = "# Unsaved draft that must survive quitting";
      await cdp.evaluate(`(() => {
        const input = document.querySelector('.ide-editor-input');
        input.value = ${JSON.stringify(draft)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
      })()`);
      expect(await readFile(join(project, "README.md"), "utf8")).toBe(baseline);
      await quit(cdp, second.exited);
      const third = await launch();
      cdp = third.renderer;
      await waitForCondition(
        cdp,
        projectReady,
        "the editor project to reconnect after restart",
      );
      await cdp.evaluate(openEditor);
      await waitForCondition(
        cdp,
        "document.querySelector('[data-ide-notice]')?.textContent.includes('Recovered unsaved edits')",
        "draft recovered from the existing profile",
      );
      expect(
        await cdp.evaluate("document.querySelector('.ide-editor-input').value"),
      ).toBe(draft);
      await cdp.evaluate(
        "document.querySelector('[aria-label=\"Source control\"]').click()",
      );
      await waitForCondition(
        cdp,
        "!!document.querySelector('[data-focus-key=\"ide-change-large.csv\"]')",
        "large untracked file in source control",
      );
      await cdp.evaluate(
        "document.querySelector('[data-focus-key=\"ide-change-large.csv\"]').click()",
      );
      await waitForCondition(
        cdp,
        "document.querySelector('.ide-diff-code')?.textContent.includes('+z')",
        "tail of the large diff",
      );
      await quit(cdp, third.exited);
    } finally {
      cdp?.close();
      for (const child of children) stopXvfb(child);
      await rm(home, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!CAN_RUN_ELECTRON_XVFB)(
  PACKAGED_ELECTRON
    ? "installed desktop verified patch export and workbench flows"
    : "headless Electron under Xvfb enforces security/CSP and completes interactive workbench flows",
  async () => {
    const workDir = await mkdtemp(join(tmpdir(), "mars-shell-xvfb-"));
    const buildDir = join(workDir, "dist");
    const stateDir = join(workDir, "state");
    const connectionPath = join(stateDir, "connection.json");
    let workbench: Awaited<ReturnType<typeof serveWorkbench>> | undefined;
    let cdp: CdpClient | undefined;
    let mainCdp: CdpClient | undefined;
    let electronProc: ReturnType<typeof spawn> | undefined;

    try {
      const buildId = await buildShell(buildDir);
      const fixtureUrl = new URL("../fixtures/workbench.json", import.meta.url);
      const fixture = JSON.parse(
        await readFile(fixtureUrl, "utf8"),
      ) as FixtureData;
      const verifiedId = "fixture-completed-verified";
      const detail = fixture.details[verifiedId];
      const record = detail?.verification.record;
      if (!detail?.diff || !record?.candidate || !record.checks[0])
        throw new Error("Missing verified patch fixture");
      detail.diff.files = detail.diff.files.map((file) => ({
        ...file,
        patch: `${file.patch.trimEnd()}\n`,
      }));
      const expectedPatch = canonicalPatchBytes(detail.diff);
      record.patch_sha256 = sha256Hex(expectedPatch);
      detail.verification.patch_sha256 = record.patch_sha256;
      Object.assign(record.checks[0], {
        kind: "host_test",
        check_id: "fixture-check",
        exit_code: 0,
      });
      detail.verification.records = [record];
      const exportDirectory = join(workDir, "exports");
      await mkdir(exportDirectory);
      const api = createFixtureOperations(fixture);
      const fixtureStart = api.start;
      api.start = (context, params) => {
        if (params.task_id === "pilot-version-probe")
          throw new WorkbenchError("model_unavailable");
        return fixtureStart(context, params);
      };
      const fixtureInspect = api.inspect;
      api.inspect = async (context, taskId, includeContextMap) => {
        const task = await fixtureInspect(context, taskId);
        if (taskId !== verifiedId || !includeContextMap) return task;
        return {
          ...task,
          context_map: {
            memory: null,
            graph: {
              state: "ready",
              revision: "sample-revision",
              truncated: false,
              nodes: [
                {
                  id: "readme",
                  label: "README",
                  kind: "file",
                  source_file: "README.md",
                },
                {
                  id: "parser",
                  label: "parseRows",
                  kind: "symbol",
                  source_file: "src/parse.ts",
                },
              ],
              edges: [
                {
                  source: "readme",
                  target: "parser",
                  relation: "documents",
                  confidence: "EXTRACTED",
                },
              ],
            },
          },
        };
      };
      const fixtureExport = api.export;
      let exportCalls = 0;
      api.export = async (context, params) => {
        exportCalls++;
        expect(params.review_handoff).toBe(true);
        expect(params.review_destination).toBe(await realpath(exportDirectory));
        const result = await fixtureExport(context, params);
        return {
          ...result,
          handoff: {
            source_baseline: "matches",
            destination: "outside_source",
            verdict: record,
          },
        };
      };
      const token = "xvfb-fixture-token-0123456789abcdefghijklmnop";
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
      await chmod(stateDir, 0o700);
      workbench = serveWorkbench({
        api,
        token,
        port: 0,
      });

      const connection = {
        schema_version: 1,
        url: `http://127.0.0.1:${workbench.port}`,
        token,
        scope: {
          owner_id: fixture.describe.scope.owner_id,
          project_id: fixture.describe.scope.project_id,
        },
      };
      await writeFile(connectionPath, JSON.stringify(connection), {
        mode: 0o600,
      });
      await chmod(connectionPath, 0o600);

      const cdpPort = await freePort();
      const mainPort = await freePort();
      // Replace only the native folder picker, not the preload, IPC, exporter or file writes.
      const testMain = join(buildDir, "export-smoke.cjs");
      await writeFile(
        testMain,
        `const {dialog}=require("electron"); dialog.showOpenDialog=async()=>({canceled:false,filePaths:[${JSON.stringify(exportDirectory)}]}); require("./main.cjs");`,
      );
      electronProc = spawn(
        "xvfb-run",
        [
          "-a",
          PACKAGED_ELECTRON ?? ELECTRON_BIN,
          ...(PACKAGED_ELECTRON ? [`--inspect=${mainPort}`] : [testMain]),
          `--connection=${connectionPath}`,
          `--remote-debugging-port=${cdpPort}`,
          "--disable-gpu",
        ],
        {
          detached: true,
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            HOME: workDir,
            MARS_PILOT_DIAGNOSTICS_URL: "https://pilot.example.test/report",
          },
        },
      );
      const wsUrl = await waitForPageTarget(cdpPort);
      cdp = await CdpClient.connect(wsUrl);
      await cdp.send("Runtime.enable");

      await waitForCondition(
        cdp,
        "document.querySelectorAll('[data-session-id]').length >= 5",
        "live workbench sessions",
      );
      expect(
        await cdp.evaluate(`(async () => {
          await window.marsPilotDiagnostics.request("enable");
          const start = await window.marsWorkbench["tasks.start"]({
            task_id: "pilot-version-probe",
            expected_revision: 1,
            approvals: { read: false, write: false, execute: false },
          });
          if (start.ok || start.error.kind !== "model_unavailable")
            throw new Error("Expected the pilot model setup failure");
          const { preview } = await window.marsPilotDiagnostics.request("preview");
          return JSON.parse(preview);
        })()`),
      ).toMatchObject({
        appVersion: shellManifest.version,
        failures: { task_model_unavailable: 1 },
      });
      if (PACKAGED_ELECTRON) {
        mainCdp = await CdpClient.connect(
          await waitForPageTarget(mainPort, 15_000, "node"),
        );
        await mainCdp.evaluate(
          `process.getBuiltinModule("module").createRequire(process.resourcesPath+"/app/main.cjs")("electron").dialog.showOpenDialog=async()=>({canceled:false,filePaths:[${JSON.stringify(exportDirectory)}]}); undefined`,
        );
      }
      const click = async (label: string) =>
        cdp?.evaluate(
          `(() => { const b=[...document.querySelectorAll('button')].find(b=>[...b.childNodes].filter(n=>n.nodeType===3).map(n=>n.textContent).join('').trim()===${JSON.stringify(label)} || b.getAttribute('aria-label')===${JSON.stringify(label)});if(!b)throw new Error("Missing button: "+${JSON.stringify(label)});b.click();})()`,
        );
      const open = async (id: string) => {
        await cdp?.evaluate(
          `document.querySelector('[data-session-id="${id}"]').click()`,
        );
        await waitForCondition(
          cdp as CdpClient,
          "!!document.querySelector('.task-title')",
          "selected task",
        );
      };
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1024,
        height: 768,
        deviceScaleFactor: 1,
        mobile: false,
      });
      expect(
        await cdp.evaluate(
          "document.querySelector('.rail-bottom [aria-label=Settings]').getBoundingClientRect().bottom < innerHeight",
        ),
      ).toBe(true);
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: 1024,
        height: 480,
        deviceScaleFactor: 1,
        mobile: false,
      });
      expect(
        await cdp.evaluate(`(() => {
          const rail = document.querySelector('.rail');
          rail.scrollTop = rail.scrollHeight;
          for (const label of ['Help', 'Profile menu']) {
            const control = rail.querySelector('[aria-label="' + label + '"]');
            const { x, y, width, height } = control.getBoundingClientRect();
            if (!control.contains(document.elementFromPoint(x + width / 2, y + height / 2))) return false;
          }
          return true;
        })()`),
      ).toBe(true);
      await click("Profile menu");
      expect(
        await cdp.evaluate("!!document.querySelector('.profile-menu')"),
      ).toBe(true);
      await click("Profile menu");
      await cdp.send("Emulation.clearDeviceMetricsOverride");

      // 1. Verify runtime Electron security & CSP invariants
      const securityCheck = await cdp.evaluate<{
        origin: string;
        hasRequire: boolean;
        hasProcess: boolean;
        hasIpcRenderer: boolean;
        workbenchFrozen: boolean;
        teamChatFrozen: boolean;
        workbenchKeys: string[];
        teamChatKeys: string[];
        scriptCount: number;
        fetchBlocked: boolean;
      }>(`(async () => {
        let fetchBlocked = false;
        try {
          await fetch("https://example.com/");
        } catch {
          fetchBlocked = true;
        }
        return {
          origin: window.location.origin,
          hasRequire: typeof window.require !== "undefined",
          hasProcess: typeof window.process !== "undefined",
          hasIpcRenderer: typeof window.ipcRenderer !== "undefined",
          workbenchFrozen: Object.isFrozen(window.marsWorkbench),
          teamChatFrozen: Object.isFrozen(window.marsTeamChat),
          workbenchKeys: Object.keys(window.marsWorkbench).sort(),
          teamChatKeys: Object.keys(window.marsTeamChat).sort(),
          scriptCount: document.querySelectorAll("script").length,
          fetchBlocked,
        };
      })()`);

      expect(securityCheck.origin).toBe("mars-shell://app");
      expect(securityCheck.hasRequire).toBe(false);
      expect(securityCheck.hasProcess).toBe(false);
      expect(securityCheck.hasIpcRenderer).toBe(false);
      expect(securityCheck.workbenchFrozen).toBe(true);
      expect(securityCheck.teamChatFrozen).toBe(true);
      expect(securityCheck.workbenchKeys).toEqual([...BRIDGE_METHODS].sort());
      expect(securityCheck.teamChatKeys).toEqual([...TEAM_CHAT_METHODS].sort());
      expect(securityCheck.scriptCount).toBe(1);
      expect(securityCheck.fetchBlocked).toBe(true);

      // Existing host verification and safe literal transcript rendering survive the rebuild.
      await open("fixture-completed-verified");
      await click("Review changes");
      await waitForCondition(
        cdp,
        "!!document.querySelector('.diff-file')",
        "verified README diff",
      );
      await click("Checks");
      await waitForCondition(
        cdp,
        "document.querySelector('.verification-state')?.textContent === 'verified'",
        "host verdict",
      );
      expect(
        await cdp.evaluate(
          "document.body.textContent.includes('Save verified patch')",
        ),
      ).toBe(true);
      const saveButton =
        "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Save verified patch')";
      const { x, y } = await cdp.evaluate<{ x: number; y: number }>(`(() => {
        document.documentElement.dataset.theme = 'light';
        const button = ${saveButton};
        button.scrollIntoView({ block: 'center' });
        const rect = button.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()`);
      const saveBackground = () =>
        cdp?.evaluate<string>(
          `getComputedStyle(${saveButton}).backgroundColor`,
        );
      const normalBackground = await saveBackground();
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await waitForCondition(
        cdp,
        `${saveButton}.matches(':hover')`,
        "hovered Save verified patch",
      );
      expect(await saveBackground()).toBe(normalBackground);
      await click("Save verified patch");
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Verified patch saved to mars-review-')",
        "native verified patch export",
      );
      const folders = await readdir(exportDirectory);
      expect(folders).toHaveLength(1);
      const saved = join(exportDirectory, folders[0] ?? "missing");
      expect(
        (await readFile(join(saved, "candidate.patch"))).equals(expectedPatch),
      ).toBe(true);
      const receipt = JSON.parse(
        await readFile(join(saved, "check-receipt.json"), "utf8"),
      );
      expect(receipt.patch_sha256).toBe(sha256Hex(expectedPatch));
      expect(receipt.verdict).toEqual(record);
      expect(receipt.source_baseline).toBe("matches");
      expect(receipt.round_trip).toBe("passed");
      expect(exportCalls).toBe(1);
      await open("fixture-completed-unverified");
      await click("Checks");
      await waitForCondition(
        cdp,
        "document.querySelector('.verification-state')?.textContent === 'unverified'",
        "unverified host verdict",
      );
      expect(
        await cdp.evaluate(
          "document.body.textContent.includes('Save verified patch')",
        ),
      ).toBe(false);
      expect(await readdir(exportDirectory)).toEqual(folders);

      // Native task lifecycle, with default-deny write and execute approvals.
      await open(verifiedId);
      await click("Knowledge");
      await waitForCondition(
        cdp,
        "!!document.querySelector('[data-knowledge-node=\"code:parser\"]') && document.querySelector('.graph-edge title')?.textContent.includes('documents')",
        "code relationship from the attached workbench",
      );
      await cdp.evaluate(
        "document.querySelector('[data-knowledge-list-node=\"code:parser\"]').click()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.graph-inspector').textContent",
        ),
      ).toContain("src/parse.ts");
      await open("fixture-pending");
      expect(
        await cdp.evaluate(
          "document.querySelectorAll('.permissions input:checked').length",
        ),
      ).toBe(1);
      await click("Start session");
      await waitForCondition(
        cdp,
        "!!document.querySelector('.steer-input')",
        "running task",
      );
      await cdp.evaluate(
        `(() => {const i=document.querySelector('.steer-input');i.value='Focus on edge cases';i.dispatchEvent(new Event('input',{bubbles:true}));})()`,
      );
      await click("Send direction");
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Direction sent to your agent.')",
        "steering confirmation",
      );
      await click("Cancel session");
      await waitForCondition(
        cdp,
        "document.querySelector('.task-title .status-pill')?.textContent === 'cancelled'",
        "cancelled status",
      );

      // The rail action must start a fresh session rather than reopen the selected task.
      await cdp.evaluate(
        "document.querySelector('.rail [aria-label=\"New session\"]').click()",
      );
      await waitForCondition(
        cdp,
        "!!document.querySelector('.composer-input') && !document.querySelector('.task-title')",
        "fresh composer",
      );
      await cdp.evaluate(
        `(() => {const i=document.querySelector('.composer-input');i.value='Audit Xvfb <script>xss()</script>';i.dispatchEvent(new Event('input',{bubbles:true}));})()`,
      );
      await click("Save draft");
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Draft saved on this device.')",
        "local draft saved",
      );
      await cdp.evaluate("document.documentElement.dataset.beforeReload = '1'");
      await cdp.send("Page.reload");
      await waitForCondition(
        cdp,
        "document.documentElement && !document.documentElement.dataset.beforeReload && document.querySelectorAll('[data-session-id]').length >= 6 && document.body?.textContent.includes('Audit Xvfb <script>xss()</script>')",
        "persisted draft plus native sessions",
      );
      await click("Sessions");
      expect(
        await cdp.evaluate(
          "!!document.querySelector('[aria-label=\"Remove local copy\"]')",
        ),
      ).toBe(true);

      await click("Settings");
      expect(
        await cdp.evaluate(
          `[...document.querySelectorAll('.settings-section')].find(section => section.querySelector('h2')?.textContent === 'About MARS')?.textContent`,
        ),
      ).toContain(`Version ${shellManifest.version} · ${buildLabel(buildId)}`);

      const finalScriptCount = await cdp.evaluate<number>(
        "document.querySelectorAll('script').length",
      );
      expect(finalScriptCount).toBe(1);
    } finally {
      mainCdp?.close();
      cdp?.close();
      stopXvfb(electronProc);
      workbench?.stop(true);
      await rm(workDir, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(!CAN_RUN_ELECTRON_XVFB)(
  "desktop reconnects restore completed reviews and preserve session and model state",
  async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "mars-desktop-regressions-"),
    );
    let child: ReturnType<typeof spawn> | undefined;
    let cdp: CdpClient | undefined;
    try {
      const dist = join(directory, "dist");
      await buildShell(dist);
      const built = await Bun.build({
        entrypoints: [
          new URL("./fixtures/desktop-harness.ts", import.meta.url).pathname,
        ],
        outdir: join(dist, "renderer"),
        naming: "renderer.js",
        target: "browser",
        format: "esm",
        plugins: [
          {
            name: "projection-only",
            setup(build) {
              build.onResolve({ filter: /^@mars\/ui-core$/ }, () => ({
                path: new URL(
                  "../../../packages/ui-core/src/projection.ts",
                  import.meta.url,
                ).pathname,
              }));
            },
          },
        ],
      });
      if (!built.success) throw new Error(built.logs.join("\n"));
      const port = await freePort();
      child = spawn(
        "xvfb-run",
        [
          "-a",
          ELECTRON_BIN,
          join(dist, "main.cjs"),
          `--remote-debugging-port=${port}`,
          "--disable-gpu",
        ],
        {
          detached: true,
          stdio: "ignore",
          env: {
            ...process.env,
            HOME: directory,
            MARS_SHELL_CONNECTION: join(directory, "not-connected"),
          },
        },
      );
      cdp = await CdpClient.connect(await waitForPageTarget(port));
      await waitForCondition(cdp, "!!window.marsUITest", "test renderer");
      await cdp.evaluate("window.marsUITest.ready");
      const compare = `[...document.querySelectorAll('.bot-row')].find(b=>b.textContent.includes('My Sessions')).click();
        document.querySelector('.comparison-search button').focus();
        document.querySelector('.comparison-search button').click()`;
      await cdp.evaluate(compare);
      expect(
        await cdp.evaluate(
          "document.querySelector('.comparison-nav [role=status]').textContent",
        ),
      ).toBe("Difference 1 of 2");
      expect(
        await cdp.evaluate(
          "document.querySelector('dialog .current').textContent",
        ),
      ).toContain("offline");
      expect(
        await cdp.evaluate(
          "document.querySelector('dialog select').options[1].disabled",
        ),
      ).toBe(true);
      await cdp.evaluate(
        "document.querySelector('.comparison-nav button:last-child').click()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('dialog .current').textContent",
        ),
      ).toContain("Keep both versions");
      await cdp.evaluate(
        `(()=>{const s=document.querySelectorAll('dialog select')[1];s.selectedIndex=2;s.dispatchEvent(new Event('change'))})()`,
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.comparison-nav [role=status]').textContent",
        ),
      ).toBe("Identical messages");
      await cdp.evaluate("window.marsUITest.finishTask()");
      await waitForCondition(
        cdp,
        `!!document.querySelector('dialog[open]') && !!document.querySelector('[data-session-id="fixture-running"] .status-dot.completed')`,
        "a task completes and the workbench refreshes during comparison",
      );
      await cdp.send("Input.dispatchKeyEvent", {
        type: "keyDown",
        key: "Escape",
        code: "Escape",
        windowsVirtualKeyCode: 27,
      });
      const compareFocused =
        "!document.querySelector('dialog') && document.activeElement?.matches('.comparison-search button')";
      await waitForCondition(
        cdp,
        compareFocused,
        "Escape restores focus to the current Compare chats button",
      );
      await cdp.evaluate(compare);
      await cdp.evaluate(
        "document.querySelector('dialog[open] header button').click()",
      );
      await waitForCondition(
        cdp,
        compareFocused,
        "Close restores focus without a refresh",
      );
      await cdp.evaluate(compare);
      await cdp.evaluate("window.marsUITest.holdNextLoad()");
      await waitForCondition(
        cdp,
        "window.marsUITest.loadHeld",
        "capture a poll before opening a branch",
      );
      await cdp.evaluate(`window.marsUITest.replaceReply("Replacement reply");
        document.querySelector('dialog[open] [aria-label="Open second chat"]').click()`);
      await waitForCondition(
        cdp,
        "!document.querySelector('dialog[open]')",
        "changed history closes comparison",
      );
      expect(
        await cdp.evaluate("!!document.querySelector('.comparison-search')"),
      ).toBe(true);
      await cdp.evaluate("window.marsUITest.releaseLoad()");
      await cdp.evaluate(compare);
      expect(
        await cdp.evaluate(
          "document.querySelector('dialog[open] .comparison-transcript').textContent",
        ),
      ).toContain("Replacement reply");
      await cdp.evaluate(
        "window.marsUITest.replaceReply('Previous offline reply')",
      );
      await waitForCondition(
        cdp,
        "!document.querySelector('dialog[open]')",
        "background history change closes comparison",
      );
      await cdp.evaluate(compare);
      await cdp.evaluate(`document.querySelector('dialog[open] [aria-label="Open first chat"]').click();
        window.marsUITest.changeProject("single-chat")`);
      await waitForCondition(
        cdp,
        `!document.querySelector('dialog[open]') &&
        document.querySelector('.sidebar-footer').textContent.includes('single-chat') &&
        document.activeElement?.matches('.page-search')`,
        "project switch cancels Open and focuses search when comparison is unavailable",
      );
      expect(
        await cdp.evaluate("!!document.querySelector('.comparison-search')"),
      ).toBe(false);
      await cdp.evaluate("window.marsUITest.changeProject('first-project')");
      await waitForCondition(
        cdp,
        "!!document.querySelector('.comparison-search button')",
        "original history reloads",
      );
      for (const [side, index, text] of [
        ["first", 0, "Previous assistant reply"],
        ["second", 1, "Keep both versions"],
        // Same title and transcript as the original, different session ID.
        ["second", 2, "Previous assistant reply"],
      ] as const) {
        await cdp.evaluate(compare);
        const id = await cdp.evaluate<string>(
          `(() => {
            const select = document.querySelector('dialog[open] [aria-label="${side} chat"]');
            select.selectedIndex = ${index};
            select.dispatchEvent(new Event('change'));
            return select.value;
          })()`,
        );
        await cdp.evaluate(
          `document.querySelector('dialog[open] [aria-label="Open ${side} chat"]').click()`,
        );
        await waitForCondition(
          cdp,
          "!!document.querySelector('.messages')",
          "validated chat opens",
        );
        expect(
          await cdp.evaluate(
            "document.querySelector('.session-row.active').dataset.sessionId",
          ),
        ).toBe(id);
        expect(
          await cdp.evaluate(
            "document.querySelector('.composer-wrap .check-label input').checked",
          ),
        ).toBe(false);
        expect(
          await cdp.evaluate("document.querySelector('.messages').textContent"),
        ).toContain(text);
        if (side === "first")
          await cdp.evaluate(
            `document.querySelector('.composer-wrap .check-label input').click()`,
          );
      }
      expect(await cdp.evaluate("window.marsUITest.sent")).toEqual([]);
      await cdp.evaluate(
        "document.querySelector('[aria-label=Settings]').click()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.settings-section').textContent.includes('OpenRouter bills Chat usage separately from task budgets.')",
        ),
      ).toBe(true);
      await cdp.evaluate(
        "document.querySelector('.rail [aria-label=\"New session\"]').click()",
      );
      await cdp.evaluate(
        `(()=>{const i=document.querySelector('.composer-input');i.value='Keep this unsaved prompt';i.dispatchEvent(new Event('input',{bubbles:true}));window.marsUITest.changeProject('first-project');})()`,
      );
      await waitForCondition(
        cdp,
        "document.querySelector('.sidebar-footer').textContent.includes('first-project')",
        "same-project reconnect",
      );
      expect(
        await cdp.evaluate("document.querySelector('.composer-input').value"),
      ).toBe("Keep this unsaved prompt");
      await cdp.evaluate("window.marsUITest.changeProject('second-project')");
      await waitForCondition(
        cdp,
        "document.querySelector('.sidebar-footer').textContent.includes('second-project')",
        "project switch",
      );
      expect(
        await cdp.evaluate("document.querySelector('.composer-input').value"),
      ).toBe("");
      await cdp.evaluate(
        `document.querySelector('[data-session-id="01234567-89ab-4cde-8fab-0123456789ab"]').click()`,
      );
      expect(
        await cdp.evaluate("document.querySelector('.mode-select').value"),
      ).toBe("chat");
      await cdp.evaluate(
        `(()=>{const i=document.querySelector('.composer-input');i.value='Continue the earlier request';i.dispatchEvent(new Event('input',{bubbles:true}));const c=document.querySelector('.composer-wrap .check-label input');c.checked=true;c.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('[data-send]').click();})()`,
      );
      await waitForCondition(
        cdp,
        "document.querySelector('.gen-skeleton') && document.body.textContent.includes('Continued the existing conversation')",
        "incomplete assistant card to stream before the request finishes",
      );
      expect(
        await cdp.evaluate("document.body.textContent.includes('Wrong turn')"),
      ).toBe(false);
      await cdp.evaluate("window.marsUITest.finishTurn()");
      await waitForCondition(
        cdp,
        "!!document.querySelector('.gen-card') && !document.querySelector('.gen-skeleton')",
        "the persisted card to replace the skeleton",
      );
      expect(await cdp.evaluate("window.marsUITest.sent[0].id")).toBe(
        "01234567-89ab-4cde-8fab-0123456789ab",
      );
      expect(await cdp.evaluate("window.marsUITest.sent[0].seenMessages")).toBe(
        2,
      );
      expect(
        await cdp.evaluate(
          "JSON.parse(localStorage.getItem('mars.desktop.v1')).sessions[0].mode",
        ),
      ).toBe("chat");
      const genAccept =
        "Array.from(document.querySelectorAll('.gen-card button')).find(b => b.textContent === 'Accept')";
      expect(await cdp.evaluate(`${genAccept}.disabled`)).toBe(true);
      await cdp.evaluate(`(() => {
        const consent = document.querySelector('[data-focus=chat-consent]');
        consent.checked = true;
        consent.dispatchEvent(new Event('change', { bubbles: true }));
        const accept = ${genAccept};
        if (accept.disabled) throw new Error('Card action stayed disabled after consent');
        accept.click();
      })()`);
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Preview approval received')",
        "the card response in the original conversation",
      );
      expect(await cdp.evaluate("window.marsUITest.sent[1]")).toMatchObject({
        action: "interact",
        id: "01234567-89ab-4cde-8fab-0123456789ab",
        seenMessages: 4,
        interaction: {
          messageIndex: 3,
          action: { componentId: "diff", event: "accept" },
        },
      });

      await cdp.evaluate(
        `document.querySelector('[data-session-id="fixture-completed-verified"]').click()`,
      );
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Paged activity 2')",
        "all byte-limited event pages",
      );
      expect(
        await cdp.evaluate("window.marsUITest.eventCursors.slice(-4)"),
      ).toEqual([null, "paged-event-0", "paged-event-1", "paged-event-2"]);
      expect(
        await cdp.evaluate("Object.values(window.marsUITest.artifactCalls)"),
      ).toEqual([1, 1, 1]);
      await cdp.evaluate(
        "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Review changes')).click()",
      );
      await waitForCondition(
        cdp,
        "window.marsUITest.eventCursors.length >= 5",
        "review details refresh",
      );
      await cdp.evaluate(
        "Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Refresh details').click()",
      );
      await waitForCondition(
        cdp,
        "window.marsUITest.eventCursors.length >= 6",
        "unchanged detail refresh",
      );
      expect(
        await cdp.evaluate("Object.values(window.marsUITest.artifactCalls)"),
      ).toEqual([1, 1, 1]);

      await cdp.evaluate("window.marsUITest.changeProject('second-project')");
      await waitForCondition(
        cdp,
        "document.body.textContent.includes('Paged activity 2')",
        "completed task activity after reconnect",
      );
      expect(
        await cdp.evaluate("Object.values(window.marsUITest.artifactCalls)"),
      ).toEqual([2, 2, 2]);
      await cdp.evaluate(
        "Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Changes').click()",
      );
      await waitForCondition(
        cdp,
        "document.querySelector('.diff-file')?.textContent.includes('README.md') && document.querySelector('.verification-state')?.textContent === 'verified'",
        "verified patch shown with its diff",
      );
      const botScreenshots = process.env.MARS_BOT_SESSION_SCREENSHOTS;
      const captureBotView = async (name: string) => {
        if (!botScreenshots || !cdp) return;
        const screenshot = (await cdp.send("Page.captureScreenshot", {
          format: "png",
        })) as { data: string };
        await writeFile(
          join(botScreenshots, `${name}.png`),
          Buffer.from(screenshot.data, "base64"),
        );
      };
      await cdp.evaluate(`(() => {
        document.querySelector(".combine-changes").click();
        const select = document.querySelector(".change-picker select");
        if (select.querySelector('[value="fixture-completed-unverified"]')) {
          select.value = "fixture-completed-unverified";
          select.dispatchEvent(new Event("change"));
        }
      })()`);
      await waitForCondition(
        cdp,
        "document.querySelectorAll('.change-edit').length === 3",
        "two tasks side by side",
      );
      expect(
        await cdp.evaluate(`(() => {
        const picker = document.querySelector(".change-picker");
        const edits = picker.querySelectorAll(".change-edit input");
        edits[0].click();
        edits[1].click();
        return picker.querySelector("footer button").disabled &&
          picker.querySelector('[role=status]').textContent.includes("README.md") &&
          picker.querySelectorAll(".change-edit.conflict").length === 2 &&
          !picker.querySelector("script") && picker.textContent.includes("<script>literal</script>");
      })()`),
      ).toBe(true);
      await captureBotView("change-conflict");
      expect(
        await cdp.evaluate(`(() => {
        const picker = document.querySelector(".change-picker");
        const edits = picker.querySelectorAll(".change-edit input");
        edits[1].click();
        edits[2].click();
        const submit = picker.querySelector("footer button");
        if (submit.disabled) return false;
        picker.querySelector("summary").click();
        picker.querySelector("details input").click();
        const execution = picker.querySelector(".change-controls > label input");
        if (!submit.disabled || execution.checked) return false;
        execution.click();
        if (submit.disabled) return false;
        edits[2].click();
        edits[2].click();
        if (execution.checked || !submit.disabled) return false;
        execution.click();
        return !submit.disabled;
      })()`),
      ).toBe(true);
      await captureBotView("change-picker");
      await cdp.evaluate(
        'document.querySelector(".change-picker details input").click()',
      );
      await cdp.evaluate(
        'document.querySelector(".change-picker footer button").click()',
      );
      await waitForCondition(
        cdp,
        "!document.querySelector('.change-picker') && document.querySelector('.verification-state')?.textContent==='unverified'",
        "combined task opens with its own verification state",
      );
      expect(
        await cdp.evaluate("window.marsUITest.combinations"),
      ).toMatchObject([
        {
          approvals: { read: true, write: true, execute: false },
          sources: [
            { task_id: "fixture-completed-verified", indexes: [0] },
            { task_id: "fixture-completed-unverified", indexes: [1] },
          ],
        },
      ]);
      await cdp.evaluate(
        `document.querySelector('[data-session-id="fixture-completed-verified"]').click()`,
      );
      await cdp.evaluate(
        "Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Checks').click()",
      );
      await waitForCondition(
        cdp,
        "document.querySelector('.verification-state')?.textContent === 'verified'",
        "verified check record",
      );
      await cdp.evaluate("window.marsUITest.setReviewStatus('running')");
      await waitForCondition(
        cdp,
        "document.querySelector('.detail-body')?.textContent.includes('The session is still running')",
        "review withheld while the task is running",
      );
      await cdp.evaluate("window.marsUITest.setReviewStatus('completed')");
      await waitForCondition(
        cdp,
        "document.querySelector('.verification-state')?.textContent === 'verified'",
        "open review follows the final task revision without a manual refresh",
      );

      await cdp.evaluate(
        "Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Commit to Git branch').click()",
      );
      await waitForCondition(
        cdp,
        "document.querySelector('.notice')?.textContent.includes('Committed verified patch to mars/verified-1')",
        "Git branch handoff result",
      );
      await cdp.evaluate(
        "Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Push and open pull request').click()",
      );
      await waitForCondition(
        cdp,
        "document.querySelector('.notice')?.textContent.includes('https://github.com/fixture/repo/compare/')",
        "manual PR handoff instructions",
      );
      expect(await cdp.evaluate("window.marsUITest.handoffs")).toEqual(
        ["branch", "pull_request"].map((action) => ({
          action,
          task_id: "fixture-completed-verified",
          expected_revision: "fixture-r5",
          expected_patch_sha256:
            "8590e49d2fdd2604026bdc73975697b8f8edb871ee321bae0d6c69ec4eda0a47",
        })),
      );

      const refreshActivity = `Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Refresh details').click()`;
      await cdp.evaluate(`window.marsUITest.editPatch(); ${refreshActivity}`);
      await waitForCondition(
        cdp,
        "document.querySelector('.verification-state')?.textContent === 'stale'",
        "editing the diff invalidates the passing result on the same revision",
      );
      expect(
        await cdp.evaluate(
          "Array.from(document.querySelectorAll('button')).some(b=>['Commit to Git branch','Push and open pull request'].includes(b.textContent))",
        ),
      ).toBe(false);
      await cdp.evaluate(
        `window.marsUITest.extendActivity(108, 100); ${refreshActivity}`,
      );
      const fullActivity = `document.querySelector('.transcript-meta')?.textContent === '108 transcript entries · 108 task events recorded'`;
      await waitForCondition(
        cdp,
        fullActivity,
        "incremental history beyond 100 events",
      );
      await cdp.evaluate(
        `document.querySelector('[data-session-id="fixture-completed-verified"]').click()`,
      );
      await waitForCondition(cdp, fullActivity, "reopened multi-page history");
      expect(
        await cdp.evaluate("window.marsUITest.eventCursors.slice(-3)"),
      ).toEqual([null, "paged-event-99", "paged-event-107"]);
      expect(
        await cdp.evaluate(
          "document.querySelectorAll('.transcript-entry').length",
        ),
      ).toBe(108);
      expect(
        await cdp.evaluate(
          "document.querySelector('.transcript-entry')?.textContent.includes('Paged activity 0')",
        ),
      ).toBe(true);
      await cdp.evaluate(
        `window.marsUITest.extendActivity(209, 1); ${refreshActivity}`,
      );
      await waitForCondition(
        cdp,
        `document.querySelector('.transcript-meta')?.textContent.includes('208+ task events recorded')`,
        "partial activity indicator",
      );
      await cdp.evaluate(
        `Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Load more activity').click()`,
      );
      await waitForCondition(
        cdp,
        `document.querySelector('.transcript-meta')?.textContent.includes('209 task events recorded')`,
        "continuation at the last cursor",
      );
      await cdp.evaluate(
        `window.marsUITest.extendActivity(2108, 100); ${refreshActivity}`,
      );
      await waitForCondition(
        cdp,
        `document.querySelector('.transcript-meta')?.textContent.includes('2108 task events recorded') && document.body.textContent.includes('Showing the latest 2000 loaded events')`,
        "accurate total beyond the bounded activity window",
      );

      await cdp.evaluate(
        `document.querySelector('[data-session-id="fixture-pending"]').click()`,
      );
      await waitForCondition(
        cdp,
        "!!document.querySelector('[data-model-choice]')",
        "pending model controls",
      );
      await cdp.evaluate(
        "(()=>{const s=document.querySelector('[data-model-choice]');s.value='paid';s.dispatchEvent(new Event('change',{bubbles:true}));})()",
      );
      expect(
        await cdp.evaluate(
          "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Start session')).disabled",
        ),
      ).toBe(true);
      await cdp.evaluate(
        "(()=>{const i=document.querySelector('[aria-label=\"Paid model ID\"]');i.value='unknown-model';i.dispatchEvent(new Event('input',{bubbles:true}));})()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('[data-paid-rates]').textContent",
        ),
      ).toContain("rates unavailable");
      expect(
        await cdp.evaluate(
          "document.querySelector('.model-launch .check-label input').disabled",
        ),
      ).toBe(true);
      await cdp.evaluate(
        "(()=>{const i=document.querySelector('[aria-label=\"Paid model ID\"]');i.value='host-paid-model';i.dispatchEvent(new Event('input',{bubbles:true}));})()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('[data-paid-rates]').textContent",
        ),
      ).toBe(
        "host-paid-model via fixture: input $3 / 1M tokens · output $15 / 1M tokens.",
      );
      expect(
        await cdp.evaluate(
          "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Start session')).disabled",
        ),
      ).toBe(true);
      expect(
        await cdp.evaluate("document.body.textContent.includes('$5 budget')"),
      ).toBe(true);
      await cdp.evaluate(
        "(()=>{const i=document.querySelector('.model-launch .check-label input');i.checked=true;i.dispatchEvent(new Event('change',{bubbles:true}));})()",
      );
      expect(
        await cdp.evaluate(
          "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Start session')).disabled",
        ),
      ).toBe(false);
      await cdp.evaluate("window.marsUITest.setPaidOutputRate(30)");
      await waitForCondition(
        cdp,
        "document.querySelector('[data-paid-rates]').textContent.includes('output $30 / 1M tokens')",
        "updated host model rates",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.model-launch .check-label input').checked",
        ),
      ).toBe(false);
      expect(
        await cdp.evaluate(
          "Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Start session')).disabled",
        ),
      ).toBe(true);
      await cdp.evaluate(
        "(()=>{const i=document.querySelector('.model-launch .check-label input');i.checked=true;i.dispatchEvent(new Event('change',{bubbles:true}));Array.from(document.querySelectorAll('button')).find(b=>b.textContent.includes('Start session')).click();})()",
      );
      await waitForCondition(
        cdp,
        "window.marsUITest.starts.length === 1 && document.querySelector('.status-pill.running')",
        "paid task launch",
      );
      expect(await cdp.evaluate("window.marsUITest.starts[0].model_id")).toBe(
        "host-paid-model",
      );
      expect(
        await cdp.evaluate(
          "window.marsUITest.starts[0].approved_model_pricing",
        ),
      ).toEqual({
        model_id: "host-paid-model",
        provider_id: "fixture",
        input_per_million_usd: 3,
        output_per_million_usd: 30,
      });

      await cdp.evaluate(
        "document.querySelector('[aria-label=\"New session\"]').click()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('[data-model-choice]').value",
        ),
      ).toBe("default");
      await cdp.evaluate(
        "(()=>{const i=document.querySelector('.composer-input');i.value='Use the host default model';i.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('[data-send]').click();})()",
      );
      await waitForCondition(
        cdp,
        "window.marsUITest.starts.length === 2",
        "default task launch",
      );
      expect(
        await cdp.evaluate("'model_id' in window.marsUITest.starts[1]"),
      ).toBe(false);
      await cdp.evaluate("window.marsUITest.useLegacyHost()");
      await waitForCondition(
        cdp,
        "window.marsUITest.legacyFallbacks > 0",
        "legacy describe fallback",
      );
      await waitForCondition(
        cdp,
        "window.marsUITest.legacyListFallbacks > 0",
        "legacy task list fallback after an unavailable metadata response",
      );
      await cdp.evaluate(
        "document.querySelector('[aria-label=\"New session\"]').click()",
      );
      await cdp.evaluate(
        "(()=>{const s=document.querySelector('[data-model-choice]');s.value='paid';s.dispatchEvent(new Event('change',{bubbles:true}));})()",
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('[data-paid-rates]').textContent",
        ),
      ).toContain("rates unavailable");
      expect(
        await cdp.evaluate(
          "document.querySelector('.model-launch .check-label input').disabled",
        ),
      ).toBe(true);
      await cdp.evaluate(
        "(()=>{const s=document.querySelector('[data-model-choice]');s.value='default';s.dispatchEvent(new Event('change',{bubbles:true}));const i=document.querySelector('.composer-input');i.value='Use an older host';i.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('[data-send]').click();})()",
      );
      await waitForCondition(
        cdp,
        "window.marsUITest.starts.length === 3",
        "legacy host default task launch",
      );
      expect(
        await cdp.evaluate(
          "'approved_model_pricing' in window.marsUITest.starts[2] || 'model_id' in window.marsUITest.starts[2]",
        ),
      ).toBe(false);
      if (botScreenshots)
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 1440,
          height: 1050,
          deviceScaleFactor: 1,
          mobile: false,
        });
      await cdp.evaluate(
        `[...document.querySelectorAll('.bot-row')].find(b=>b.textContent.includes('MARS')).click()`,
      );
      const sidebar = await cdp.evaluate<string>(
        "document.querySelector('.sidebar-scroll').textContent",
      );
      expect(sidebar).toContain("Review the orbit plan");
      expect(sidebar).toContain("Approve launch checklist");
      expect(sidebar).not.toContain("Existing chat");
      expect(sidebar).not.toContain("Validate flight telemetry");
      expect(sidebar).not.toContain("Diagnose antenna signal");
      expect(
        await cdp.evaluate(
          "!!document.querySelector('.page-content .project-progress')",
        ),
      ).toBe(false);
      await captureBotView("bot-session-scoped-sidebar");
      expect(
        await cdp.evaluate(
          "document.querySelector('.page-content').textContent",
        ),
      ).not.toContain("Existing chat");
      await cdp.evaluate(
        `document.querySelector('.page-content [aria-label="Move Launch checks up"]').click()`,
      );
      await waitForCondition(
        cdp,
        `document.querySelector('.page-content .folder-heading strong').textContent==='Launch checks'`,
        "folder reorder",
      );
      await cdp.evaluate(`(()=>{
        const headings=document.querySelectorAll('.page-content .folder-heading');
        const dataTransfer=new DataTransfer();
        headings[1].dispatchEvent(new DragEvent('dragstart',{dataTransfer,bubbles:true}));
        headings[0].dispatchEvent(new DragEvent('drop',{dataTransfer,bubbles:true,cancelable:true}));
      })()`);
      await waitForCondition(
        cdp,
        `document.querySelector('.page-content .folder-heading strong').textContent==='Orbit planning'`,
        "folder drag reorder",
      );
      await cdp.evaluate(`document.querySelector('.page-content [aria-label="Edit Orbit planning"]').click();
        document.querySelector('[role=dialog] [aria-label="Folder name"]').value='Orbital work';
        document.querySelector('[aria-label="Folder icon: custom"]').click();
        document.querySelector('[aria-label="Custom folder icon"]').value='🌙';
        [...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='Save folder').click()`);
      await waitForCondition(
        cdp,
        `document.querySelector('.page-content [aria-label="Orbital work"]').textContent.includes('🌙')`,
        "folder rename and icon",
      );
      await cdp.evaluate(
        `[...document.querySelectorAll('.page-content button')].find(b=>b.textContent.includes('New bot session')).click()`,
      );
      await waitForCondition(
        cdp,
        `!!document.querySelector('[aria-label="Session model"]')`,
        "bot launch catalogs",
      );
      expect(
        await cdp.evaluate(
          `document.querySelector('[aria-label="Approve paid model usage"]').getClientRects().length`,
        ),
      ).toBe(0);
      expect(
        await cdp.evaluate(
          "document.querySelector('.parent-skills').textContent",
        ),
      ).toContain("All skills from parent bot");
      await captureBotView("bot-session-composer");
      await cdp.evaluate(`(()=>{
        document.querySelector('[aria-label="Session title"]').value='Launch from catalog';
        document.querySelector('[aria-label="Session prompt"]').value='Check the telemetry.';
        document.querySelector('.parent-skills input').click();
        [...document.querySelectorAll('[role=dialog] label')].find(l=>l.textContent==='Edit files').querySelector('input').click();
        const model=document.querySelector('[aria-label="Session model"]');model.value='host-paid-model';model.dispatchEvent(new Event('change'));
        document.querySelector('[aria-label="Session folder"]').value='fixture-orbit';
        [...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='Create and start').click();
      })()`);
      await waitForCondition(
        cdp,
        `document.querySelector('[role=dialog] [role=status]').textContent.includes('Approve the paid model')`,
        "paid model consent guard",
      );
      await cdp.evaluate(
        `document.querySelector('[aria-label="Approve paid model usage"]').click()`,
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('[role=dialog] [role=status]').textContent",
        ),
      ).not.toContain("Approve the paid model");
      await cdp.evaluate(
        `[...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='Create and start').click()`,
      );
      await waitForCondition(
        cdp,
        `!document.querySelector('[role=dialog]') && document.querySelector('.task-title h1')?.textContent==='Launch from catalog'`,
        "bot launch",
      );
      expect(
        await cdp.evaluate("window.marsUITest.starts.at(-1)"),
      ).toMatchObject({
        model_id: "host-paid-model",
        skill_ids: ["flight-review", "orbit-planning"],
        approvals: { read: true, write: true, execute: false },
        approved_model_pricing: {
          model_id: "host-paid-model",
          input_per_million_usd: 3,
          output_per_million_usd: 15,
        },
      });
      await cdp.evaluate(`document.querySelector('.rail [aria-label="Sessions"]').click();
        const s=document.querySelector('[aria-label="Move Launch from catalog to folder"]');s.value='fixture-launch';s.dispatchEvent(new Event('change'))`);
      await waitForCondition(
        cdp,
        `document.querySelector('.page-content [aria-label="Launch checks"]').textContent.includes('Launch from catalog')`,
        "session folder assignment",
      );
      await cdp.evaluate(`document.querySelector('.page-content [aria-label="Delete Launch checks"]').click();
        [...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='Delete folder').click()`);
      await waitForCondition(
        cdp,
        `document.querySelector('.page-content [aria-label=Unfiled]').textContent.includes('Launch from catalog')`,
        "unfile on delete",
      );
      await cdp.evaluate(`[...document.querySelectorAll('.page-content button')].find(b=>b.textContent.includes('Create folder')).click();
        document.querySelector('[aria-label="Folder name"]').value='Payload';
        document.querySelector('[aria-label="Folder icon: shield"]').click();
        [...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='Save folder').click()`);
      await waitForCondition(
        cdp,
        `!!document.querySelector('.page-content [aria-label=Payload] svg')`,
        "create curated folder",
      );
      await cdp.evaluate(
        `document.querySelector('.rail [aria-label="Dashboard"]').click()`,
      );
      const dashboard = await cdp.evaluate<string>(
        "document.querySelector('.dashboard').textContent",
      );
      await captureBotView("bot-session-dashboard");
      expect(dashboard).toContain("Review the orbit plan");
      expect(dashboard).toContain("Validate flight telemetry");
      expect(dashboard).toContain("Launch from catalog");
      expect(dashboard).toContain("orbit-planning");
      expect(dashboard).not.toContain("Existing chat");
      await cdp.evaluate(
        `const botFilter=document.querySelector('[aria-label="Filter dashboard by bot"]');botFilter.value='mission-control';botFilter.dispatchEvent(new Event('change'))`,
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.dashboard-table tbody').textContent",
        ),
      ).not.toContain("Launch from catalog");
      await cdp.evaluate(
        `document.querySelector('[data-focus="dashboard-status:completed"]').click()`,
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.dashboard-table tbody').textContent",
        ),
      ).not.toContain("Diagnose antenna signal");
      await cdp.evaluate(
        `[...document.querySelectorAll('.dashboard-session')].find(b=>b.textContent==='Validate flight telemetry').click()`,
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.sidebar-scroll').textContent",
        ),
      ).not.toContain("Launch from catalog");
      await cdp.evaluate(
        `[...document.querySelectorAll('.bot-row')].find(b=>b.textContent.includes('My Sessions')).click()`,
      );
      expect(
        await cdp.evaluate(
          "document.querySelector('.page-content').textContent",
        ),
      ).toContain("Continue the earlier request");
      expect(
        await cdp.evaluate(
          "document.querySelector('.page-content').textContent",
        ),
      ).not.toContain("Validate flight telemetry");
      await cdp.evaluate(`[...document.querySelectorAll('.bot-row')].find(b=>b.textContent.includes('Mission Control')).click();
        [...document.querySelectorAll('.page-content button')].find(b=>b.textContent.includes('New bot session')).click()`);
      await waitForCondition(
        cdp,
        `!!document.querySelector('.parent-skills input')`,
        "parent skills for Mission Control",
      );
      expect(
        await cdp.evaluate(`(()=>{
          const all=document.querySelector('.parent-skills input');
          const flight=document.querySelector('.skill-options input[value="flight-review"]');
          const orbit=document.querySelector('.skill-options input[value="orbit-planning"]');
          all.click();
          const result=[all.checked,flight.checked,orbit.checked];
          flight.click();
          return [...result,all.checked];
        })()`),
      ).toEqual([true, true, false, false]);
      await cdp.evaluate(`document.querySelector('[aria-label="Session title"]').value='Automatic skills';
        document.querySelector('[aria-label="Session prompt"]').value='Review telemetry.';
        [...document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent==='Create and start').click()`);
      await waitForCondition(
        cdp,
        `document.querySelector('.task-title h1')?.textContent==='Automatic skills'`,
        "launch without explicit skill selection",
      );
      expect(
        await cdp.evaluate(`"skill_ids" in window.marsUITest.starts.at(-1)`),
      ).toBe(false);
      await cdp.evaluate(
        `document.querySelector('[aria-label="Bots"]').click()`,
      );
      expect(
        await cdp.evaluate(`[...document.querySelectorAll('.bot-card-footer button')].every(
          (button) => getComputedStyle(button).whiteSpace === 'nowrap' &&
            button.getBoundingClientRect().right <= button.closest('.bot-card').getBoundingClientRect().right
        )`),
      ).toBe(true);
      await cdp.evaluate(
        `document.querySelector('[aria-label="Edit Mission Control"]').click()`,
      );
      await waitForCondition(
        cdp,
        `document.querySelector('.bot-editor input[value="flight-review"]')?.checked === true`,
        "saved parent skill in bot editor",
      );
      await cdp.evaluate(`document.querySelector('.bot-editor input[value="flight-review"]').click();
        [...document.querySelectorAll('.bot-editor button')].find(b=>b.textContent==='Save changes').click();
        [...document.querySelectorAll('.bot-row')].find(b=>b.textContent.includes('Mission Control')).click();
        [...document.querySelectorAll('.page-content button')].find(b=>b.textContent.includes('New bot session')).click()`);
      await waitForCondition(
        cdp,
        `!!document.querySelector('.parent-skills input')`,
        "load composer after clearing saved parent skills",
      );
      expect(
        await cdp.evaluate(`(()=>{
        const all=document.querySelector('.parent-skills input');
        all.click();
        return [all.disabled, all.checked, all.parentElement.textContent, document.querySelectorAll('.skill-options input:checked').length];
      })()`),
      ).toEqual([true, false, "All skills from parent bot (0)", 0]);
    } finally {
      cdp?.close();
      stopXvfb(child);
      await rm(directory, { recursive: true, force: true });
    }
  },
  45_000,
);

test.skipIf(!CAN_RUN_ELECTRON_XVFB)(
  "managed account enrollment preserves existing Chromium data and separates new workspaces",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "mars-login-"));
    try {
      const dist = join(home, "dist");
      await buildShell(dist);
      const entry = join(dist, "account-flow.cjs");
      await copyFile(
        new URL("./fixtures/account-flow.cjs", import.meta.url),
        entry,
      );
      const profile = join(home, "profile");
      await mkdir(join(profile, "local-workbench"), { recursive: true });
      for (const step of ["enroll", "second", "return"]) {
        const child = Bun.spawn(
          [
            "xvfb-run",
            "-a",
            ELECTRON_BIN,
            entry,
            "--disable-gpu",
            "--user-data-dir=" + profile,
          ],
          {
            env: {
              ...process.env,
              HOME: home,
              ACCOUNT_STEP: step,
              MARS_SHELL_CONNECTION: "",
            },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [status, out, err] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        if (status !== 0 || !out.includes("ACCOUNT_OK"))
          throw new Error(step + ": " + out + err);
      }
      const dirs = await readdir(join(profile, "accounts"));
      expect(dirs).toHaveLength(1);
      expect(
        existsSync(join(profile, "accounts", dirs[0] ?? "", "local-workbench")),
      ).toBe(true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  60000,
);
