// Probe one path as the agent uid (run through setpriv).
import { lstatSync, readFileSync } from "node:fs";

const target = process.argv[2];
const info = lstatSync(target);
let content = null;
try {
  if (info.isFile()) content = readFileSync(target, "utf8").slice(0, 200);
} catch {
  content = null;
}
process.stdout.write(
  JSON.stringify({
    uid: info.uid,
    gid: info.gid,
    mode: info.mode & 0o7777,
    processUid: process.getuid(),
    content,
  }),
);
