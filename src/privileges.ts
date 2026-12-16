import { spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PRIVATE_DIR_MODE,
  STATE_SUBDIRS,
  USER_DIR_MODE,
  prepareState,
  prepareWorkspace,
  putUpload,
} from "./agentFsOps.js";
import { setprivCapabilityArgs } from "./agentCaps.js";
import { isValidAgentUid } from "./uids.js";

/**
 * Privilege separation between the bot and each user's agent.
 *
 * The bot holds the master keys (from /run/secrets/encryption_keys) and the
 * encrypted per-user Claude credentials in memory and in data/users.json. Every
 * Slack user's Claude subprocess runs as *their own* uid (allocated from
 * AGENT_UID_BASE upward, see uids.ts) through /usr/local/bin/claude-as-agent, so
 * one user's agent cannot read another user's files, home, config dir or
 * transcripts.
 *
 * Consequences, all enforced here (uid = the user's agent uid):
 *
 *   data/                     root:root 0700   no agent can list it
 *   workspaces/               root:root 0755   agents can traverse, not create
 *   workspaces/<slackUserId>  <uid>:0 0710     cwd; only that uid (and gid 0)
 *   workspaces/<id>/uploads   <uid>:<uid> 0700 created by the uid itself
 *   agent-state/              root:root 0755   parent the bot can traverse
 *   agent-state/<uid>         <uid>:0 0710     per-user state root
 *   agent-state/<uid>/home    <uid>:<uid> 0700 HOME
 *   agent-state/<uid>/claude  <uid>:<uid> 0700 CLAUDE_CONFIG_DIR (transcripts)
 *   agent-state/<uid>/tmp     <uid>:<uid> 0700 TMPDIR
 *
 * The bot has no CAP_DAC_OVERRIDE/CAP_FOWNER (see docker-compose.yml), so once
 * a directory is handed to a user's uid the bot genuinely cannot read inside
 * it. That is what makes the split meaningful rather than cosmetic: the group
 * bit (gid 0) is only `--x`, enough to chdir into a workspace, never to list or
 * read it.
 */

/** Installed by the Dockerfile; the SDK spawns this instead of the raw binary. */
export const AGENT_WRAPPER = "/usr/local/bin/claude-as-agent";

const BOT_UID = 0;
const BOT_GID = 0;

/** True when this process is uid 0 (i.e. inside the container, not local dev). */
export function runningAsRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === BOT_UID;
}

/**
 * True when we can actually drop privileges: the bot is root and the image
 * shipped the setpriv wrapper. Local `npm run dev` on a workstation is
 * deliberately not sandboxed — it runs as the developer's own uid.
 */
export function agentSandboxAvailable(): boolean {
  return runningAsRoot() && existsSync(AGENT_WRAPPER);
}

/** Root of the agent's own writable state (`/app/agent-state` in the image). */
export function agentStateDir(): string {
  const override = process.env.AGENT_STATE_DIR?.trim();
  return path.resolve(override || "agent-state");
}

export function agentWorkspaceDir(
  workspacesDir: string,
  slackUserId: string,
): string {
  return path.join(workspacesDir, slackUserId);
}

/** Every path one user's agent needs. Pure: nothing is created here. */
export interface AgentDirs {
  slackUserId: string;
  uid: number;
  workspaceDir: string;
  uploadsDir: string;
  stateDir: string;
  homeDir: string;
  configDir: string;
  tmpDir: string;
}

