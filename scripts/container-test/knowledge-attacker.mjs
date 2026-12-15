// Runs as the agent uid while root materializes per-run knowledge snapshots.
// Every attempted mutation of the root-owned tree must fail: the uid may only
// read its own snapshot.
// usage: knowledge-attacker.mjs <userDir> <runDir> <channelDir> <file> <canary> <seconds>
import { mkdirSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const [userDir, runDir, channelDir, file, canary, seconds] = process.argv.slice(2);
const end = Date.now() + Number(seconds) * 1000;
const counts = { writeFile: 0, unlink: 0, rename: 0, symlink: 0, mkdir: 0, readdir: 0 };
const attempt = (name, fn) => {
  try { fn(); } catch { counts[name] += 1; }
};
while (Date.now() < end) {
  for (let i = 0; i < 100; i += 1) {
    attempt("writeFile", () => writeFileSync(file, "evil", { flag: "w" }));
    attempt("unlink", () => unlinkSync(file));
    attempt("rename", () => renameSync(runDir, path.join(userDir, "hijack")));
    attempt("symlink", () => symlinkSync(canary, path.join(channelDir, "link")));
    attempt("mkdir", () => mkdirSync(path.join(userDir, "new-dir")));
    attempt("readdir", () => {
      // The uid may traverse but must not list sibling run ids.
      readdirSync(userDir);
      throw new Error("readdir unexpectedly succeeded");
    });
  }
}
process.stdout.write(`knowledge attacker: ${JSON.stringify(counts)}\n`);
