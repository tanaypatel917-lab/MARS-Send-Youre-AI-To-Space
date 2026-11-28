import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createIde } from "../src/main/ide";
import { IDE_FILE_HELPER } from "../src/main/ide-files";
import type { IdeApi, IdeResult } from "../src/shared/ide";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), "mars-ide-test-"));
  roots.push(root);
  return root;
}
async function workspace(ide: IdeApi) {
  const result = await ide.call({ action: "workspace" });
  if (!result.ok || result.kind !== "workspace")
    throw Error(JSON.stringify(result));
  return result.workspace.id;
}
async function git(root: string, ...args: string[]) {
  const child = Bun.spawn(["git", "-C", root, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "IDE test fixture",
      GIT_AUTHOR_EMAIL: "ide-test@example.test",
      GIT_COMMITTER_NAME: "IDE test fixture",
      GIT_COMMITTER_EMAIL: "ide-test@example.test",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, output, error] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code) throw Error(error);
  return output;
}

test("local files are scoped, size-bounded and hash checked; concurrent saves cannot overwrite one another", async () => {
  const root = await directory(),
    outside = await directory();
  await writeFile(join(root, "main.ts"), "const answer = 1;\r\n");
  await chmod(join(root, "main.ts"), 0o751);
  await writeFile(join(outside, "secret.txt"), "outside");
  await symlink(outside, join(root, "linked"));
  const ide = createIde({
    context: () => ({ root }),
    confirmCommand: async () => false,
    copy() {},
  });
  try {
    const id = await workspace(ide);
    for (const path of [
      "../secret.txt",
      "/etc/passwd",
      "linked/secret.txt",
      ".git/config",
      "a\\b",
    ])
      expect((await ide.call({ action: "read", workspace: id, path })).ok).toBe(
        false,
      );
    const read = await ide.call({
      action: "read",
      workspace: id,
      path: "main.ts",
    });
    if (!read.ok || read.kind !== "file") throw Error("read failed");
    expect(read.file.text).toBe("const answer = 1;\r\n");
    const results = await Promise.all(
      ["first\r\n", "second\r\n"].map((text) =>
        ide.call({
          action: "save",
          workspace: id,
          path: "main.ts",
          hash: read.file.hash,
          text,
        }),
      ),
    );
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await readFile(join(root, "main.ts"), "utf8")).toBe(
      results[0]?.ok ? "first\r\n" : "second\r\n",
    );
    expect((await lstat(join(root, "main.ts"))).mode & 0o777).toBe(0o751);
    expect(
      (await readdir(root)).filter((name) => name.startsWith(".mars-ide-")),
    ).toEqual([]);
    await writeFile(join(root, "big.txt"), "x".repeat(512 * 1024 + 1));
    expect(
      (await ide.call({ action: "read", workspace: id, path: "big.txt" })).ok,
    ).toBe(false);
  } finally {
    ide.dispose();
  }
});

async function helper(root: string, request: object, prelude: string) {
  const identity = await lstat(root);
  const child = Bun.spawn(
    ["node", "--eval", prelude + "\n" + IDE_FILE_HELPER],
    {
      cwd: root,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    },
  );
  child.stdin.write(
    JSON.stringify({
      ...request,
      identity: { dev: String(identity.dev), ino: String(identity.ino) },
    }),
  );
  child.stdin.end();
  const output = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  return JSON.parse(output) as IdeResult;
}

test("partial-write failure leaves original bytes intact and removes only its temporary file", async () => {
  const root = await directory();
  const original = "original\r\n";
  await writeFile(join(root, "main.txt"), original);
  const result = await helper(
    root,
    {
      action: "save",
      path: "main.txt",
      text: "replacement",
      hash: createHash("sha256").update(original).digest("hex"),
    },
    `const fakeFs = require("node:fs"); const realWrite = fakeFs.writeSync; fakeFs.writeSync = (fd) => { realWrite(fd, Buffer.from("partial")); throw Error("ENOSPC: fixture disk full"); };`,
  );
  expect(result.ok).toBe(false);
  expect(await readFile(join(root, "main.txt"), "utf8")).toBe(original);
  expect(await readdir(root)).toEqual(["main.txt"]);
});