export function agentDirsFor(opts: {
  slackUserId: string;
  uid: number;
  workspaceDir: string;
  stateDir?: string;
}): AgentDirs {
  if (!isValidAgentUid(opts.uid)) {
    throw new Error(`Refusing invalid agent uid ${opts.uid}`);
  }

  const stateDir = opts.stateDir ?? agentStateDir();
  const userStateDir = path.join(stateDir, String(opts.uid));

  return {
    slackUserId: opts.slackUserId,
    uid: opts.uid,
    workspaceDir: opts.workspaceDir,
    uploadsDir: path.join(opts.workspaceDir, "uploads"),
    stateDir,
    homeDir: path.join(userStateDir, "home"),
    configDir: path.join(userStateDir, "claude"),
    tmpDir: path.join(userStateDir, "tmp"),
  };
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** Ownership/permission errors we tolerate (local dev, read-only mounts). */
function isIgnorableFsError(err: unknown): boolean {
  const code = errCode(err);
  return (
    code === "EPERM" ||
    code === "EACCES" ||
    code === "ENOSYS" ||
    code === "ENOENT" ||
    code === "EROFS"
  );
}

/** Best-effort lchown (never follows a symlink). True when it changed. */
async function chownPath(target: string, uid: number, gid: number): Promise<boolean> {
  try {
    const stat = await fs.lstat(target);
    if (stat.uid === uid && stat.gid === gid) return false;
    await fs.lchown(target, uid, gid);
    return true;
  } catch (err) {
    if (isIgnorableFsError(err)) return false;
    throw err;
  }
}

async function chmodPath(target: string, mode: number): Promise<void> {
  try {
    // chmod follows symlinks; never let it.
    const info = await fs.lstat(target);
    if (info.isSymbolicLink()) return;
    await fs.chmod(target, mode);
  } catch (err) {
    if (isIgnorableFsError(err)) return;
    throw err;
  }
}

async function lstatOrNull(target: string) {
  return fs.lstat(target).catch(() => null);
}

/**
 * The one rule behind everything below: root only touches a path when EVERY
 * parent of that path is root-controlled (/app, /app/workspaces,
 * /app/agent-state, /app/data), i.e. the entry itself cannot be renamed or
 * swapped by an agent. That covers `workspaces/<id>` and `agent-state/<uid>`
 * themselves (lstat, lchown, chmod of that one entry), but never anything
 * beneath them: the agent uid owns those directories and
 * can rename, replace and symlink their contents at any moment, including from
 * a still-running process or a leftover background job. Whatever has to
 * happen inside them (mkdir, writes, mode fixes) is done by `runAsAgent`, a
 * short helper that runs as the user's own uid, so the kernel enforces the
 * limits. Root never walks, deletes or recursively chowns a user tree.
 */

/** Thrown when a per-user directory cannot be made safe without walking it as root. */
export class UnsafeUserDirError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeUserDirError";
  }
}

const HELPER_PATH = fileURLToPath(new URL("./agentFsCli.js", import.meta.url));
const HELPER_TIMEOUT_MS = 30_000;
const HELPER_PATH_ENV = "/usr/local/bin:/usr/bin:/bin";

/** setpriv arguments: the same privilege drop as docker/claude-as-agent. */
export function agentSetprivArgs(uid: number, canDropBoundingSet?: boolean): string[] {
  if (!isValidAgentUid(uid)) throw new Error(`Refusing invalid agent uid ${uid}`);
  return [
    `--reuid=${uid}`,
    `--regid=${uid}`,
    "--clear-groups",
    ...setprivCapabilityArgs(canDropBoundingSet),
    "--no-new-privs",
    "--",
  ];
}

/**
 * Run `agentFsCli.js <args>` as `uid`: no shell, variable data only in argv or
 * on stdin, an empty environment apart from PATH (no tokens, no keys), cwd "/".
 * Inside the container this goes through setpriv; outside it (local dev, unit
 * tests) the same operation runs in-process as the developer's own uid.
 */
export async function runAsAgent(
  uid: number,
  args: string[],
  input?: Buffer,
): Promise<void> {
  if (!agentSandboxAvailable()) {
    await runInProcess(args, input);
    return;
  }

  const argv = [...agentSetprivArgs(uid), process.execPath, HELPER_PATH, ...args];
  await new Promise<void>((resolve, reject) => {
    const child = spawn("setpriv", argv, {
      cwd: "/",
      env: { PATH: HELPER_PATH_ENV },
      stdio: ["pipe", "ignore", "pipe"],
      shell: false,
    });

    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 2048) stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), HELPER_TIMEOUT_MS);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else {
        reject(
          new Error(
            `agent helper failed (${signal ?? `exit ${code}`}): ${stderr.trim().slice(0, 500)}`,
          ),
        );
      }
    });
    // EPIPE when the helper exits early is reported through "close".
    child.stdin.on("error", () => undefined);
    child.stdin.end(input ?? Buffer.alloc(0));
  });
}

async function runInProcess(args: string[], input?: Buffer): Promise<void> {
  const [cmd, a, b, c] = args;
  if (cmd === "put" && a && b && c) {
    await putUpload({ workspaceDir: a, ts: b, name: c, data: input ?? Buffer.alloc(0) });
  } else if (cmd === "prepare-workspace" && a) {
    await prepareWorkspace(a);
  } else if (cmd === "prepare-state" && a) {
    await prepareState(a);
  } else {
    throw new Error("unknown agent helper command");
  }
}

/** Save one attachment into the user's workspace as that user. */
export async function putUploadAsAgent(opts: {
  uid: number;
  workspaceDir: string;
  ts: string;
  name: string;
  data: Buffer;
}): Promise<void> {
  await runAsAgent(
    opts.uid,
    ["put", opts.workspaceDir, opts.ts, opts.name],
    opts.data,
  );
}

