import { expect, test } from "bun:test";

import {
  mkdir,
  mkdtemp,
  readlink,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { stagePackagedNativeAddons } from "../scripts/native-addons";

test("native addon aliases resolve from Linux and macOS executable directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "mars-native-addons-"));
  try {
    const fixtures = [
      {
        platform: "linux",
        arch: "x64",
        executableDirectory: join(root, "linux", "opt", "mars"),
        resourcesDirectory: join(root, "linux", "opt", "mars", "resources"),
        addons: [
          "pi_natives.linux-x64-baseline.node",
          "pi_natives.linux-x64-modern.node",
        ],
      },
      {
        platform: "darwin",
        arch: "arm64",
        executableDirectory: join(
          root,
          "macos",
          "MARS.app",
          "Contents",
          "MacOS",
        ),
        resourcesDirectory: join(
          root,
          "macos",
          "MARS.app",
          "Contents",
          "Resources",
        ),
        addons: ["pi_natives.darwin-arm64.node"],
      },
    ];

    for (const fixture of fixtures) {
      const packageStore = `@oh-my-pi+pi-natives-${fixture.platform}-${fixture.arch}@18.20.0`;
      const addonDirectory = join(
        fixture.resourcesDirectory,
        "workbench",
        "node_modules",
        ".bun",
        packageStore,
        "node_modules",
        "@oh-my-pi",
        `pi-natives-${fixture.platform}-${fixture.arch}`,
      );
      await mkdir(fixture.executableDirectory, { recursive: true });
      await mkdir(addonDirectory, { recursive: true });
      for (const addon of fixture.addons)
        await writeFile(join(addonDirectory, addon), "native addon fixture");

      await stagePackagedNativeAddons(
        fixture.executableDirectory,
        fixture.resourcesDirectory,
        fixture.platform,
        fixture.arch,
      );

      for (const addon of fixture.addons) {
        const target = await readlink(join(fixture.executableDirectory, addon));
        expect(isAbsolute(target)).toBe(false);
        expect(target).toBe(
          relative(fixture.executableDirectory, join(addonDirectory, addon)),
        );
        expect(await realpath(join(fixture.executableDirectory, addon))).toBe(
          await realpath(join(addonDirectory, addon)),
        );
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
