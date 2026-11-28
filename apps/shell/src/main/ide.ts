import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { z } from "zod";
import {
  IDE_MAX_FILE_BYTES,
  IDE_MAX_OUTPUT_BYTES,
  type IdeApi,
  type IdeChange,
  type IdeResult,
} from "../shared/ide";
import { IDE_FILE_HELPER } from "./ide-files";

const scope = { workspace: z.string().regex(/^[a-f0-9]{64}$/) };
const path = z.string().max(4096);
const Request = z.discriminatedUnion("action", [
  z.object({ action: z.literal("workspace") }).strict(),
  z.object({ action: z.literal("list"), ...scope, path }).strict(),
  z.object({ action: z.literal("read"), ...scope, path }).strict(),
  z
    .object({
      action: z.literal("save"),
      ...scope,
      path,
      text: z.string().max(IDE_MAX_FILE_BYTES),
      hash: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
  z
    .object({
      action: z.literal("find"),
      ...scope,
      query: z.string().min(1).max(200),
      contents: z.boolean(),
    })
    .strict(),
  z.object({ action: z.literal("changes"), ...scope }).strict(),
  z.object({ action: z.literal("diff"), ...scope, path }).strict(),
  z
    .object({
      action: z.literal("run"),
      ...scope,
      command: z.string().trim().min(1).max(4096),
    })
    .strict(),
  z.object({ action: z.literal("stop"), ...scope }).strict(),
  z
    .object({
      action: z.literal("copy"),
      ...scope,
      text: z.string().max(IDE_MAX_FILE_BYTES),
    })
    .strict(),
]);

const digest = (text: string | Uint8Array) =>
  createHash("sha256").update(text).digest("hex");
const failure = (error: string): IdeResult => ({ ok: false, error });

type Context = { root: string; signal?: AbortSignal };
type ProcessResult = {
  output: string;
  exitCode: number | null;
  stopped: boolean;
};

/** Local source-project access only; never accepts a root path from the renderer. */
export function createIde(options: {
  context(): Context | undefined;
  confirmCommand(command: string, label: string): Promise<boolean>;
  copy(text: string): void;
}): IdeApi & { call(payload: unknown): Promise<IdeResult>; dispose(): void } {
  let running: { workspace: string; stop(): void } | undefined;
  let commandPending = false;
  let disposed = false;
  let writes = Promise.resolve();
  const approvedGitFilters = new Set<string>();

  async function current() {
    const context = options.context();
    if (!context || context.signal?.aborted || disposed)
      throw new Error(
        "Open a local project from the Project menu to use the code editor.",
      );
    const root = await realpath(context.root);
    const identity = await lstat(root);
    if (!identity.isDirectory() || (await lstat(context.root)).isSymbolicLink())
      throw new Error("The project folder is unavailable.");
    const id = digest(root);
    const assertCurrent = () => {
      const latest = options.context();
      if (
        disposed ||
        context.signal?.aborted ||
        !latest ||
        latest.root !== context.root ||
        latest.signal?.aborted
      )
        throw new Error(
          "The project changed. Refresh the editor before continuing.",
        );
    };
    assertCurrent();
    return {
      root,
      id,
      signal: context.signal,
      assertCurrent,
      identity: { dev: String(identity.dev), ino: String(identity.ino) },
    };
  }

  async function files(
    request: Record<string, unknown>,
    context: Awaited<ReturnType<typeof current>>,
  ): Promise<IdeResult> {
    return new Promise((accept) => {
      const child = spawn(process.execPath, ["--eval", IDE_FILE_HELPER], {
        cwd: context.root,
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          SystemRoot: process.env.SystemRoot,
          TEMP: process.env.TEMP,
          TMPDIR: process.env.TMPDIR,
        },
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
      let output = "";
      let done = false;
      const stop = () => child.kill("SIGKILL");
      const timer = setTimeout(stop, 15_000);
      const finish = (result: IdeResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        context.signal?.removeEventListener("abort", stop);
        accept(result);
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        output += chunk;
        if (output.length > 4 * 1024 * 1024) stop();
      });
      child.on("error", () =>
        finish(failure("The local file service could not be started.")),
      );
      child.stdin.on("error", () => {});
      child.on("close", (code) => {
        if (code !== 0)
          return finish(
            failure("The file operation stopped. Refresh and try again."),
          );
        try {
          context.assertCurrent();
          finish(JSON.parse(output) as IdeResult);
        } catch {
          finish(
            failure(
              "The project changed or its file service is unavailable. Refresh and try again.",
            ),
          );
        }
      });
      context.signal?.addEventListener("abort", stop, { once: true });
      child.stdin.end(
        JSON.stringify({ ...request, identity: context.identity }),
      );
      if (context.signal?.aborted) stop();
    });
  }

  function processRun(
    executable: string,
    args: string[],
    context: Awaited<ReturnType<typeof current>>,
    interactive: boolean,
  ): Promise<ProcessResult> {
    return new Promise((accept) => {
      let output = Buffer.alloc(0);
      let receivedBytes = 0;
      let stopped = false;
      let done = false;
      const child = spawn(executable, args, {
        cwd: context.root,
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          USERPROFILE: process.env.USERPROFILE,
          SystemRoot: process.env.SystemRoot,
          TMPDIR: process.env.TMPDIR,
          TEMP: process.env.TEMP,
          LANG: "C.UTF-8",
          TERM: "dumb",
          NO_COLOR: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
          GIT_OPTIONAL_LOCKS: "0",
        },
      });
      const stop = () => {
        if (done) return;
        stopped = true;
        try {
          if (process.platform !== "win32" && child.pid)
            process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          /* The process may already have exited. */
        }
      };
      if (interactive) running = { workspace: context.id, stop };
      const timer = setTimeout(stop, interactive ? 30_000 : 10_000);
      context.signal?.addEventListener("abort", stop, { once: true });
      const collect = (chunk: Buffer, include = true) => {
        const remaining = IDE_MAX_OUTPUT_BYTES - receivedBytes;
        receivedBytes += chunk.byteLength;
        if (include)
          output = Buffer.concat([
            output,
            chunk.subarray(0, Math.max(remaining, 0)),
          ]);
        if (chunk.length > remaining) stop();
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", (chunk: Buffer) => collect(chunk, interactive));
      const finish = (exitCode: number | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        context.signal?.removeEventListener("abort", stop);
        if (interactive) running = undefined;
        const plain = output
          .toString("utf8")
          // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip ANSI terminal formatting before display.
          .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
        accept({
          output: plain,
          exitCode,
          stopped,
        });
      };
      child.on("error", () => {
        collect(Buffer.from("The command could not be started.\n"));
        finish(null);
      });
      child.on("close", finish);
      if (context.signal?.aborted) stop();
    });
  }

  async function git(
    args: string[],
    context: Awaited<ReturnType<typeof current>>,
  ) {
    const base = [
      "--literal-pathspecs",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.quotePath=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "diff.ignoreSubmodules=none",
    ];
    // A clean/process driver is project code. Never silently execute it, but
    // also never disable it and show a raw-vs-filtered diff as accurate.
    const config = await processRun(
      "git",
      [...base, "config", "--null", "--get-regexp", "^filter\\."],
      context,
      false,
    );
    if (config.stopped || (config.exitCode !== 0 && config.exitCode !== 1))
      throw new Error("Git configuration could not be safely inspected.");
    {
      const approval = digest(context.id + "\0" + config.output);
      if (!approvedGitFilters.has(approval)) {
        const accepted = await options.confirmCommand(
          "Git status and diff can execute local commands through project and initialized submodule content filters. Continue only if you trust this project and its submodules.\n\nParent filter configuration:\n" +
            (config.output.replace(/\0/g, "\n") ||
              "None configured in the parent repository."),
          basename(context.root),
        );
        context.assertCurrent();
        if (!accepted)
          throw new Error(
            "Git inspection cancelled. Configured content filters were not run.",
          );
        approvedGitFilters.add(approval);
      }
    }
    return processRun("git", [...base, ...args], context, false);
  }

  async function call(payload: unknown): Promise<IdeResult> {
    const parsed = Request.safeParse(payload);
    if (!parsed.success) return failure("Invalid editor request.");
    const request = parsed.data;
    try {
      const context = await current();
      const { root, id, assertCurrent } = context;
      if (request.action === "workspace")
        return {
          ok: true,
          kind: "workspace",
          workspace: { id, label: basename(root) || root },
        };
      if (request.workspace !== id)
        return failure(
          "The project changed. Refresh the editor before continuing.",
        );
      switch (request.action) {
        case "list":
        case "read":
        case "find":
          return files(request, context);
        case "save": {
          let result: IdeResult = failure("Could not save this file.");
          const pending = writes.then(async () => {
            assertCurrent();
            result = await files(request, context);
          });
          writes = pending.catch(() => {});
          await pending;
          return result;
        }
        case "changes": {
          const status = await git(
            [
              "status",
              "--porcelain=v1",
              "-z",
              "--untracked-files=normal",
              "--ignore-submodules=none",
              "--",
              ".",
            ],
            context,
          );
          if (
            (status.exitCode !== 0 && !status.stopped) ||
            (status.stopped && !status.output.includes("\0"))
          )
            return failure("Git changes are unavailable for this project.");
          const records = status.output.split("\0");
          records.pop(); // Ignore an incomplete final record if output was capped.
          const untracked = await git(
            ["ls-files", "--others", "--exclude-standard", "-z", "--", "."],
            context,
          );
          const prefixResult = await git(
            ["rev-parse", "--show-prefix"],
            context,
          );
          if (prefixResult.exitCode !== 0)
            return failure("Git project scope is unavailable.");
          const prefix = prefixResult.output.replace(/\r?\n$/, "");
          const changes: IdeChange[] = [];
          for (let index = 0; index < records.length; index++) {
            const record = records[index];
            if (!record || record.startsWith("??")) continue;
            const repoPath = record.slice(3);
            if (repoPath.startsWith(prefix))
              changes.push({
                status: record.slice(0, 2),
                path: repoPath.slice(prefix.length),
              });
            if (/R|C/.test(record.slice(0, 2))) index++;
          }
          const branch = await git(
            ["symbolic-ref", "--short", "-q", "HEAD"],
            context,
          );
          assertCurrent();
          const newFiles = untracked.output.split("\0");
          newFiles.pop(); // Never treat a truncated trailing record as a path.
          for (const path of newFiles) changes.push({ status: "??", path });
          return {
            ok: true,
            kind: "changes",
            branch:
              branch.exitCode === 0 ? branch.output.trim() : "Detached HEAD",
            changes,
            capped: status.stopped || untracked.stopped,
          };
        }
        case "diff": {
          // Deleted files cannot be resolved, but their lexical path must still stay in scope.
          if (
            !request.path ||
            request.path.includes("\\") ||
            isAbsolute(request.path) ||
            request.path
              .split("/")
              .some((part) => part === ".." || part === ".git")
          )
            throw new Error("Invalid diff path.");
          let diff = await git(
            [
              "diff",
              "--no-ext-diff",
              "--no-textconv",
              "HEAD",
              "--",
              request.path,
            ],
            context,
          );
          if (diff.exitCode !== 0) {
            const staged = await git(
              [
                "diff",
                "--cached",
                "--no-ext-diff",
                "--no-textconv",
                "--",
                request.path,
              ],
              context,
            );
            const unstaged = await git(
              ["diff", "--no-ext-diff", "--no-textconv", "--", request.path],
              context,
            );
            diff = {
              output: staged.output + unstaged.output,
              exitCode: staged.exitCode || unstaged.exitCode,
              stopped: staged.stopped || unstaged.stopped,
            };
          }
          if (diff.stopped)
            return failure("This diff exceeds the command or output limit.");
          assertCurrent();
          if (diff.output) return { ok: true, kind: "diff", text: diff.output };
          const tracked = await git(
            ["ls-files", "--error-unmatch", "--", request.path],
            context,
          );
          if (tracked.exitCode === 0)
            return {
              ok: true,
              kind: "diff",
              text: "No net changes against HEAD. Staged and working-tree changes may cancel each other.",
            };
          const result = await files(
            { action: "read", path: request.path },
            context,
          );
          if (!result.ok || result.kind !== "file") return result;
          const file = result.file;
          return {
            ok: true,
            kind: "diff",
            text: `--- /dev/null\n+++ ${request.path}\n${file.text
              .split("\n")
              .map((line) => `+${line}`)
              .join("\n")}`,
          };
        }
        case "run": {
          if (running || commandPending)
            return failure(
              "A command is already running or awaiting confirmation.",
            );
          commandPending = true;
          try {
            if (
              !(await options.confirmCommand(request.command, basename(root)))
            )
              return failure("Command cancelled. Nothing was run.");
            assertCurrent();
            const windows = process.platform === "win32";
            const command = await processRun(
              windows ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh",
              windows
                ? ["/d", "/s", "/c", request.command]
                : ["-c", request.command],
              context,
              true,
            );
            assertCurrent();
            return { ok: true, kind: "run", ...command };
          } finally {
            commandPending = false;
          }
        }
        case "stop":
          if (running?.workspace === id) running.stop();
          return { ok: true, kind: "done" };
        case "copy":
          assertCurrent();
          options.copy(request.text);
          return { ok: true, kind: "done" };
      }
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Editor request failed.";
      // OS errors contain local absolute paths; only surface our own actionable messages.
      return failure(
        /^(?:E[A-Z]+:|The operation was aborted)/.test(message)
          ? "The file or project is no longer available. Refresh and try again."
          : message,
      );
    }
  }
  return {
    call,
    dispose() {
      disposed = true;
      running?.stop();
    },
  };
}