/**
 * Take over the per-user root directory `dir` (workspaces/<id> or
 * agent-state/<uid>): create it if missing, replace a planted symlink, and
 * leave it `<uid>:0`. Returns true when its mode still needs the owner (the
 * helper) to fix it, because root has no CAP_FOWNER once the uid owns it.
 *
 * `dir` sits directly under a root-controlled parent, so the entry cannot be
 * swapped. Contents are never touched.
 */
async function claimUserRoot(dir: string, uid: number): Promise<boolean> {
  await fs.mkdir(path.dirname(dir), { recursive: true });
  await fs.mkdir(dir, { mode: 0o700 }).catch((err: unknown) => {
    if (errCode(err) !== "EEXIST") throw err;
  });

  const info = await lstatOrNull(dir);
  if (info !== null && info.isSymbolicLink()) {
    // unlink() removes the link itself and never follows it.
    await fs.unlink(dir);
    await fs.mkdir(dir, { mode: 0o700 });
  } else if (info !== null && !info.isDirectory()) {
    throw new UnsafeUserDirError(`${dir} exists but is not a directory`);
  }

  // Path-based on purpose: root has no CAP_DAC_OVERRIDE, so it cannot open a
  // `<uid>:0 0710` directory (group has only --x) to get an fd. This is still
  // race-free because the entry's parent is root-controlled, so the agent can
  // neither rename nor replace `dir`; and lchown never follows a symlink.
  const st = await fs.lstat(dir);
  if (!st.isDirectory()) throw new UnsafeUserDirError(`${dir} is not a directory`);
  if (st.uid !== BOT_UID && st.uid !== uid) {
    throw new UnsafeUserDirError(
      `${dir} is owned by uid ${st.uid}, not by the bot or agent uid ${uid}. ` +
        `Refusing to re-own it as root (its contents could have been rearranged by that uid at any time). ` +
        `Stop the bot and run \`chown -R ${uid}:0 ${dir}\` offline, or move the directory away, then restart.`,
    );
  }
  if (st.uid === BOT_UID) {
    // Root still owns it: chmod must come first (no CAP_FOWNER afterwards).
    await fs.chmod(dir, USER_DIR_MODE);
    await fs.lchown(dir, uid, BOT_GID);
    return false;
  }
  if (st.gid !== BOT_GID) await fs.lchown(dir, uid, BOT_GID);
  return (st.mode & 0o7777) !== USER_DIR_MODE;
}

/**
 * Create/fix one user's workspace: `<uid>:0 0710`, nothing else.
 *
 * `uploads/` is no longer prepared here. It is an ordinary directory owned by
 * the agent uid, created (or, for an old bot-owned one, renamed aside) by the
 * helper the first time a file is saved. Old installs need no tree walk.
 */
export async function ensureWorkspace(opts: {
  workspaceDir: string;
  uid: number;
}): Promise<void> {
  if (!isValidAgentUid(opts.uid)) {
    throw new Error(`Refusing invalid agent uid ${opts.uid}`);
  }
  const { workspaceDir, uid } = opts;

  if (!runningAsRoot()) {
    // Local dev has no ownership split; the bot owns everything anyway.
    await fs.mkdir(workspaceDir, { recursive: true, mode: 0o700 });
    return;
  }

  const modeNeedsOwner = await claimUserRoot(workspaceDir, uid);
  if (modeNeedsOwner) await runAsAgent(uid, ["prepare-workspace", workspaceDir]);
}

/** Create/fix `agent-state/<uid>`; home/, claude/ and tmp/ are made as the uid. */
async function ensureUserStateDir(opts: {
  uid: number;
  log?: (message: string) => void;
}): Promise<void> {
  const userStateDir = path.join(agentStateDir(), String(opts.uid));

  if (!runningAsRoot()) {
    for (const name of STATE_SUBDIRS) {
      await fs.mkdir(path.join(userStateDir, name), {
        recursive: true,
        mode: PRIVATE_DIR_MODE,
      });
    }
    return;
  }

  const modeNeedsOwner = await claimUserRoot(userStateDir, opts.uid);

  // Read-only look (lstat) to decide whether the helper has any work to do; a
  // wrong answer costs one unnecessary or one delayed helper run, never a write.
  const childrenReady = (
    await Promise.all(
      STATE_SUBDIRS.map(async (name) => {
        const child = await lstatOrNull(path.join(userStateDir, name));
        return (
          child !== null &&
          child.isDirectory() &&
          child.uid === opts.uid &&
          (child.mode & 0o7777) === PRIVATE_DIR_MODE
        );
      }),
    )
  ).every(Boolean);

  if (modeNeedsOwner || !childrenReady) {
    await runAsAgent(opts.uid, ["prepare-state", userStateDir]);
    opts.log?.(`prepared ${userStateDir} for uid ${opts.uid}`);
  }
}

