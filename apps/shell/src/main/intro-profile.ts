import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Only a newly installed profile gets a pending marker. Never infer "new" from a missing seen flag. */
export async function prepareIntroProfile(directory: string) {
  const pending = "welcome-intro.pending";
  const seen = "welcome-intro.seen";
  let available = false;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const files = await readdir(directory);
    if (!files.includes(seen)) {
      if (files.includes(pending)) available = true;
      else if (
        ![
          "setup-journal.json",
          "local-workbench",
          "assistant-history",
          "Preferences",
          "Local State",
        ].some((old) => files.includes(old))
      ) {
        await writeFile(join(directory, pending), "", {
          flag: "wx",
          mode: 0o600,
        });
        available = true;
      }
    }
  } catch {
    // An unreadable profile always gets the normal static welcome.
  }
  let claimed = false;
  return {
    claim() {
      if (!available || claimed) return false;
      claimed = true;
      return true;
    },
    async finish() {
      if (!claimed || !available) return;
      available = false;
      await rename(join(directory, pending), join(directory, seen)).catch(
        () => {},
      );
    },
  };
}
