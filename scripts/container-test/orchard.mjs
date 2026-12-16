// Container test for the Orchard pod security context.
//
// Run as the built image's root process with EXACTLY Orchard's capability set:
//   --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add CHOWN
//   --cap-add FOWNER --cap-add DAC_OVERRIDE --cap-add SYS_CHROOT
//   --cap-add NET_BIND_SERVICE
// no --init, a writable root filesystem, and no SETPCAP.
//
// phases:
//   sandbox   the bot's helpers work and agent uids stay isolated
//   launcher  the real wrapper starts as uid 20000 with zero effective
//             capabilities and RLIMIT_NPROC 512 (needs stub-claude-orchard
//             mounted over the bundled CLI)
//   compose   same launcher observation under the existing compose capability
//             set; the dropped bounding set must be zero
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { setprivFlags } from "./caps.mjs";

const {
  AGENT_WRAPPER,
  ensureAgentDirs,
  prepareRuntimeDirs,
  putUploadAsAgent,
} = await import("/app/dist/privileges.js");
const { readWorkspaceFile } = await import("/app/dist/fileRead.js");
const { listUserSkills } = await import("/app/dist/skills.js");
const { buildAgentEnv } = await import("/app/dist/agent.js");

const WS = "/app/workspaces";
const STATE = "/app/agent-state";
const DATA = "/app/data";
const SECRETS = "/run/secrets";
const OBSERVATION = "/tmp/orchard-observation.txt";
const UID_A = 20000;
const UID_B = 20001;
const DEPLOY_COMMIT = "0123456789abcdef0123456789abcdef01234567";

const phase = process.argv[2] ?? "sandbox";
const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
function finish() {
  const failed = results.filter((ok) => !ok).length;
  console.log(`${results.length - failed}/${results.length} checks passed`);
  process.exit(failed === 0 ? 0 : 1);
}
function statusLines() {
  return readFileSync("/proc/self/status", "utf8")
    .split(/\r?\n/)
    .filter((line) => /^(Cap|NoNewPrivs)/.test(line))
    .join("; ");
}
function probe(uid, cmd, target) {
  const child = spawnSync(
    "setpriv",
    [...setprivFlags(uid), process.execPath, "/test/probe.mjs", cmd, target],
    { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );
  try {
    return JSON.parse(child.stdout.trim());
  } catch {
    return { ok: false, code: `probe-failed:${child.stderr.trim()}` };
  }
}

if (phase === "sandbox") {
  console.log(`bot status: ${statusLines()}`);

  const logs = [];
  await prepareRuntimeDirs({
    dataDir: DATA,
    workspacesDir: WS,
    log: (message) => logs.push(message),
  });
  check("prepareRuntimeDirs ran under Orchard's capability set", true, logs.join("; "));

  const a = { id: "UORCHARD1", uid: UID_A };
  const b = { id: "UORCHARD2", uid: UID_B };
  const agentA = await ensureAgentDirs({
    slackUserId: a.id,
    uid: a.uid,
    workspaceDir: path.join(WS, a.id),
    log: () => undefined,
  });
  await ensureAgentDirs({
    slackUserId: b.id,
    uid: b.uid,
    workspaceDir: path.join(WS, b.id),
    log: () => undefined,
  });
  const wsA = path.join(WS, a.id);
  const wsB = path.join(WS, b.id);

  const wsStat = lstatSync(wsA);
  check(
    "uid 20000 workspace is 20000:0 0710",
    wsStat.uid === UID_A && wsStat.gid === 0 && (wsStat.mode & 0o7777) === 0o710,
    `${wsStat.uid}:${wsStat.gid} ${(wsStat.mode & 0o7777).toString(8)}`,
  );

  // -- upload helper --------------------------------------------------------
  const ts = "1700000000.000500";
  await putUploadAsAgent({
    uid: UID_A,
    workspaceDir: wsA,
    ts,
    name: "note.txt",
    data: Buffer.from("orchard upload helper"),
  });
  const upload = path.join(wsA, "uploads", ts, "note.txt");
  const uploadStat = lstatSync(upload);
  check(
    "upload helper writes a 20000-owned 0600 file",
    uploadStat.uid === UID_A && (uploadStat.mode & 0o7777) === 0o600,
    `${uploadStat.uid} ${(uploadStat.mode & 0o7777).toString(8)}`,
  );

  // -- file-read helper -----------------------------------------------------
  const read = await readWorkspaceFile({
    workspaceDir: wsA,
    uid: UID_A,
    path: path.join("uploads", ts, "note.txt"),
    sandboxed: true,
  });
  check(
    "file-read helper reads the agent's own file",
    read.ok && read.data.toString("utf8") === "orchard upload helper",
    read.ok ? read.name : read.reason,
  );

  // -- skills reader --------------------------------------------------------
  const makeSkill = [
    'const fs=require("node:fs"),p=require("node:path");',
    'const d=p.join(process.argv[1],"skills","orchard-demo");',
    "fs.mkdirSync(d,{recursive:true,mode:0o700});",
    'fs.writeFileSync(p.join(d,"SKILL.md"),"---\\nname: orchard-demo\\ndescription: reader works\\n---\\n");',
  ].join("");
  const made = spawnSync(
    "setpriv",
    [...setprivFlags(UID_A), process.execPath, "-e", makeSkill, wsA],
    { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
  );
  const skills = await listUserSkills({ workspaceDir: wsA, uid: UID_A });
  check(
    "skills reader lists the agent's own skill",
    made.status === 0 &&
      (skills ?? []).some(
        (skill) => skill.name === "orchard-demo" && skill.description === "reader works",
      ),
    JSON.stringify(skills),
  );

  // -- agent-to-agent and bot-data isolation --------------------------------
  const ownWorkspace = probe(UID_B, "list", wsB);
  check(
    "uid 20001 can list its own workspace",
    ownWorkspace.ok === true,
    JSON.stringify(ownWorkspace),
  );

  const siblingList = probe(UID_B, "list", wsA);
  check(
    "uid 20001 cannot list uid 20000's 0710 workspace",
    siblingList.ok === false && siblingList.code === "EACCES",
    JSON.stringify(siblingList),
  );
  const siblingRead = probe(UID_B, "read", upload);
  check(
    "uid 20001 cannot read a file in uid 20000's workspace",
    siblingRead.ok === false && siblingRead.code === "EACCES",
    JSON.stringify(siblingRead),
  );

  const dataList = probe(UID_B, "list", DATA);
  check(
    "uid 20001 cannot list /app/data",
    dataList.ok === false && dataList.code === "EACCES",
    JSON.stringify(dataList),
  );

  mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  chmodSync(SECRETS, 0o700);
  const secretFile = path.join(SECRETS, "fake_token");
  writeFileSync(secretFile, "xoxb-fake-orchard-secret\n", { mode: 0o600 });
  chmodSync(secretFile, 0o600);
  const secretsStat = lstatSync(SECRETS);
  check(
    "/run/secrets is root-owned 0700",
    secretsStat.uid === 0 && (secretsStat.mode & 0o7777) === 0o700,
    `${secretsStat.uid} ${(secretsStat.mode & 0o7777).toString(8)}`,
  );
  const secretsList = probe(UID_B, "list", SECRETS);
  check(
    "uid 20001 cannot list /run/secrets",
    secretsList.ok === false && secretsList.code === "EACCES",
    JSON.stringify(secretsList),
  );
  const secretRead = probe(UID_B, "read", secretFile);
  check(
    "uid 20001 cannot read a root-only secret file",
    secretRead.ok === false && secretRead.code === "EACCES",
    JSON.stringify(secretRead),
  );

  // -- a real Claude startup through the wrapper ----------------------------
  const version = spawnSync(AGENT_WRAPPER, ["--version"], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, AGENT_UID: String(UID_A) },
  });
  check(
    "claude --version through the launcher still works",
    version.status === 0 && `${version.stdout}${version.stderr}`.trim().length > 0,
    `exit=${version.status} ${`${version.stdout}${version.stderr}`.trim().slice(0, 80)}`,
  );

  // -- deployment variables stay out of the agent env -----------------------
  const imageCommit = process.env.SOURCE_COMMIT ?? "";
  check(
    "an image built without GIT_SHA has an empty SOURCE_COMMIT",
    imageCommit === "",
    JSON.stringify(imageCommit),
  );
  process.env.SOURCE_COMMIT = DEPLOY_COMMIT;
  const agentEnv = buildAgentEnv("sk-ant-api03-orchard-container-test-token", agentA);
  check(
    "SOURCE_COMMIT never reaches the agent environment",
    agentEnv.SOURCE_COMMIT === undefined && !JSON.stringify(agentEnv).includes(DEPLOY_COMMIT),
  );

  finish();
}

