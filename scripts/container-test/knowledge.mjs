// Container test for channel-knowledge snapshots: fully root-controlled tree,
// read-only to the agent uid, per-run isolation, cleanup, and no root writes
// beneath an agent-writable workspace. Also races an agent-uid attacker against
// materialization.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const { prepareRuntimeDirs, ensureAgentDirs } = await import("/app/dist/privileges.js");
const {
  KnowledgeStore,
  clearKnowledgeSnapshot,
  materializeKnowledgeSnapshot,
  resetKnowledgeSnapshots,
} = await import("/app/dist/knowledge.js");

const WS = "/app/workspaces";
const STATE = "/app/agent-state";
const DATA = "/app/data";
const CANARY = "/canary";
const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
const SETPRIV = (uid) => [
  `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--inh-caps=-all",
  "--bounding-set=-all", "--no-new-privs", "--",
];
function probe(uid, cmd, p) {
  const r = spawnSync("setpriv", [...SETPRIV(uid), "node", "/test/probe.mjs", cmd, p], {
    encoding: "utf8",
    env: { PATH: process.env.PATH },
  });
  try { return JSON.parse(r.stdout.trim()); } catch { return { ok: false, code: `probe-failed:${r.stderr}` }; }
}
function snapshot(dir) {
  const out = [];
  const walk = (d) => {
    const s = lstatSync(d);
    out.push(`${d} uid=${s.uid} gid=${s.gid} mode=${s.mode & 0o7777} size=${s.size} mtime=${s.mtimeMs} ctime=${s.ctimeMs}`);
    if (s.isDirectory()) for (const e of readdirSync(d).sort()) walk(path.join(d, e));
  };
  walk(dir);
  return out.join("\n");
}
function makeCanary() {
  mkdirSync(CANARY, { recursive: true, mode: 0o755 });
  chownSync(CANARY, 0, 0);
  chmodSync(CANARY, 0o755);
  writeFileSync(path.join(CANARY, "sentinel"), "root-only data\n", { mode: 0o600 });
}

await prepareRuntimeDirs({ dataDir: DATA, workspacesDir: WS, log: () => undefined });
await resetKnowledgeSnapshots(STATE);
makeCanary();
const canaryBefore = snapshot(CANARY);

const uid = 20011;
await ensureAgentDirs({
  slackUserId: "UK",
  uid,
  workspaceDir: path.join(WS, "UK"),
  log: () => undefined,
});

const store = new KnowledgeStore(
  path.join(DATA, "knowledge-race.json"),
  path.join(DATA, "knowledge-race"),
);
await store.init();
const entry = await store.add("C1", "U1", "guide.md", Buffer.from("root knowledge"));

const runId = "race-one";
const first = await materializeKnowledgeSnapshot({
  store,
  channelId: "C1",
  uid,
  runId,
  stateDir: STATE,
});
check("one snapshot file materialized", first.files.length === 1);
const file = first.files[0].path;
const root = path.join(STATE, "knowledge", String(uid));
const runDir = path.join(root, runId);
const channelDir = path.join(runDir, "C1");
check("snapshot is under the root-controlled agent-state tree", file.startsWith(path.join(root, runId) + path.sep));
check("snapshot is not under an agent-writable workspace", !file.startsWith(WS + path.sep));
const fsStat = lstatSync(file);
const dirStat = lstatSync(channelDir);
const userStat = lstatSync(root);
check("file is root-owned 0440 with the agent uid as group", fsStat.uid === 0 && fsStat.gid === uid && (fsStat.mode & 0o7777) === 0o440, `${fsStat.uid}:${fsStat.gid} ${(fsStat.mode & 0o7777).toString(8)}`);
check("run/channel dirs are root-owned 0750", dirStat.uid === 0 && dirStat.gid === uid && (dirStat.mode & 0o7777) === 0o750);
check("uid dir is root-owned 0710 (sibling run ids are not listable)", userStat.uid === 0 && (userStat.mode & 0o7777) === 0o710);

const read = probe(uid, "read", file);
check("agent can read its own snapshot", read.ok && read.text === "root knowledge", JSON.stringify(read));
const list = probe(uid, "list", root);
check("agent cannot list sibling run directories", !list.ok && list.code === "EACCES", JSON.stringify(list));
const writeExisting = probe(uid, "write", file);
check("agent cannot overwrite the snapshot file", !writeExisting.ok && ["EACCES", "EEXIST"].includes(writeExisting.code), JSON.stringify(writeExisting));
const writeNew = probe(uid, "write", path.join(channelDir, "evil.txt"));
check("agent cannot create files in the snapshot directory", !writeNew.ok, JSON.stringify(writeNew));

// Race: root materializes/clears other run ids while the agent uid attacks the
// first run's root-owned paths.
const attacker = spawn(
  "setpriv",
  [...SETPRIV(uid), "node", "/test/knowledge-attacker.mjs", root, runDir, channelDir, file, CANARY, "3"],
  { env: { PATH: process.env.PATH }, stdio: ["ignore", "inherit", "inherit"] },
);
await new Promise((r) => setTimeout(r, 200));
for (let i = 0; i < 40; i += 1) {
  const snap = await materializeKnowledgeSnapshot({
    store,
    channelId: "C1",
    uid,
    runId: `race-other-${i}`,
    stateDir: STATE,
  });
  if (snap.files.length === 1) {
    await clearKnowledgeSnapshot({ uid, runId: `race-other-${i}`, stateDir: STATE });
  }
}
await new Promise((r) => (attacker.exitCode !== null ? r() : attacker.once("close", r)));
check("canary untouched during the knowledge race", snapshot(CANARY) === canaryBefore);
const afterAttacker = readFileSync(file, "utf8");
check("snapshot content survived the attacker", afterAttacker === "root knowledge", afterAttacker);
const afterStat = lstatSync(file);
check("snapshot still root-owned 0440 after the attack", afterStat.uid === 0 && (afterStat.mode & 0o7777) === 0o440);
check("snapshot file still exists under the run tree", lstatSync(file).isFile());

await clearKnowledgeSnapshot({ uid, runId, stateDir: STATE });
check("run snapshot is removed after the run", (() => { try { lstatSync(runDir); return false; } catch { return true; } })());
check("no knowledge directory was written into the workspace", (() => { try { lstatSync(path.join(WS, "UK", "uploads", "knowledge")); return false; } catch { return true; } })());
check("canary still untouched", snapshot(CANARY) === canaryBefore);
const stale = await materializeKnowledgeSnapshot({ store, channelId: "C1", uid, runId: "stale", stateDir: STATE });
await resetKnowledgeSnapshots(STATE);
check("startup cleanup removes a stale run tree", (() => { try { lstatSync(stale.files[0].path); return false; } catch { return true; } })());

const failed = results.filter((x) => !x).length;
console.log(failed === 0 ? `ALL ${results.length} KNOWLEDGE CHECKS PASSED` : `${failed} KNOWLEDGE CHECK(S) FAILED`);
process.exit(failed === 0 ? 0 : 1);
