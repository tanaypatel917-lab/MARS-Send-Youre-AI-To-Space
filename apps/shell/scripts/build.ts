import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export async function buildShell(outdir: string): Promise<void> {
  const root = resolve(import.meta.dir, "..");
  const rendererDir = resolve(outdir, "renderer");
  await mkdir(rendererDir, { recursive: true });
  const renderer = await Bun.build({
    entrypoints: [resolve(root, "src/renderer/app.ts")],
    outdir: rendererDir,
    naming: "renderer.js",
    target: "browser",
    format: "esm",
    minify: false,
    plugins: [
      {
        name: "ui-core-browser-projection",
        setup(build) {
          build.onResolve({ filter: /^@mars\/ui-core$/ }, () => ({
            path: resolve(root, "../../packages/ui-core/src/projection.ts"),
          }));
        },
      },
    ],
  });
  if (!renderer.success) throw new Error(renderer.logs.join("\n"));
  const main = await Bun.build({
    entrypoints: [resolve(root, "src/main/main.ts")],
    outdir,
    naming: "main.cjs",
    target: "node",
    format: "cjs",
    external: ["electron"],
  });
  if (!main.success) throw new Error(main.logs.join("\n"));
  const preload = await Bun.build({
    entrypoints: [
      resolve(root, "src/preload/preload.ts"),
      resolve(root, "src/preload/managed.ts"),
    ],
    outdir,
    naming: "[name].cjs",
    target: "node",
    format: "cjs",
    external: ["electron"],
  });
  if (!preload.success) throw new Error(preload.logs.join("\n"));
  const settingsPreload = await Bun.build({
    entrypoints: [resolve(root, "src/preload/settings.ts")],
    outdir,
    naming: "settings.cjs",
    target: "node",
    format: "cjs",
    external: ["electron"],
  });
  if (!settingsPreload.success)
    throw new Error(settingsPreload.logs.join("\n"));
  const settings = await Bun.build({
    entrypoints: [resolve(root, "src/renderer/settings.ts")],
    outdir: rendererDir,
    naming: "settings.js",
    target: "browser",
    format: "esm",
  });
  if (!settings.success) throw new Error(settings.logs.join("\n"));
  await copyFile(
    resolve(root, "src/renderer/settings.html"),
    resolve(rendererDir, "settings.html"),
  );
  await copyFile(
    resolve(root, "src/renderer/index.html"),
    resolve(rendererDir, "index.html"),
  );
  await writeFile(
    resolve(rendererDir, "shell.css"),
    [
      await readFile(resolve(root, "src/renderer/shell.css"), "utf8"),
      await readFile(resolve(root, "src/renderer/ide.css"), "utf8"),
    ].join("\n"),
  );
  await copyFile(
    resolve(root, "src/renderer/knowledge.css"),
    resolve(rendererDir, "knowledge.css"),
  );
  await copyFile(
    resolve(root, "src/renderer/team-chat.css"),
    resolve(rendererDir, "team-chat.css"),
  );
  for (const icon of ["orbit.svg", "navigation.svg", "desktop-icons.svg"])
    await copyFile(resolve(root, "assets", icon), resolve(rendererDir, icon));
  for (const face of [
    "Manrope-Variable",
    "Inter-Variable",
    "CommitMono-Regular",
    "BarlowCondensed-SemiBold",
  ]) {
    await copyFile(
      resolve(root, "assets", face + ".woff2"),
      resolve(rendererDir, face + ".woff2"),
    );
  }
  for (const family of ["Manrope", "Inter", "CommitMono", "BarlowCondensed"]) {
    await copyFile(
      resolve(root, "assets", family + "-OFL.txt"),
      resolve(outdir, family + "-OFL.txt"),
    );
  }
}

if (import.meta.main) {
  const outdir = resolve(process.argv[2] ?? "dist");
  await buildShell(outdir);
}
