/**
 * A short-lived Node process pins each traversed directory as its cwd. Unlike
 * pathname prechecks, chdir + inode validation cannot follow an ancestor swap
 * between validation and a later file open/atomic rename. The desktop process
 * never changes cwd. No project code is loaded or evaluated here.
 */
export const IDE_FILE_HELPER = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const childProcess = require("node:child_process");
const MAX = 512 * 1024;
const ignored = new Set([".git", "node_modules", ".venv", "__pycache__", "dist", "build", ".next"]);
const hash = data => crypto.createHash("sha256").update(data).digest("hex");
const same = (a, b) => String(a.dev) === String(b.dev) && String(a.ino) === String(b.ino);
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { input += chunk; if (input.length > 4 * MAX) process.exit(1); });
process.stdin.on("end", () => {
  let response;
  try {
    const request = JSON.parse(input);
    const root = process.cwd();
    const rootInfo = fs.statSync(".");
    if (!same(rootInfo, request.identity)) throw Error("The project folder changed. Refresh the IDE.");
    function enter(input, directory = false) {
      if (typeof input !== "string" || input.includes("\0") || input.includes("\\") || path.isAbsolute(input)) throw Error("Invalid project path.");
      const parts = input.split("/").filter(part => part && part !== ".");
      if (parts.some(part => part === ".." || part === ".git")) throw Error("Invalid project path.");
      process.chdir(root);
      if (!same(fs.statSync("."), rootInfo)) throw Error("The project folder changed. Refresh the IDE.");
      const name = directory ? "." : parts.pop();
      if (!name) throw Error("Choose a text file.");
      for (const part of parts) {
        const expected = fs.lstatSync(part);
        if (!expected.isDirectory() || expected.isSymbolicLink()) throw Error("Symbolic links cannot be opened in the IDE.");
        process.chdir(part);
        if (!same(fs.statSync("."), expected)) throw Error("The project folder changed. Refresh the IDE.");
      }
      return name;
    }
    function opened(name) {
      const expected = fs.lstatSync(name);
      if (!expected.isFile() || expected.isSymbolicLink() || expected.nlink !== 1) throw Error("Only regular, non-linked text files can be opened.");
      const fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      try {
        const info = fs.fstatSync(fd);
        if (!same(info, expected) || !info.isFile() || info.nlink !== 1) throw Error("The file changed. Refresh and try again.");
        if (info.size > MAX) throw Error("This file exceeds the 512 KB editor limit.");
        const buffer = Buffer.alloc(MAX + 1);
        let total = 0;
        while (total < buffer.length) {
          const count = fs.readSync(fd, buffer, total, buffer.length - total, total);
          if (!count) break;
          total += count;
        }
        if (total > MAX) throw Error("This file exceeds the 512 KB editor limit.");
        const bytes = buffer.subarray(0, total);
        if (bytes.includes(0)) throw Error("Binary files cannot be edited.");
        let text;
        try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
        catch { throw Error("Only UTF-8 text files can be edited."); }
        return { text, hash: hash(bytes), info };
      } finally { fs.closeSync(fd); }
    }
    function read(input) { const file = opened(enter(input)); return { path: input, text: file.text, hash: file.hash }; }
    switch (request.action) {
      case "read": response = { ok: true, kind: "file", file: read(request.path) }; break;
      case "list": {
        enter(request.path, true);
        const entries = fs.readdirSync(".", { withFileTypes: true }).filter(entry => !ignored.has(entry.name) && !entry.isSymbolicLink() && (entry.isFile() || entry.isDirectory())).sort((a,b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
        response = { ok: true, kind: "list", capped: entries.length > 2000, entries: entries.slice(0,2000).map(entry => ({ path: [request.path, entry.name].filter(Boolean).join("/"), name: entry.name, directory: entry.isDirectory() })) };
        break;
      }
      case "save": {
        const name = enter(request.path);
        const before = opened(name);
        if (before.hash !== request.hash) throw Error("This file changed on disk. Copy your edits, then close and reopen the file before saving.");
        const bytes = Buffer.from(request.text, "utf8");
        if (bytes.length > MAX || bytes.includes(0)) throw Error("Save requires UTF-8 text under 512 KB.");
        const temporary = ".mars-ide-" + crypto.randomUUID() + ".tmp";
        let fd;
        try {
          fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), before.info.mode & 0o777);
          // Preserve explicit ACLs/xattrs, not just Unix permission bits. Only
          // trusted system cp is executed, with already-open source/target fds.
          const metadata = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
          try {
            if (!same(fs.fstatSync(metadata), before.info)) throw Error("The file changed during save.");
            const args = process.platform === "darwin"
              ? ["-p", "/dev/fd/3", "/dev/fd/4"]
              : ["--attributes-only", "--preserve=mode,ownership,xattr", "--dereference", "--", "/dev/fd/3", "/dev/fd/4"];
            const copy = childProcess.spawnSync("/bin/cp", args, { stdio: ["ignore", "ignore", "pipe", metadata, fd], timeout: 5000, maxBuffer: 8192, env: { PATH: "/usr/bin:/bin", LANG: "C" } });
            if (copy.status !== 0) throw Error("File permissions or extended attributes could not be preserved. The original was not changed.");
          } finally { fs.closeSync(metadata); }
          let offset = 0;
          while (offset < bytes.length) {
            const count = fs.writeSync(fd, bytes, offset, bytes.length - offset, offset);
            if (!count) throw Error("The save could not complete. The original was not changed.");
            offset += count;
          }
          fs.ftruncateSync(fd, bytes.length);
          // macOS fdescfs can mask mode bits on a read-only /dev/fd source.
          // Restore the real inode mode; the metadata copy already kept ACLs.
          fs.fchmodSync(fd, before.info.mode & 0o777);
          fs.fsyncSync(fd);
          fs.closeSync(fd); fd = undefined;
          const latest = opened(name);
          if (!same(latest.info, before.info) || latest.hash !== before.hash) throw Error("This file changed during save. Your edits have not replaced it.");
          fs.renameSync(temporary, name);
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
          try { fs.unlinkSync(temporary); } catch {}
        }
        response = { ok: true, kind: "file", file: { path: request.path, text: request.text, hash: hash(bytes) } };
        break;
      }
      case "find": {
        const matches = [], queue = [""];
        let visited = 0, scanned = 0, capped = false;
        const needle = request.query.toLowerCase();
        while (queue.length && matches.length < 100 && visited < 10000 && scanned < 8 * 1024 * 1024) {
          const directory = queue.shift();
          let entries;
          try { enter(directory, true); entries = fs.readdirSync(".", { withFileTypes: true }); } catch { continue; }
          for (const entry of entries) {
            if (++visited > 10000) { capped = true; break; }
            if (ignored.has(entry.name) || entry.isSymbolicLink()) continue;
            const filePath = [directory, entry.name].filter(Boolean).join("/");
            if (entry.isDirectory()) { queue.push(filePath); continue; }
            if (!entry.isFile()) continue;
            if (!request.contents) {
              if (filePath.toLowerCase().includes(needle)) matches.push({ path: filePath, line: 1, text: "" });
            } else {
              try {
                const file = read(filePath); scanned += Buffer.byteLength(file.text);
                const lines = file.text.split(/\r?\n/);
                for (let index = 0; index < lines.length && matches.length < 100; index++) if (lines[index].toLowerCase().includes(needle)) matches.push({ path: filePath, line: index + 1, text: lines[index].slice(0,300) });
              } catch {}
            }
            if (matches.length >= 100 || scanned >= 8 * 1024 * 1024) { capped = true; break; }
          }
        }
        response = { ok: true, kind: "find", matches, capped: capped || queue.length > 0 };
        break;
      }
      default: throw Error("Invalid file operation.");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "File operation failed.";
    response = { ok: false, error: /^E[A-Z]+:/.test(message) ? "The file or project is no longer available. Refresh and try again." : message };
  }
  process.stdout.write(JSON.stringify(response));
});
`;
