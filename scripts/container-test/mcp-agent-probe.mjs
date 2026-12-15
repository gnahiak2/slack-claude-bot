// Runs as the agent uid (through setpriv, like a real Claude run) and reports
// what that process can see: its environment, its arguments, any of its files
// that contain the fake Slack token, and whether it can read /app/data.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const TOKEN = "fake-slack-user-token-container-test-9f2";
const [workspace, state] = process.argv.slice(2);

const hits = [];
function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile()) {
      try {
        if (readFileSync(full, "utf8").includes(TOKEN)) hits.push(full);
      } catch {
        /* unreadable is fine */
      }
    }
  }
}
for (const root of [workspace, state]) walk(root);

let dataReadable = false;
try {
  readdirSync("/app/data");
  dataReadable = true;
} catch {
  dataReadable = false;
}

process.stdout.write(
  `${JSON.stringify({
    uid: process.getuid?.(),
    env: { ...process.env },
    argv: process.argv.slice(1),
    hits,
    dataReadable,
  })}\n`,
);
