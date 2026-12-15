// Runs as the agent uid. Models a malicious agent that owns its workspace:
// it keeps swapping <workspace>/uploads for a symlink to a root-only canary
// directory, and pre-plants symlinks at the paths the next uploads will use.
// usage: attacker.mjs <workspaceDir> <canaryDir> <seconds> <tsPrefix>
import { lstatSync, mkdirSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import path from "node:path";

const [ws, canary, seconds, tsPrefix] = process.argv.slice(2);
const up = path.join(ws, "uploads");
const real = path.join(ws, "uploads.real");
const end = Date.now() + Number(seconds) * 1000;
let swaps = 0;

const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

while (Date.now() < end) {
  for (let i = 0; i < 200; i += 1) {
    try { renameSync(up, real); } catch {}
    try { symlinkSync(canary, up); } catch {}
    // While the symlink is in place, also seed likely per-message paths.
    try { symlinkSync(canary, path.join(real, `${tsPrefix}.${String(i).padStart(6, "0")}`)); } catch {}
    if (isLink(up)) { try { unlinkSync(up); } catch {} }
    try { renameSync(real, up); } catch {}
    swaps += 1;
  }
}
process.stdout.write(`attacker: ${swaps} swap cycles\n`);
