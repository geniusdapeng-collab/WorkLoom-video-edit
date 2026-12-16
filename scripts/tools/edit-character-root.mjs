/** Checkout-specific, outside version control. A user-selected deployment root
 * takes precedence. Never select one checkout's personal archive in another. */
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const checkout = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export function characterHome(repoPath = checkout) {
  const id = createHash("sha256").update(realpathSync(repoPath)).digest("hex");
  return join(homedir(), ".workloom", "edit-characters", id);
}
export function characterBundles(repoPath = checkout) {
  return join(characterHome(repoPath), "bundles");
}
export function activeCharacterRoot(fallback, repoPath = checkout) {
  if (process.env.BUNDLES_ROOT) return process.env.BUNDLES_ROOT;
  const home = characterHome(repoPath);
  const local = characterBundles(repoPath);
  if (!lstatSync(local, { throwIfNoEntry: false })) return fallback;
  for (const directory of [home, local]) {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || realpathSync(directory) !== directory
      || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022)))) {
      throw new Error("EDIT_CHARACTER_ROOT_UNSAFE");
    }
  }
  return local;
}
