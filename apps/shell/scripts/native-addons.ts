import { readdir, symlink } from "node:fs/promises";
import { join, relative } from "node:path";

export async function stagePackagedNativeAddons(
  executableDirectory: string,
  resourcesDirectory: string,
  platform = process.platform,
  arch = process.arch,
) {
  const target = `${platform}-${arch}`;
  const store = join(resourcesDirectory, "workbench", "node_modules", ".bun");
  const packages = (await readdir(store)).filter((name) =>
    name.startsWith(`@oh-my-pi+pi-natives-${target}@`),
  );
  const packageStore = packages[0];
  if (packages.length !== 1 || !packageStore)
    throw new Error(`Expected one packaged pi_natives addon for ${target}.`);
  const addonDirectory = join(
    store,
    packageStore,
    "node_modules",
    "@oh-my-pi",
    `pi-natives-${target}`,
  );
  const addons = (await readdir(addonDirectory)).filter(
    (name) => name.startsWith("pi_natives.") && name.endsWith(".node"),
  );
  if (addons.length === 0)
    throw new Error(`No packaged pi_natives addons found for ${target}.`);
  for (const addon of addons)
    await symlink(
      relative(executableDirectory, join(addonDirectory, addon)),
      join(executableDirectory, addon),
    );
}
