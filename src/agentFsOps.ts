import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";

import {
  MAX_FILE_BYTES,
  isSafeSlackTs,
  sanitizeFilename,
} from "./uploads.js";

/**
 * Filesystem work that happens INSIDE an agent-writable directory.
 *
 * The bot is root, and the agent uid owns its workspace and agent-state/<uid>:
 * it can rename, replace and symlink anything in there at any moment. Root
 * therefore never creates, writes, chowns, chmods or walks anything beneath
 * those directories. Instead the bot spawns `agentFsCli.js` as the user's own
 * uid (same setpriv flags as claude-as-agent, see privileges.runAsAgent) and
 * these functions run there. As that uid the kernel enforces permissions, so a
 * swapped symlink can only ever point at things the user can already reach.
 *
 * Nothing in this module may be called as uid 0 against a user directory.
 */

/** Workspace and per-user state roots: the owner and gid 0 (bot) may enter. */
export const USER_DIR_MODE = 0o710;
/** Everything the helper creates for the user is private to that uid. */
export const PRIVATE_DIR_MODE = 0o700;
export const STATE_SUBDIRS = ["home", "claude", "tmp"] as const;

function selfUid(): number {
  if (typeof process.getuid !== "function") {
    throw new Error("agentFs needs a POSIX uid");
  }
  return process.getuid();
}

function assertAbsolute(p: string, what: string): void {
  if (!path.isAbsolute(p) || p.includes("\0")) {
    throw new Error(`${what} must be an absolute path`);
  }
}

/** chmod a directory through an fd, refusing symlinks and non-directories. */
async function chmodDirNoFollow(dir: string, mode: number): Promise<void> {
  const handle = await fs.open(
    dir,
    constants.O_RDONLY | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const info = await handle.stat();
    if (info.uid !== selfUid()) {
      throw new Error(`${dir} is not owned by uid ${selfUid()}`);
    }
    if ((info.mode & 0o7777) !== mode) await handle.chmod(mode);
  } finally {
    await handle.close();
  }
}

/**
 * Make `target` a real directory owned by this uid with exactly `mode`.
 *
 * Anything else sitting at that name (a symlink, a plain file, or a directory
 * owned by someone else such as the old bot-owned `uploads/`) is renamed aside
 * to `<name>.legacy-<time>-<rand>`, never followed, deleted or recursed into.
 * rename() needs only write access to the parent, which the user has.
 */
export async function ensureOwnDir(
  target: string,
  mode: number,
): Promise<{ movedAside: string | null }> {
  assertAbsolute(target, "directory");
  const uid = selfUid();
  let movedAside: string | null = null;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    let info = await fs.lstat(target).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });

    if (info !== null && (info.isSymbolicLink() || !info.isDirectory() || info.uid !== uid)) {
      movedAside = `${target}.legacy-${Date.now()}-${randomBytes(3).toString("hex")}`;
      await fs.rename(target, movedAside);
      info = null;
    }

    if (info === null) {
      try {
        await fs.mkdir(target, { mode });
      } catch (err) {
        // Lost a race with something creating the name: look again.
        if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw err;
      }
    }

    await chmodDirNoFollow(target, mode);
    return { movedAside };
  }
  throw new Error(`could not settle ${target}: it keeps changing`);
}

/** `chmod 0710` the workspace root (owned by this uid) and nothing else. */
export async function prepareWorkspace(workspaceDir: string): Promise<void> {
  assertAbsolute(workspaceDir, "workspace");
  await chmodDirNoFollow(workspaceDir, USER_DIR_MODE);
}

/** `agent-state/<uid>`: mode the root, then home/claude/tmp as private dirs. */
export async function prepareState(userStateDir: string): Promise<void> {
  assertAbsolute(userStateDir, "state directory");
  await chmodDirNoFollow(userStateDir, USER_DIR_MODE);
  for (const name of STATE_SUBDIRS) {
    await ensureOwnDir(path.join(userStateDir, name), PRIVATE_DIR_MODE);
  }
}

/**
 * Store one downloaded attachment as `<workspace>/uploads/<ts>/<name>`.
 *
 * uploads/ and uploads/<ts>/ are ordinary directories owned by this uid. The
 * file itself is created O_CREAT|O_EXCL|O_NOFOLLOW, so a planted symlink or an
 * existing file makes the write fail rather than land somewhere else.
 */
export async function putUpload(opts: {
  workspaceDir: string;
  ts: string;
  name: string;
  data: Buffer;
  maxBytes?: number;
}): Promise<string> {
  assertAbsolute(opts.workspaceDir, "workspace");
  if (!isSafeSlackTs(opts.ts)) throw new Error("invalid message timestamp");
  if (opts.name.length === 0 || sanitizeFilename(opts.name) !== opts.name) {
    throw new Error("unsafe file name");
  }
  if (opts.data.byteLength > (opts.maxBytes ?? MAX_FILE_BYTES)) {
    throw new Error("file is larger than the limit");
  }

  const uploads = path.join(opts.workspaceDir, "uploads");
  await ensureOwnDir(uploads, PRIVATE_DIR_MODE);
  const messageDir = path.join(uploads, opts.ts);
  await ensureOwnDir(messageDir, PRIVATE_DIR_MODE);

  const target = path.join(messageDir, opts.name);
  const handle = await fs.open(
    target,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    await handle.writeFile(opts.data);
    await handle.sync();
  } catch (err) {
    await handle.close();
    await fs.unlink(target).catch(() => undefined);
    throw err;
  }
  await handle.close();
  return target;
}
