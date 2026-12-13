import { existsSync, promises as fs } from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";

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
 *   workspaces/<id>/uploads   root:root 0755   bot-owned drop directory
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

/**
 * Mode for workspaces/<slackUserId> and agent-state/<uid>.
 *
 * 0710, not 0700: the SDK spawns the agent with `cwd` = the workspace, and the
 * chdir happens in the child before setpriv runs, while it is still uid 0. The
 * bot has dropped CAP_DAC_OVERRIDE (deliberately), so it needs the `--x` bit to
 * enter the directory at all - but it cannot list or read what the agent wrote.
 */
const USER_DIR_MODE = 0o710;

/** Bot-owned per-user directory that receives downloaded Slack files. */
const UPLOADS_MODE = 0o755;

/** Private directories inside agent-state/<uid>. */
const PRIVATE_DIR_MODE = 0o700;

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
 * Take a directory back to the bot so it can chmod and read it again. The bot
 * has CAP_CHOWN but not CAP_FOWNER, so chown must come before chmod.
 */
async function takeBack(target: string): Promise<void> {
  await chownPath(target, BOT_UID, BOT_GID);
  await chmodPath(target, 0o700);
}

/**
 * Recursively hand `target` and everything below it to `uid`.
 *
 * Directories owned by somebody else are first reclaimed to the bot (chown,
 * then chmod) so they can be listed; symlinks are lchown'd and never followed.
 * Nothing here trusts the tree: a malicious agent may have planted whatever it
 * likes inside its own workspace.
 */
