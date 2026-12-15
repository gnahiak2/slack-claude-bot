// Walk the agent's own directories as that uid and report any root-owned entry.
// Run through setpriv; the bot itself has no CAP_DAC_OVERRIDE.
import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";

const roots = process.argv.slice(2);
const rootOwned = [];
let entries = 0;
const walk = (dir) => {
  const info = lstatSync(dir);
  entries += 1;
  if (info.uid === 0) rootOwned.push(dir);
  if (info.isDirectory()) {
    for (const entry of readdirSync(dir)) walk(path.join(dir, entry));
  }
};
for (const root of roots) walk(root);
process.stdout.write(JSON.stringify({ entries, rootOwned }));
