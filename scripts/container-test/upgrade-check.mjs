// Verify a data/workspaces/agent-state layout with the mounted image's code.
// Run inside the image as root with the usual compose mounts.
import { spawnSync } from "node:child_process";
import { readFileSync, lstatSync } from "node:fs";
import path from "node:path";

const { prepareRuntimeDirs } = await import("/app/dist/privileges.js");
const { parseKeysFile } = await import("/app/dist/keys.js");
const { UserStore, SessionStore } = await import("/app/dist/store.js");
const { PrefsStore } = await import("/app/dist/prefs.js");
const { UidStore } = await import("/app/dist/uids.js");

const DATA = "/app/data";
const WS = "/app/workspaces";
const API_TOKEN = "sk-ant-api03-upgrade-seed-api-token-0123456789";
const OAUTH_TOKEN = "sk-ant-oat01-upgrade-seed-oauth-token-0123456789";

const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
function probe(uid, target) {
  const child = spawnSync(
    "setpriv",
    [
      `--reuid=${uid}`,
      `--regid=${uid}`,
      "--clear-groups",
      "--inh-caps=-all",
      "--bounding-set=-all",
      "--no-new-privs",
      "--",
      process.execPath,
      "/test/upgrade-probe.mjs",
      target,
    ],
    { encoding: "utf8" },
  );
  try {
    return JSON.parse(child.stdout.trim());
  } catch {
    return { error: child.stderr.trim(), status: child.status };
  }
}

const ring = parseKeysFile(readFileSync("/run/secrets/encryption_keys", "utf8"));
await prepareRuntimeDirs({ dataDir: DATA, workspacesDir: WS, log: console.log });

const users = new UserStore(path.join(DATA, "users.json"), ring);
const sessions = new SessionStore(path.join(DATA, "sessions.json"));
const prefs = new PrefsStore(path.join(DATA, "prefs.json"));
const uids = new UidStore(path.join(DATA, "uids.json"));
await Promise.all([users.init(), sessions.init(), prefs.init(), uids.init()]);

check("credential store loads", true);
check("U1 API credential decrypts", (await users.getToken("U1")) === API_TOKEN);
check("U2 OAuth credential decrypts", (await users.getToken("U2")) === OAUTH_TOKEN);
check("session store loads", sessions.get("C1:1.0:U1")?.sessionId === "sess-seed-u1");
check("prefs store loads", prefs.getModel("U1") === "claude-sonnet-5-5");
const uid1 = await uids.uidFor("U1");
const uid2 = await uids.uidFor("U2");
check("uid map loads", uid1 === 20000 && uid2 === 20001, `${uid1},${uid2}`);

for (const [user, uid] of [["U1", uid1], ["U2", uid2]]) {
  const ws = lstatSync(path.join(WS, user));
  const state = lstatSync(path.join("/app/agent-state", String(uid)));
  check(
    `${user} workspace keeps its uid`,
    ws.uid === uid && (ws.mode & 0o7777) === 0o710,
    `${ws.uid}:${ws.gid} ${(ws.mode & 0o7777).toString(8)}`,
  );
  check(
    `${user} state keeps its uid`,
    state.uid === uid && (state.mode & 0o7777) === 0o710,
    `${state.uid}:${state.gid} ${(state.mode & 0o7777).toString(8)}`,
  );
  const uploads = path.join(WS, user, "uploads", user === "U1" ? "1700000000.000100" : "1700000000.000200", "seed.txt");
  const file = probe(uid, uploads);
  check(
    `${user} upload belongs to its uid and is readable by it`,
    file.uid === uid &&
      file.processUid === uid &&
      (file.mode & 0o7777) === 0o600 &&
      typeof file.content === "string" &&
      file.content.startsWith(`seed upload for ${user}`),
    JSON.stringify(file),
  );
  const stateRoot = path.join("/app/agent-state", String(uid));
  const stateSubdirs = ["claude", "home", "tmp"].map((name) => {
    try {
      return { name, uid: lstatSync(path.join(stateRoot, name)).uid };
    } catch {
      return { name, uid: null };
    }
  });
  check(
    `${user} private state subdirs exist and belong to its uid`,
    stateSubdirs.every((entry) => entry.uid === uid),
    JSON.stringify(stateSubdirs),
  );
}

const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
process.exit(failed === 0 ? 0 : 1);