/** Create every directory for one user's agent and return their paths. */
export async function ensureAgentDirs(opts: {
  slackUserId: string;
  uid: number;
  workspaceDir: string;
  log?: (message: string) => void;
}): Promise<AgentDirs> {
  const dirs = agentDirsFor(opts);
  await ensureWorkspace({ workspaceDir: opts.workspaceDir, uid: opts.uid });
  await ensureUserStateDir({ uid: opts.uid, log: opts.log });
  return dirs;
}

/** Base directories shared by the bot. Safe to run on every start. */
export async function prepareRuntimeDirs(opts: {
  dataDir: string;
  workspacesDir: string;
  log: (message: string) => void;
}): Promise<{ stateDir: string }> {
  const stateDir = agentStateDir();

  // Secrets: readable only by the bot. chown before chmod, because a bind
  // mount may still be owned by the host user and CAP_FOWNER is not available.
  await fs.mkdir(opts.dataDir, { recursive: true, mode: 0o700 });
  if (runningAsRoot()) {
    const before = await lstatOrNull(opts.dataDir);
    await chownPath(opts.dataDir, BOT_UID, BOT_GID);
    await chmodPath(opts.dataDir, 0o700);

    // Verify, do not assume: a bind mount inherited from the host, or a stray
    // chmod, must not leave the credential store readable by an agent uid.
    const after = await lstatOrNull(opts.dataDir);
    if (after === null || (after.mode & 0o777) !== 0o700) {
      throw new Error(
        `data directory ${opts.dataDir} could not be restricted to mode 0700`,
      );
    }
    if (before !== null && (before.mode & 0o777) !== 0o700) {
      opts.log(`tightened ${opts.dataDir} to 0700 (was ${(before.mode & 0o777).toString(8).padStart(3, "0")})`);
    }

    // Store files left behind by an old image are owned by another uid and
    // would be unreadable here (no CAP_DAC_OVERRIDE): take them back.
    let dataEntries: Dirent[] = [];
    try {
      dataEntries = await fs.readdir(opts.dataDir, { withFileTypes: true });
    } catch {
      dataEntries = [];
    }
    for (const entry of dataEntries) {
      const entryPath = path.join(opts.dataDir, entry.name);
      if (entry.isSymbolicLink()) {
        // Never trust a link planted next to the credential store.
        await fs.rm(entryPath, { force: true }).catch(() => undefined);
        continue;
      }
      await chownPath(entryPath, BOT_UID, BOT_GID);
      if (entry.isFile() && /\.json$/.test(entry.name)) {
        await chmodPath(entryPath, 0o600);
      }
    }
  }

  // Workspaces: root owns the parent so an agent cannot mint new tenant dirs.
  await fs.mkdir(opts.workspacesDir, { recursive: true });
  if (runningAsRoot()) {
    await chownPath(opts.workspacesDir, BOT_UID, BOT_GID);
    await chmodPath(opts.workspacesDir, 0o755);
  }

  // Agent state: a root-owned parent the bot can traverse and the agents
  // cannot write to. Taking the parent back to root also repairs a directory
  // left behind by an older layout.
  await fs.mkdir(stateDir, { recursive: true });
  if (runningAsRoot()) {
    await chownPath(stateDir, BOT_UID, BOT_GID);
    await chmodPath(stateDir, 0o755);

    // Legacy shared config dir from the single-uid image. Its transcripts are
    // per-user now; make it root-only so no agent can read it. Only the
    // directory itself is touched (its parent, agent-state/, is root-owned):
    // its contents belonged to an old agent uid and are deliberately NOT
    // walked, chowned or deleted as root.
    const legacy = path.join(stateDir, "claude");
    const legacyInfo = await lstatOrNull(legacy);
    if (legacyInfo !== null) {
      if (legacyInfo.isSymbolicLink() || !legacyInfo.isDirectory()) {
        await fs.unlink(legacy);
      } else {
        await chownPath(legacy, BOT_UID, BOT_GID);
        await chmodPath(legacy, 0o700);
      }
      opts.log(
        `found legacy shared ${legacy}; it is now root-only and unused (per-user config dirs are agent-state/<uid>/claude). Its contents were not walked.`,
      );
    }
  }

  return { stateDir };
}
