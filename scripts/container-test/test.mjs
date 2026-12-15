// Container test for the upload race and the privilege layout. Runs as root
// inside the image with the compose capability set. Version-agnostic where
// possible so the same race phase can be pointed at the old image.
// usage: node /test/test.mjs race <seconds> | functional
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chownSync, chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

const { prepareRuntimeDirs, ensureAgentDirs } = await import("/app/dist/privileges.js");
const { collectUploads } = await import("/app/dist/uploads.js");

const WS = "/app/workspaces";
const STATE = "/app/agent-state";
const CANARY = "/canary";
const results = [];
function check(name, ok, detail = "") {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

// Slack download stub: works for old and new code (both use global fetch).
globalThis.fetch = async (url) => {
  const body = Buffer.from(`content-of:${new URL(url).pathname}`);
  return new Response(body, { status: 200, headers: { "content-length": String(body.length) } });
};

const SETPRIV = (uid) => [
  `--reuid=${uid}`, `--regid=${uid}`, "--clear-groups", "--inh-caps=-all",
  "--bounding-set=-all", "--no-new-privs", "--",
];
function asUid(uid, ...argv) {
  const r = spawnSync("setpriv", [...SETPRIV(uid), "node", ...argv], { encoding: "utf8", env: { PATH: process.env.PATH } });
  return r;
}
function probe(uid, cmd, p) {
  const r = asUid(uid, "/test/probe.mjs", cmd, p);
  try { return JSON.parse(r.stdout.trim()); } catch { return { ok: false, code: `probe-failed:${r.stderr}` }; }
}

async function setup() {
  const logs = [];
  await prepareRuntimeDirs({ dataDir: "/app/data", workspacesDir: WS, log: (m) => logs.push(m) });
  return logs;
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

const phase = process.argv[2];

if (phase === "race") {
  const seconds = Number(process.argv[3] ?? 30);
  await setup();
  const uid = 20001;
  const ws = path.join(WS, "UA");
  await ensureAgentDirs({ slackUserId: "UA", uid, workspaceDir: ws, log: () => undefined });
  makeCanary();
  const before = snapshot(CANARY);

  const attacker = spawn("setpriv", [...SETPRIV(uid), "node", "/test/attacker.mjs", ws, CANARY, String(seconds + 2), "1700000000"], {
    env: { PATH: process.env.PATH }, stdio: ["ignore", "inherit", "inherit"],
  });
  await new Promise((r) => setTimeout(r, 300));

  const stopAt = Date.now() + seconds * 1000;
  let n = 0, saved = 0, refused = 0, notes = 0, canaryHitAt = -1;
  while (Date.now() < stopAt) {
    const ts = `1700000000.${String(n % 200).padStart(6, "0")}`;
    try {
      const r = await collectUploads({
        workspaceDir: ws, ts, token: "xoxb-fake", uid,
        files: [{ name: `f${n}.txt`, url_private: `https://files.slack.com/files-pri/T-F/f${n}.txt` }],
      });
      saved += r.saved.length;
      notes += r.notes.length;
    } catch {
      refused += 1;
    }
    n += 1;
    if (canaryHitAt < 0 && snapshot(CANARY) !== before) { canaryHitAt = n; if (process.env.STOP_ON_HIT === "1") break; }
  }
  // The container has no CAP_KILL; the attacker stops itself after its deadline.
  await new Promise((r) => (attacker.exitCode !== null ? r() : attacker.once("close", r)));

  const after = snapshot(CANARY);
  const untouched = after === before;
  console.log(`iterations=${n} saved=${saved} refused=${refused} skipped-notes=${notes} first-canary-change-at-iteration=${canaryHitAt}`);
  if (!untouched) {
    console.log("--- canary before ---\n" + before + "\n--- canary after ---\n" + after);
  }
  check("canary directory untouched after the race", untouched);
  process.exit(untouched ? 0 : 3);
}

if (phase === "functional") {
  const logs = await setup();
  check("prepareRuntimeDirs ran", true, logs.join("; "));
  makeCanary();
  const canaryBefore = snapshot(CANARY);

  // ---- normal uploads -----------------------------------------------------
  const A = { id: "UA", uid: 20001 }, B = { id: "UB", uid: 20002 };
  for (const u of [A, B]) {
    await ensureAgentDirs({ slackUserId: u.id, uid: u.uid, workspaceDir: path.join(WS, u.id), log: () => undefined });
  }
  const wsA = path.join(WS, "UA");
  let st = lstatSync(wsA);
  check("workspace is <uid>:0 0710", st.uid === 20001 && st.gid === 0 && (st.mode & 0o7777) === 0o710, `${st.uid}:${st.gid} ${(st.mode & 0o7777).toString(8)}`);
  for (const sub of ["home", "claude", "tmp"]) {
    const s = probe(20001, "stat", path.join(STATE, "20001", sub));
    check(`agent-state/20001/${sub} is 20001 0700`, s.ok && s.uid === 20001 && s.mode === 0o700, JSON.stringify(s));
  }

  const T1 = "1700000001.000100";
  const r1 = await collectUploads({
    workspaceDir: wsA, ts: T1, token: "xoxb-fake", uid: 20001,
    files: [
      { name: "a.txt", url_private: "https://files.slack.com/files-pri/T-F/a" },
      { name: "a.txt", url_private: "https://files.slack.com/files-pri/T-F/b" },
    ],
  });
  check("two uploads saved with unique names", r1.saved.length === 2 && r1.notes.length === 0, r1.saved.map((s) => s.relPath).join(","));
  const f1 = path.join(wsA, r1.saved[0].relPath);
  const sf = probe(20001, "stat", f1);
  check("file owned by agent uid, mode 0600", sf.ok && sf.uid === 20001 && sf.mode === 0o600, JSON.stringify(sf));
  const sd = probe(20001, "stat", path.join(wsA, "uploads"));
  check("uploads/ is an ordinary user-owned 0700 dir", sd.ok && sd.uid === 20001 && sd.dir && sd.mode === 0o700, JSON.stringify(sd));
  const sm = probe(20001, "stat", path.join(wsA, "uploads", T1));
  check("uploads/<ts> is user-owned 0700", sm.ok && sm.uid === 20001 && sm.mode === 0o700, JSON.stringify(sm));
  const rd = probe(20001, "read", f1);
  const want = createHash("sha256").update("content-of:/files-pri/T-F/a").digest("hex");
  check("agent can read its upload", rd.ok && rd.sha === want, JSON.stringify(rd));
  const wr = probe(20001, "write", path.join(wsA, "uploads", T1, "agent-made.txt"));
  check("agent can write into uploads/<ts>", wr.ok, JSON.stringify(wr));

  // ---- cross-user denial --------------------------------------------------
  const rb = probe(20002, "read", f1);
  check("other user cannot read the upload", !rb.ok && rb.code === "EACCES", JSON.stringify(rb));
  const lb = probe(20002, "list", wsA);
  check("other user cannot list the workspace", !lb.ok && lb.code === "EACCES", JSON.stringify(lb));
  const wb = probe(20002, "write", path.join(wsA, "uploads", T1, "evil.txt"));
  check("other user cannot write into the upload dir", !wb.ok, JSON.stringify(wb));
  const rs = probe(20002, "list", path.join(STATE, "20001"));
  check("other user cannot enter agent-state/<uid>", !rs.ok && rs.code === "EACCES", JSON.stringify(rs));
  // The bot writes "as uid B" into A's workspace: the kernel refuses.
  const errs = [];
  const cross = await collectUploads({
    workspaceDir: wsA, ts: "1700000002.000100", token: "xoxb-fake", uid: 20002,
    onWriteError: (e) => errs.push(String(e?.message ?? e)),
    files: [{ name: "x.txt", url_private: "https://files.slack.com/files-pri/T-F/x" }],
  });
  check("helper running as the wrong uid cannot write into another workspace", cross.saved.length === 0 && cross.notes.length === 1, errs.join("|").slice(0, 160));
  check("nothing was created there", !probe(20001, "list", path.join(wsA, "uploads")).entries?.includes("1700000002.000100"));

  // ---- migration from the old layout ---------------------------------------
  // Old layout: workspace <uid>:0 0710 containing a ROOT-owned 0755 uploads/
  // whose per-message dir and files belong to the uid. Plus a root-owned 0700
  // fresh workspace, a crashed state dir with a root-owned child, a legacy
  // shared claude dir with a hostile link, and a workspace owned by a foreign uid.
  const C = { id: "UC", uid: 20003 };
  const wsC = path.join(WS, C.id);
  mkdirSync(path.join(wsC, "uploads", "1600000000.000100"), { recursive: true });
  writeFileSync(path.join(wsC, "uploads", "1600000000.000100", "old.txt"), "legacy upload");
  // chmod before chown: root has no CAP_FOWNER once the uid owns the file.
  chmodSync(path.join(wsC, "uploads", "1600000000.000100", "old.txt"), 0o600);
  chownSync(path.join(wsC, "uploads", "1600000000.000100", "old.txt"), 20003, 20003);
  chmodSync(path.join(wsC, "uploads", "1600000000.000100"), 0o710);
  chownSync(path.join(wsC, "uploads", "1600000000.000100"), 20003, 0);
  chmodSync(path.join(wsC, "uploads"), 0o755);
  chmodSync(wsC, 0o710);
  chownSync(wsC, 20003, 0);
  // crashed state dir: root-owned `tmp`, missing `claude`
  mkdirSync(path.join(STATE, "20003", "home"), { recursive: true });
  mkdirSync(path.join(STATE, "20003", "tmp"), { recursive: true });
  chmodSync(path.join(STATE, "20003", "home"), 0o700);
  chownSync(path.join(STATE, "20003", "home"), 20003, 20003);
  chmodSync(path.join(STATE, "20003"), 0o710);
  chownSync(path.join(STATE, "20003"), 20003, 0);
  // legacy shared claude dir with a symlink pointing at the canary
  mkdirSync(path.join(STATE, "claude"), { recursive: true });
  symlinkSync(CANARY, path.join(STATE, "claude", "evil-link"));
  writeFileSync(path.join(STATE, "claude", "t.jsonl"), "old transcript");
  chownSync(path.join(STATE, "claude", "t.jsonl"), 1000, 1000);
  // foreign-owned workspace
  const wsD = path.join(WS, "UD");
  mkdirSync(wsD, { recursive: true });
  writeFileSync(path.join(wsD, "keep.txt"), "foreign");
  chownSync(path.join(wsD, "keep.txt"), 12345, 12345);
  chownSync(wsD, 12345, 12345);
  // fresh root-owned workspace
  mkdirSync(path.join(WS, "UE"), { recursive: true, mode: 0o700 });

  const logs2 = [];
  await prepareRuntimeDirs({ dataDir: "/app/data", workspacesDir: WS, log: (m) => logs2.push(m) });
  const legacy = lstatSync(path.join(STATE, "claude"));
  check("legacy shared claude dir became root-only 0700", legacy.uid === 0 && (legacy.mode & 0o7777) === 0o700);
  check("legacy dir contents were not walked (file still uid 1000)", lstatSync(path.join(STATE, "claude", "t.jsonl")).uid === 1000);

  await ensureAgentDirs({ slackUserId: C.id, uid: C.uid, workspaceDir: wsC, log: () => undefined });
  await ensureAgentDirs({ slackUserId: "UE", uid: 20005, workspaceDir: path.join(WS, "UE"), log: () => undefined });
  const ue = lstatSync(path.join(WS, "UE"));
  check("fresh root-owned workspace becomes <uid>:0 0710", ue.uid === 20005 && ue.gid === 0 && (ue.mode & 0o7777) === 0o710);
  for (const sub of ["home", "claude", "tmp"]) {
    const s = probe(20003, "stat", path.join(STATE, "20003", sub));
    check(`crashed state dir repaired: ${sub} is 20003 0700`, s.ok && s.uid === 20003 && s.mode === 0o700, JSON.stringify(s));
  }
  const stale = probe(20003, "list", path.join(STATE, "20003"));
  check("root-owned leftover was renamed aside, not walked", stale.ok && stale.entries.some((e) => e.startsWith("tmp.legacy-")), JSON.stringify(stale));

  const T2 = "1700000003.000100";
  const r2 = await collectUploads({
    workspaceDir: wsC, ts: T2, token: "xoxb-fake", uid: 20003,
    files: [{ name: "new.txt", url_private: "https://files.slack.com/files-pri/T-F/n" }],
  });
  check("upload works on a migrated install", r2.saved.length === 1 && r2.notes.length === 0, JSON.stringify(r2.notes));
  const up = probe(20003, "stat", path.join(wsC, "uploads"));
  check("new uploads/ is now user-owned 0700", up.ok && up.uid === 20003 && up.mode === 0o700, JSON.stringify(up));
  const list = probe(20003, "list", wsC);
  const legacyName = list.entries?.find((e) => e.startsWith("uploads.legacy-"));
  check("old bot-owned uploads/ was moved aside", !!legacyName, JSON.stringify(list));
  const old = probe(20003, "read", path.join(wsC, legacyName ?? "x", "1600000000.000100", "old.txt"));
  check("old uploads remain readable by the agent", old.ok && old.text === "legacy upload", JSON.stringify(old));
  const newf = probe(20003, "read", path.join(wsC, r2.saved[0].relPath));
  check("new file readable by the agent", newf.ok);

  let refused = null;
  try {
    await ensureAgentDirs({ slackUserId: "UD", uid: 20004, workspaceDir: wsD, log: () => undefined });
  } catch (err) {
    refused = err;
  }
  check("workspace owned by a foreign uid is refused with a clear message", refused && /owned by uid 12345/.test(refused.message) && /offline/.test(refused.message), refused?.message.slice(0, 120));
  const dstat = lstatSync(path.join(wsD, "keep.txt"));
  check("foreign tree was not touched", dstat.uid === 12345 && lstatSync(wsD).uid === 12345);

  // idempotent fast path
  await ensureAgentDirs({ slackUserId: "UA", uid: 20001, workspaceDir: wsA, log: () => undefined });
  st = lstatSync(wsA);
  check("second ensure is a no-op", st.uid === 20001 && st.gid === 0 && (st.mode & 0o7777) === 0o710);

  // read-only root filesystem sanity for the image itself
  const ro = spawnSync("sh", ["-c", "touch /app/dist/.x 2>&1; echo $?"], { encoding: "utf8" });
  check("root filesystem is read-only (when run with --read-only)", process.env.EXPECT_READONLY !== "1" || /Read-only/.test(ro.stdout), ro.stdout.trim());

  // The real agent launcher still works under these flags, with the per-user dirs.
  const cl = spawnSync("/usr/local/bin/claude-as-agent", ["--version"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, AGENT_UID: "20001", HOME: `${STATE}/20001/home`, TMPDIR: `${STATE}/20001/tmp`, CLAUDE_CONFIG_DIR: `${STATE}/20001/claude` },
  });
  check("claude-as-agent --version runs as the agent uid", cl.status === 0, (cl.stdout + cl.stderr).trim().slice(0, 80));
  const hw = probe(20001, "write", `${STATE}/20001/home/.probe`);
  const tw = probe(20001, "write", `${STATE}/20001/tmp/.probe`);
  check("agent can write HOME and TMPDIR (volumes)", hw.ok && tw.ok);

  check("canary untouched", snapshot(CANARY) === canaryBefore);
  const failed = results.filter((x) => !x).length;
  console.log(failed === 0 ? `ALL ${results.length} CHECKS PASSED` : `${failed} CHECK(S) FAILED`);
  process.exit(failed === 0 ? 0 : 1);
}