test("swapping an ancestor for an outside symlink cannot redirect a file open", async () => {
  const root = await directory(),
    outside = await directory();
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "main.txt"), "inside");
  await writeFile(join(outside, "main.txt"), "outside-secret");
  const prelude = `const raceFs = require("node:fs"); const originalOpen = raceFs.openSync; raceFs.openSync = function(name, ...args) { if (name === "main.txt") { raceFs.renameSync(${JSON.stringify(join(root, "src"))}, ${JSON.stringify(join(root, "moved"))}); raceFs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(join(root, "src"))}); } return originalOpen.call(this, name, ...args); };`;
  const result = await helper(
    root,
    { action: "read", path: "src/main.txt" },
    prelude,
  );
  expect(result).toMatchObject({
    ok: true,
    kind: "file",
    file: { text: "inside" },
  });
});

test.skipIf(process.platform !== "linux")(
  "atomic saves preserve explicit POSIX ACL entries",
  async () => {
    const root = await directory();
    const file = join(root, "shared.txt");
    await writeFile(file, "original\n");
    const script = `import os,struct,sys\np=sys.argv[1]\nif sys.argv[2]=='set':\n entries=[(1,6,4294967295),(2,4,65534),(4,4,4294967295),(16,4,4294967295),(32,0,4294967295)]\n os.setxattr(p,'system.posix_acl_access',struct.pack('<I',2)+b''.join(struct.pack('<HHI',*e) for e in entries))\nprint(os.getxattr(p,'system.posix_acl_access').hex())`;
    const acl = async (action: string) => {
      const child = Bun.spawn(["python3", "-c", script, file, action], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = await new Response(child.stdout).text();
      expect(await child.exited).toBe(0);
      return output;
    };
    const before = await acl("set");
    const ide = createIde({
      context: () => ({ root }),
      confirmCommand: async () => false,
      copy() {},
    });
    try {
      const id = await workspace(ide);
      const result = await ide.call({
        action: "read",
        workspace: id,
        path: "shared.txt",
      });
      if (!result.ok || result.kind !== "file") throw Error("read failed");
      expect(
        (
          await ide.call({
            action: "save",
            workspace: id,
            path: "shared.txt",
            hash: result.file.hash,
            text: "updated\n",
          })
        ).ok,
      ).toBe(true);
      expect(await acl("get")).toBe(before);
      expect(await readFile(file, "utf8")).toBe("updated\n");
    } finally {
      ide.dispose();
    }
  },
);

test("Git inspection requires consent for execution filters and scopes subfolder changes and literal paths", async () => {
  const root = await directory(),
    project = join(root, "app");
  await mkdir(project);
  await git(root, "init", "--initial-branch=main");
  await writeFile(join(root, "outside.txt"), "OUTSIDE_MARKER\n");
  await writeFile(join(project, "main.txt"), "original\n");
  await git(root, "add", ".");
  await git(root, "commit", "-m", "fixture");
  await writeFile(join(project, "main.txt"), "updated\n");
  await mkdir(join(project, "new"));
  await writeFile(join(project, "new", "fresh.txt"), "fresh\n");
  await writeFile(join(root, "outside.txt"), "PRIVATE_CHANGED_OUTSIDE\n");
  await writeFile(join(project, ".gitattributes"), "*.txt filter=probe\n");
  const marker = join(root, "filter-ran");
  await appendFile(
    join(root, ".git", "config"),
    `\n[filter "probe"]\n\tclean = "echo FILTER_DIAGNOSTIC >&2; touch '${marker}'; cat"\n\trequired = true\n`,
  );
  let approve = false;
  const ide = createIde({
    context: () => ({ root: project }),
    confirmCommand: async (command) =>
      approve && command.startsWith("Git status and diff"),
    copy() {},
  });
  try {
    const id = await workspace(ide);
    expect((await ide.call({ action: "changes", workspace: id })).ok).toBe(
      false,
    );
    expect(await Bun.file(marker).exists()).toBe(false);
    approve = true;
    const changes = await ide.call({ action: "changes", workspace: id });
    expect(changes).toMatchObject({
      ok: true,
      kind: "changes",
      changes: expect.arrayContaining([
        { path: "main.txt", status: " M" },
        { path: "new/fresh.txt", status: "??" },
      ]),
    });
    const diff = await ide.call({
      action: "diff",
      workspace: id,
      path: "main.txt",
    });
    expect(diff.ok && diff.kind === "diff" && diff.text).toContain("+updated");
    expect(JSON.stringify(changes)).not.toContain("FILTER_DIAGNOSTIC");
    expect(JSON.stringify(diff)).not.toContain("FILTER_DIAGNOSTIC");
    const outsideDiff = await ide.call({
      action: "diff",
      workspace: id,
      path: ":(top)outside.txt",
    });
    expect(JSON.stringify(outsideDiff)).not.toContain(
      "PRIVATE_CHANGED_OUTSIDE",
    );
    expect(await Bun.file(marker).exists()).toBe(true);
    expect(
      await ide.call({ action: "run", workspace: id, command: "touch denied" }),
    ).toMatchObject({ ok: false });
    expect(await Bun.file(join(project, "denied")).exists()).toBe(false);
  } finally {
    ide.dispose();
  }
});

test("a tracked file whose staged and unstaged edits cancel is not presented as a new file", async () => {
  const root = await directory();
  await git(root, "init", "--initial-branch=main");
  await writeFile(join(root, "main.txt"), "original\n");
  await git(root, "add", ".");
  await git(root, "commit", "-m", "fixture");
  await writeFile(join(root, "main.txt"), "staged\n");
  await git(root, "add", ".");
  await writeFile(join(root, "main.txt"), "original\n");
  const ide = createIde({
    context: () => ({ root }),
    confirmCommand: async (command) =>
      command.startsWith("Git status and diff"),
    copy() {},
  });
  try {
    const result = await ide.call({
      action: "diff",
      workspace: await workspace(ide),
      path: "main.txt",
    });
    expect(result.ok && result.kind === "diff" && result.text).toContain(
      "No net changes",
    );
  } finally {
    ide.dispose();
  }
});

test("new-file-only submodule dirtiness is visible and submodule filters require explicit consent", async () => {
  const root = await directory(),
    vendor = join(root, "vendor");
  await mkdir(vendor);
  await git(vendor, "init", "--initial-branch=main");
  await writeFile(join(vendor, "main.txt"), "original\n");
  await writeFile(join(vendor, ".gitattributes"), "*.txt filter=probe\n");
  await git(vendor, "add", ".");
  await git(vendor, "commit", "-m", "vendor fixture");
  const head = (await git(vendor, "rev-parse", "HEAD")).trim();
  await git(root, "init", "--initial-branch=main");
  await writeFile(
    join(root, ".gitmodules"),
    '[submodule "vendor"]\n path = vendor\n url = fixture\n',
  );
  await git(root, "add", ".gitmodules");
  await git(
    root,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${head},vendor`,
  );
  await git(root, "commit", "-m", "parent fixture");
  await writeFile(join(vendor, "new.txt"), "new\n");
  const marker = join(root, "filter-ran");
  await appendFile(
    join(vendor, ".git", "config"),
    `\n[filter "probe"]\n clean = "touch '${marker}'; cat"\n`,
  );
  let approve = false;
  const prompts: string[] = [];
  const ide = createIde({
    context: () => ({ root }),
    confirmCommand: async (command) => {
      prompts.push(command);
      return approve;
    },
    copy() {},
  });
  try {
    const id = await workspace(ide);
    expect((await ide.call({ action: "changes", workspace: id })).ok).toBe(
      false,
    );
    expect(prompts[0]).toContain("submodules");
    expect(await Bun.file(marker).exists()).toBe(false);
    approve = true;
    expect(await ide.call({ action: "changes", workspace: id })).toMatchObject({
      ok: true,
      kind: "changes",
      changes: expect.arrayContaining([{ path: "vendor", status: " M" }]),
    });
    await writeFile(join(vendor, "main.txt"), "modified\n");
    const diff = await ide.call({
      action: "diff",
      workspace: id,
      path: "vendor",
    });
    expect(diff.ok && diff.kind === "diff" && diff.text).toContain("dirty");
    expect((await ide.call({ action: "changes", workspace: id })).ok).toBe(
      true,
    );
    expect(await Bun.file(marker).exists()).toBe(true);
  } finally {
    ide.dispose();
  }
});