if (phase === "launcher" || phase === "compose") {
  const compose = phase === "compose";
  console.log(`bot status (${phase}): ${statusLines()}`);
  const launched = spawnSync(AGENT_WRAPPER, ["--version"], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...process.env, AGENT_UID: String(UID_A) },
  });
  check("launcher exit 0", launched.status === 0, `exit=${launched.status} ${launched.stderr.trim().slice(0, 120)}`);

  let observation = "";
  try {
    observation = readFileSync(OBSERVATION, "utf8");
  } catch {
    /* the checks below fail with the empty observation */
  }
  for (const line of observation.trim().split(/\r?\n/)) {
    if (line.length > 0) console.log(`agent status: ${line}`);
  }
  const field = (name) => {
    const match = new RegExp(`^${name}[=:][ \\t]*(.*)$`, "m").exec(observation);
    return match?.[1]?.trim() ?? "";
  };

  check("launcher starts the agent as uid 20000", field("uid") === String(UID_A), field("uid"));
  check("launcher gives the agent its own gid", field("gid") === String(UID_A), field("gid"));
  check(
    "agent has no supplementary groups",
    field("Groups").replace(/\s+/g, "") === "",
    field("Groups"),
  );
  for (const key of ["CapInh", "CapPrm", "CapEff", "CapAmb"]) {
    const value = field(key);
    check(
      `agent ${key} is zero`,
      value.length > 0 && /^0+$/.test(value),
      value,
    );
  }
  check("agent has NoNewPrivs=1", field("NoNewPrivs") === "1", field("NoNewPrivs"));

  const limits = /^Max processes\s+(\d+)\s+(\d+)/m.exec(observation);
  check(
    "agent RLIMIT_NPROC is 512 soft and hard",
    limits?.[1] === "512" && limits?.[2] === "512",
    limits ? `${limits[1]}:${limits[2]}` : "missing",
  );

  const bounding = field("CapBnd");
  if (compose) {
    check(
      "compose mode still gives the agent a zero CapBnd",
      bounding.length > 0 && /^0+$/.test(bounding),
      bounding,
    );
  } else {
    // No CAP_SETPCAP means the container's bounding set is kept; it must not
    // quietly appear as a dropped flag.
    check(
      "Orchard mode keeps the container's non-zero CapBnd",
      bounding.length > 0 && !/^0+$/.test(bounding),
      bounding,
    );
  }

  finish();
}

console.error(`unknown phase: ${phase}`);
process.exit(2);
