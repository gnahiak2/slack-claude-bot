// Seed a data/workspaces/agent-state layout using the origin/main image.
// Run inside that image as root with the usual compose mounts.
import { readFileSync, lstatSync } from "node:fs";
import path from "node:path";

const { prepareRuntimeDirs, ensureAgentDirs, putUploadAsAgent } = await import(
  "/app/dist/privileges.js"
);
const { parseKeysFile } = await import("/app/dist/keys.js");
const { UserStore, SessionStore } = await import("/app/dist/store.js");
const { PrefsStore } = await import("/app/dist/prefs.js");
const { UsageStore } = await import("/app/dist/usage.js");
const { DedupeStore } = await import("/app/dist/dedupe.js");
const { UidStore } = await import("/app/dist/uids.js");

const DATA = "/app/data";
const WS = "/app/workspaces";
const API_TOKEN = "sk-ant-api03-upgrade-seed-api-token-0123456789";
const OAUTH_TOKEN = "sk-ant-oat01-upgrade-seed-oauth-token-0123456789";

const ring = parseKeysFile(readFileSync("/run/secrets/encryption_keys", "utf8"));
await prepareRuntimeDirs({ dataDir: DATA, workspacesDir: WS, log: console.log });

const users = new UserStore(path.join(DATA, "users.json"), ring);
const sessions = new SessionStore(path.join(DATA, "sessions.json"));
const prefs = new PrefsStore(path.join(DATA, "prefs.json"));
const usage = new UsageStore(path.join(DATA, "usage.json"));
const dedupe = new DedupeStore(path.join(DATA, "dedupe.json"));
const uids = new UidStore(path.join(DATA, "uids.json"));
await Promise.all([
  users.init(),
  sessions.init(),
  prefs.init(),
  usage.init(),
  dedupe.init(),
  uids.init(),
]);

await users.setToken("U1", API_TOKEN);
await users.setToken("U2", OAUTH_TOKEN);
await sessions.set("C1:1.0:U1", "sess-seed-u1", "U1");
await sessions.set("D1:2.0:U2", "sess-seed-u2", "U2");
await prefs.setModel("U1", "claude-sonnet-5-5");
await prefs.setFooter("U1", "full");
await usage.record("U1", {
  outcome: "ok",
  model: "claude-sonnet-5-5",
  usage: {
    inputTokens: 120,
    outputTokens: 30,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.002,
    turns: 1,
    apiDurationMs: 120,
    generationMs: 80,
    timedOutputTokens: 30,
    models: [],
  },
  billed: true,
});
await dedupe.claim("C1:1.0");

const uid1 = await uids.uidFor("U1");
const uid2 = await uids.uidFor("U2");
await ensureAgentDirs({ slackUserId: "U1", uid: uid1, workspaceDir: path.join(WS, "U1") });
await ensureAgentDirs({ slackUserId: "U2", uid: uid2, workspaceDir: path.join(WS, "U2") });
await putUploadAsAgent({
  uid: uid1,
  workspaceDir: path.join(WS, "U1"),
  ts: "1700000000.000100",
  name: "seed.txt",
  data: Buffer.from("seed upload for U1\n"),
});
await putUploadAsAgent({
  uid: uid2,
  workspaceDir: path.join(WS, "U2"),
  ts: "1700000000.000200",
  name: "seed.txt",
  data: Buffer.from("seed upload for U2\n"),
});

for (const [user, uid] of [["U1", uid1], ["U2", uid2]]) {
  const ws = lstatSync(path.join(WS, user));
  const state = lstatSync(path.join("/app/agent-state", String(uid)));
  console.log(
    `SEED ${user} uid=${uid} workspace=${ws.uid}:${ws.gid} state=${state.uid}:${state.gid}`,
  );
}
console.log(`SEED ok users=2 uids=${uid1},${uid2}`);