async function handTreeToUid(target: string, uid: number): Promise<number> {
  let stat;
  try {
    stat = await fs.lstat(target);
  } catch {
    return 0;
  }

  let changed = 0;

  if (stat.isSymbolicLink()) {
    if (await chownPath(target, uid, uid)) changed += 1;
    return changed;
  }

  if (stat.isDirectory()) {
    if (runningAsRoot()) {
      if (stat.uid !== BOT_UID || stat.gid !== BOT_GID) {
        await chownPath(target, BOT_UID, BOT_GID);
      }
      // Tighten before handing ownership away: chmod needs ownership (the bot
      // has no CAP_FOWNER), and agent-created dirs may be world-readable.
      await chmodPath(target, PRIVATE_DIR_MODE);
    }

    let entries: Dirent[] = [];
    try {
      entries = await fs.readdir(target, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      changed += await handTreeToUid(path.join(target, entry.name), uid);
    }
  }

  if (await chownPath(target, uid, uid)) changed += 1;
  return changed;
}

/**
 * Verify `<workspace>/uploads` is a real, bot-owned directory. A symlink or
 * non-directory is removed (never followed); a real directory is just taken
 * back to root so its existing (agent-owned) files stay where they are.
 */
async function prepareUploadsDir(workspaceDir: string): Promise<void> {
  const uploadsDir = path.join(workspaceDir, "uploads");
  const info = await lstatOrNull(uploadsDir);

  if (info !== null && (!info.isDirectory() || info.isSymbolicLink())) {
    await fs.rm(uploadsDir, { recursive: false, force: true }).catch(() => undefined);
  }

  await fs.mkdir(uploadsDir, { mode: UPLOADS_MODE }).catch((err: unknown) => {
    if (errCode(err) !== "EEXIST") throw err;
  });
  await chownPath(uploadsDir, BOT_UID, BOT_GID);
  await chmodPath(uploadsDir, UPLOADS_MODE);
}

/**
 * Create/fix one user's workspace.
 *
 * Fast path: already `<uid>:0 0710` with a bot-owned `uploads/`, so a running
 * agent is never interrupted. Slow path: take the directory back, fix the tree,
 * recreate `uploads/`, then hand the top level to the user.
 */
export async function ensureWorkspace(opts: {
  workspaceDir: string;
  uid: number;
}): Promise<void> {
  if (!isValidAgentUid(opts.uid)) {
    throw new Error(`Refusing invalid agent uid ${opts.uid}`);
  }

  const { workspaceDir, uid } = opts;

  await fs.mkdir(workspaceDir, { recursive: true, mode: 0o700 });
  // Local dev has no ownership split; the bot owns everything anyway.
  await fs.mkdir(path.join(workspaceDir, "uploads"), {
    recursive: true,
    mode: UPLOADS_MODE,
  });
  if (!runningAsRoot()) return;

  const info = await lstatOrNull(workspaceDir);
  const ready =
    info !== null &&
    info.isDirectory() &&
    !info.isSymbolicLink() &&
    info.uid === uid &&
    info.gid === BOT_GID &&
    (info.mode & 0o7777) === USER_DIR_MODE;

  const uploadsInfo = await lstatOrNull(path.join(workspaceDir, "uploads"));
  const uploadsReady =
    uploadsInfo !== null &&
    uploadsInfo.isDirectory() &&
    uploadsInfo.uid === BOT_UID &&
    uploadsInfo.gid === BOT_GID &&
    (uploadsInfo.mode & 0o7777) === UPLOADS_MODE;

  if (ready && uploadsReady) return;

  if (info !== null && info.isSymbolicLink()) {
    // A symlinked workspace would make every later chown/write follow it.
    await fs.rm(workspaceDir, { force: true }).catch(() => undefined);
    await fs.mkdir(workspaceDir, { recursive: true, mode: 0o700 });
  }

  await takeBack(workspaceDir);

  // Fix every existing entry except uploads/, which stays bot-owned so the bot
  // can create the per-message subdirectories later.
  let entries: Dirent[] = [];
  try {
    entries = await fs.readdir(workspaceDir, { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const entry of entries) {
    if (entry.name === "uploads") continue;
    await handTreeToUid(path.join(workspaceDir, entry.name), uid);
  }
  await prepareUploadsDir(workspaceDir);

  // The top level is the only directory the bot may traverse (gid 0, --x).
  await chmodPath(workspaceDir, USER_DIR_MODE);
  await chownPath(workspaceDir, uid, BOT_GID);
}

/** Create/fix `agent-state/<uid>` plus home/, claude/ and tmp/. */
async function ensureUserStateDir(opts: {
  uid: number;
  log?: (message: string) => void;
}): Promise<void> {
  const stateDir = agentStateDir();
  const userStateDir = path.join(stateDir, String(opts.uid));
  const homeDir = path.join(userStateDir, "home");
  const configDir = path.join(userStateDir, "claude");
  const tmpDir = path.join(userStateDir, "tmp");

  await fs.mkdir(userStateDir, { recursive: true, mode: 0o700 });
  for (const dir of [homeDir, configDir, tmpDir]) {
    await fs.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  }
  if (!runningAsRoot()) return;

  const info = await lstatOrNull(userStateDir);
  const ready =
    info !== null &&
    info.isDirectory() &&
    !info.isSymbolicLink() &&
    info.uid === opts.uid &&
    info.gid === BOT_GID &&
    (info.mode & 0o7777) === USER_DIR_MODE;

  const childrenReady =
    ready &&
    (await Promise.all(
      [homeDir, configDir, tmpDir].map(async (dir) => {
        const child = await lstatOrNull(dir);
        return (
          child !== null &&
          child.isDirectory() &&
          child.uid === opts.uid &&
          child.gid === opts.uid &&
          (child.mode & 0o7777) === PRIVATE_DIR_MODE
        );
      }),
    )).every(Boolean);

  if (childrenReady) return;

  if (info !== null && info.isSymbolicLink()) {
    await fs.rm(userStateDir, { force: true }).catch(() => undefined);
    await fs.mkdir(userStateDir, { recursive: true, mode: 0o700 });
  }

  await takeBack(userStateDir);

  for (const dir of [homeDir, configDir, tmpDir]) {
    await fs.mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    await handTreeToUid(dir, opts.uid);
  }

  // chmod before chown: the bot owns the directory until the last step and has
  // no CAP_FOWNER to change modes afterwards.
  await chmodPath(userStateDir, USER_DIR_MODE);
  await chownPath(userStateDir, opts.uid, BOT_GID);
  opts.log?.(`prepared ${userStateDir} for uid ${opts.uid}`);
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
    // per-user now; reclaim it to root so it is not readable by any agent.
    const legacy = path.join(stateDir, "claude");
    const legacyInfo = await lstatOrNull(legacy);
    if (legacyInfo !== null) {
      await takeBack(legacy);
      await handTreeToUid(legacy, BOT_UID);
      await chmodPath(legacy, 0o700);
      opts.log(
        `found legacy shared ${legacy}; it is no longer used (per-user config dirs are agent-state/<uid>/claude)`,
      );
    }
  }

  return { stateDir };
}
