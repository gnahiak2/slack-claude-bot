import { promises as fs } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

import {
  keyIdOf,
  openForUser,
  sealForUser,
  type OpenedCredential,
} from "./crypto.js";
import type { KeyRing } from "./keys.js";

/**
 * Two tiny JSON stores:
 *
 *  - UserStore:    Slack user id -> encrypted Claude credential (v2 envelope)
 *  - SessionStore: "<channel>:<threadTs>:<slackUserId>" -> Claude Agent SDK
 *                  session id + owner
 *
 * Both keep their contents in memory after `init()` and write the whole file
 * atomically (temp file + fsync + rename). Mutations are serialized through a
 * per-store promise chain so two concurrent Slack events cannot interleave a
 * read-modify-write.
 *
 * Files under data/ are not secrets except users.json (whose values are
 * encrypted). They are still written 0600 inside a 0700 directory, and the
 * mode is re-checked and repaired on read and write, so a stray `chmod` does
 * not leave the credential store world readable.
 *
 * The same helpers (Mutex / readJsonFile / writeJsonAtomic) back the smaller
 * stores in uids.ts and dedupe.ts.
 */

export interface UserRecord {
  /** Sealed credential (JSON string produced by crypto.sealForUser). */
  sealed: string;
  updatedAt: string;
  /**
   * When the credential was saved. Records written before this field existed
   * have no value; the App Home then simply shows no date.
   */
  savedAt?: string;
}

/** What the store knows about a user's credential, without handing out a token. */
export type CredentialRead =
  | { state: "missing" }
  | { state: "unreadable" }
  | { state: "ok"; token: string; savedAt: string | null };

export interface SessionRecord {
  sessionId: string;
  /** Slack user who owns this session (its transcript lives in their config dir). */
  ownerUserId: string;
  updatedAt: string;
  /** Slack ts of the message that last used this session (for resumed context). */
  lastTs?: string;
}

/**
 * A thread the bot has taken part in, kept independently of any stored session.
 *
 * `thread` participation ("reply when someone answers in a thread where I have
 * answered before") and the "re-read the thread from Slack after a session was
 * dropped" rule both need this: a run that used Slack search deletes its
 * session, and without this mark the thread would look new.
 */
export interface ThreadMark {
  updatedAt: string;
  /** When the session for this thread was dropped because Slack search was used. */
  searchDroppedAt?: string;
}

interface UsersFile {
  version: 1;
  users: Record<string, UserRecord>;
}

interface SessionsFile {
  version: 1;
  sessions: Record<string, SessionRecord>;
  /** Optional so a file written by an older build loads unchanged. */
  threads?: Record<string, ThreadMark>;
}

export interface UserStoreOptions {
  /** Log sink; messages never contain credential values. */
  log?: (message: string) => void;
}

export interface RotationReport {
  total: number;
  reencrypted: number;
  alreadyActive: number;
  failed: number;
  /** Record count per key id before rotation (including "legacy"). */
  kidsBefore: Record<string, number>;
  /** Record count per key id after rotation. */
  kidsAfter: Record<string, number>;
}

/** Slack user ids are [A-Z0-9]; kept strict so they are safe in paths. */
export function isSafeSlackId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

/** Serializes async mutations so file writes never interleave. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    // Keep the chain alive even when a mutation rejects.
    this.tail = result.catch(() => undefined);
    return result;
  }
}

/**
 * Force `path` to an exact mode when it is an existing regular file. Returns
 * true when the mode was changed. Symlinks and missing files are left alone
 * (the startup pass in privileges.ts removes links under data/).
 */
export async function ensureFileMode(path: string, mode = 0o600): Promise<boolean> {
  let info;
  try {
    info = await fs.lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
  if (info.isSymbolicLink() || !info.isFile()) return false;
  if ((info.mode & 0o777) === mode) return false;
  await fs.chmod(path, mode);
  return true;
}

/**
 * A store file exists but is not valid JSON. The bot refuses to start rather
 * than treat it as empty, because the next write would overwrite every record.
 * `backupPath` is a 0600 copy kept for recovery; the original is left in place.
 */
export class CorruptStoreError extends Error {
  constructor(
    readonly filePath: string,
    readonly backupPath: string | null,
    cause?: unknown,
  ) {
    super(
      `${filePath} is not valid JSON, so the bot will not start with it (starting empty would ` +
        `overwrite every record on the next write). ` +
        (backupPath
          ? `A copy was kept at ${backupPath} and the original was left untouched. `
          : `No backup copy could be made. `) +
        `Restore a good copy of the file (or move it away on purpose to start empty), then restart.`,
      cause === undefined ? undefined : { cause },
    );
    this.name = "CorruptStoreError";
  }
}

/** The only schema version the current stores write and accept. */
export const STORE_VERSION = 1;

/**
 * A store file parsed as JSON but whose shape or version is not one this build
 * understands. Like a corrupt file, it must stop the bot: treating an unknown
 * shape as "empty" would overwrite every record on the next write.
 */
export class InvalidStoreError extends Error {
  constructor(
    readonly filePath: string,
    readonly detail: string,
  ) {
    super(
      `${filePath} is valid JSON but ${detail}, so the bot will not start with it. ` +
        `Treating an unrecognised file as empty would overwrite its records on the next write. ` +
        `Restore a compatible file (or move this one away on purpose to start empty), then restart.`,
    );
    this.name = "InvalidStoreError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate a parsed store file against the expected version and shape.
 *
 * Returns `{}` when the file does not exist yet (`parsed === null`). A file
 * that is not a JSON object, has no version, has a different version, or lacks
 * a required object-typed section throws `InvalidStoreError`.
 *
 * Unknown *entries* inside a known section are still handled per store (each
 * one drops or normalises malformed records); this validates the file envelope
 * so a file from a different build cannot be silently replaced.
 */
export function loadStoreData<T extends object>(
  filePath: string,
  parsed: unknown,
  spec: {
    version?: number;
    /** Sections that must be present and must be JSON objects. */
    required?: readonly string[];
    /** Sections that may be absent but, when present, must be objects. */
    objects?: readonly string[];
  },
): Partial<T> {
  if (parsed === null) return {} as Partial<T>;
  if (!isPlainObject(parsed)) {
    throw new InvalidStoreError(filePath, "does not contain a JSON object");
  }

  const expected = spec.version ?? STORE_VERSION;
  const version = parsed.version;
  if (version === undefined) {
    throw new InvalidStoreError(filePath, "has no version field");
  }
  if (typeof version !== "number" || !Number.isInteger(version)) {
    throw new InvalidStoreError(filePath, `has a non-integer version (${String(version)})`);
  }
  if (version !== expected) {
    throw new InvalidStoreError(
      filePath,
      `has version ${version}, but this build understands only version ${expected}`,
    );
  }

  for (const key of spec.required ?? []) {
    if (!isPlainObject(parsed[key])) {
      throw new InvalidStoreError(filePath, `has no "${key}" object`);
    }
  }
  for (const key of spec.objects ?? []) {
    if (parsed[key] !== undefined && !isPlainObject(parsed[key])) {
      throw new InvalidStoreError(filePath, `has a non-object "${key}" section`);
    }
  }

  return parsed as Partial<T>;
}

/** Copy the unreadable bytes to `<path>.corrupt-<timestamp>` (0600, never overwritten). */async function keepCorruptCopy(path: string, raw: string): Promise<string | null> {
  // A restart loop must not pile up identical copies: reuse one that matches.
  try {
    const prefix = `${basename(path)}.corrupt-`;
    for (const name of await fs.readdir(dirname(path))) {
      if (!name.startsWith(prefix)) continue;
      const existing = join(dirname(path), name);
      if ((await fs.readFile(existing, "utf8").catch(() => null)) === raw) return existing;
    }
  } catch {
    // fall through and write a new copy
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const copy = `${path}.corrupt-${stamp}${attempt === 0 ? "" : `-${attempt}`}`;
    try {
      const handle = await fs.open(copy, "wx", 0o600);
      try {
        await handle.writeFile(raw, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      return copy;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      return null;
    }
  }
  return null;
}

export async function readJsonFile<T>(path: string): Promise<T | null> {
  // Enforce the 0600 rule before the contents (which may be credentials) are
  // read into memory.
  await ensureFileMode(path, 0o600);

  let raw: string;
  try {
    raw = await fs.readFile(path, "utf8");
  } catch (err) {
    // ENOENT means "no store yet": start empty. Anything else is a real error.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    // Never return null here: callers would start empty and the next write
    // would destroy the records that are still in this file.
    throw new CorruptStoreError(path, await keepCorruptCopy(path, raw), err);
  }
}



/**
 * Write a file atomically: temp file in the same directory, fsync it, then
 * rename over the destination, then fsync the directory so the rename is
 * durable. The final file is always mode 0600.
 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });

  const tmp = join(
    dirname(path),
    `.${randomBytes(8).toString("hex")}.tmp`,
  );

  const body = `${JSON.stringify(value, null, 2)}\n`;
  const handle = await fs.open(tmp, "w", 0o600);
  try {
    await handle.writeFile(body, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }

  try {
    await fs.rename(tmp, path);
  } catch (err) {
    await fs.rm(tmp, { force: true });
    throw err;
  }

  // rename keeps the temp file's mode, but enforce it explicitly so the rule
  // holds regardless of the process umask or a pre-existing destination file.
  await fs.chmod(path, 0o600);

  // Best-effort directory fsync (not supported on every platform/filesystem).
  try {
    const dir = await fs.open(dirname(path), "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } catch {
    /* ignore */
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "unknown error";
}

function countKids(users: Record<string, UserRecord>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of Object.values(users)) {
    const kid = keyIdOf(record.sealed);
    counts[kid] = (counts[kid] ?? 0) + 1;
  }
  return counts;
}

/**
 * Per-user credentials.
 *
 * Reads decrypt with the key id stored in the record; a v1 record (or a v2
 * record under an older key id) is transparently re-encrypted with the active
 * key and persisted. A record that cannot be decrypted is treated as "logged
 * out": the user is asked to /claude-login again and the failure is logged
 * without any value.
 */
export class UserStore {
  private readonly mutex = new Mutex();
  private users: Record<string, UserRecord> = {};
  private readonly log: (message: string) => void;

  constructor(
    private readonly filePath: string,
    private readonly ring: KeyRing,
    options: UserStoreOptions = {},
  ) {
    this.log = options.log ?? (() => undefined);
  }

  async init(): Promise<void> {
    const data = loadStoreData<UsersFile>(
      this.filePath,
      await readJsonFile<UsersFile>(this.filePath),
      { required: ["users"] },
    );
    this.users = data.users ?? {};
  }

  /**
   * Decrypted token for a user, or null when not logged in (or when the stored
   * record cannot be decrypted). Decryption happens here, right before the
   * token is used; nothing is cached.
   */
  async getToken(userId: string): Promise<string | null> {
    const read = await this.readCredential(userId);
    return read.state === "ok" ? read.token : null;
  }

  /**
   * The credential state for the App Home: missing, unreadable (wrong key,
   * tampered record), or readable with its `savedAt`. Only `ok` carries token
   * material, and the caller decides what (never all of it) to render.
   */
  async readCredential(userId: string): Promise<CredentialRead> {
    const record = this.users[userId];
    if (!record) return { state: "missing" };

    let opened: OpenedCredential;
    try {
      opened = openForUser(this.ring, userId, record.sealed);
    } catch (err) {
      // Wrong/missing key, tampered record, or a record copied from another
      // user. Ask for a re-login instead of failing the whole bot.
      this.log(
        `could not decrypt credential for user=${userId}: ${errorMessage(err)}; ` +
          "treating the user as logged out (they need /claude-login)",
      );
      return { state: "unreadable" };
    }

    if (opened.needsRotation) {
      // Best effort: the token is valid regardless of whether the rewrite works.
      await this.reencrypt(userId, record.sealed, opened.token, opened.kid).catch(
        (err: unknown) => {
          this.log(
            `could not re-encrypt credential for user=${userId} under key ` +
              `"${this.ring.active.id}": ${errorMessage(err)}`,
          );
        },
      );
    }

    return {
      state: "ok",
      token: opened.token,
      savedAt: typeof record.savedAt === "string" ? record.savedAt : null,
    };
  }

  has(userId: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.users, userId);
  }

  async setToken(userId: string, token: string): Promise<void> {
    if (!isSafeSlackId(userId)) throw new Error("Invalid Slack user id");
    await this.mutex.run(async () => {
      const now = new Date().toISOString();
      this.users = {
        ...this.users,
        [userId]: {
          sealed: sealForUser(this.ring, userId, token),
          updatedAt: now,
          savedAt: now,
        },
      };
      await this.persist();
    });
  }

  /** Returns true when an entry was removed. */
  async deleteToken(userId: string): Promise<boolean> {
    return this.mutex.run(async () => {
      if (!this.has(userId)) return false;
      const next = { ...this.users };
      delete next[userId];
      this.users = next;
      await this.persist();
      return true;
    });
  }

  /**
   * Re-encrypt every readable record with the active key. Used by
   * `bun run rotate-keys`; the bot also does this lazily per user on read.
   *
   * Undecryptable records are left untouched and counted, never printed.
   */
  async rotateAll(): Promise<RotationReport> {
    return this.mutex.run(async () => {
      const report: RotationReport = {
        total: 0,
        reencrypted: 0,
        alreadyActive: 0,
        failed: 0,
        kidsBefore: countKids(this.users),
        kidsAfter: {},
      };

      const next = { ...this.users };
      for (const [userId, record] of Object.entries(this.users)) {
        report.total += 1;
        let opened: OpenedCredential;
        try {
          opened = openForUser(this.ring, userId, record.sealed);
        } catch (err) {
          report.failed += 1;
          this.log(
            `rotation: could not decrypt credential for user=${userId}: ${errorMessage(err)}`,
          );
          continue;
        }

        if (!opened.needsRotation) {
          report.alreadyActive += 1;
          continue;
        }

        next[userId] = {
          sealed: sealForUser(this.ring, userId, opened.token),
          updatedAt: new Date().toISOString(),
          // Rotation re-seals the same credential: it was not saved again.
          ...(record.savedAt ? { savedAt: record.savedAt } : {}),
        };
        report.reencrypted += 1;
      }

      if (report.reencrypted > 0) {
        this.users = next;
        await this.persist();
      }

      report.kidsAfter = countKids(this.users);
      return report;
    });
  }

  private reencrypt(
    userId: string,
    expectedSealed: string,
    token: string,
    fromKid: string,
  ): Promise<void> {
    return this.mutex.run(async () => {
      const current = this.users[userId];
      // Another handle replaced the record while we were decrypting: keep it.
      if (!current || current.sealed !== expectedSealed) return;

      this.users = {
        ...this.users,
        [userId]: {
          sealed: sealForUser(this.ring, userId, token),
          updatedAt: new Date().toISOString(),
          // A rotation is not a new save: keep the original date.
          ...(current.savedAt ? { savedAt: current.savedAt } : {}),
        },
      };
      await this.persist();
      this.log(
        `re-encrypted credential for user=${userId} from ${fromKid} to "${this.ring.active.id}"`,
      );
    });
  }

  private persist(): Promise<void> {
    const payload: UsersFile = { version: 1, users: this.users };
    return writeJsonAtomic(this.filePath, payload);
  }
}

/**
 * Session key for one (channel, thread, Slack user).
 *
 * A Claude session's transcript lives in that user's CLAUDE_CONFIG_DIR, so it
 * cannot be shared with anyone else: the same thread gets one session per user,
 * and a second user's first message starts from the thread transcript instead
 * of resuming someone else's session.
 */
export function sessionKey(channel: string, threadTs: string, userId: string): string {
  return `${channel}:${threadTs}:${userId}`;
}

export class SessionStore {
  private readonly mutex = new Mutex();
  private sessions: Record<string, SessionRecord> = {};
  private threads: Record<string, ThreadMark> = {};

  constructor(private readonly filePath: string) {}

  async init(): Promise<void> {
    const data = loadStoreData<SessionsFile>(
      this.filePath,
      await readJsonFile<SessionsFile>(this.filePath),
      { required: ["sessions"], objects: ["threads"] },
    );
    this.sessions = data.sessions ?? {};
    const threads: Record<string, ThreadMark> = {};
    for (const [key, raw] of Object.entries(data.threads ?? {})) {
      if (typeof raw !== "object" || raw === null) continue;
      const record = raw as unknown as Record<string, unknown>;
      if (typeof record.updatedAt !== "string" || !Number.isFinite(Date.parse(record.updatedAt))) {
        continue;
      }
      threads[key] = {
        updatedAt: record.updatedAt,
        ...(typeof record.searchDroppedAt === "string" &&
        Number.isFinite(Date.parse(record.searchDroppedAt))
          ? { searchDroppedAt: record.searchDroppedAt }
          : {}),
      };
    }
    this.threads = threads;
  }

  get(key: string): SessionRecord | null {
    return this.sessions[key] ?? null;
  }

  async set(
    key: string,
    sessionId: string,
    ownerUserId: string,
    lastTs?: string,
  ): Promise<void> {
    await this.mutex.run(async () => {
      this.sessions = {
        ...this.sessions,
        [key]: {
          sessionId,
          ownerUserId,
          updatedAt: new Date().toISOString(),
          ...(typeof lastTs === "string" && /^[0-9]{1,20}\.[0-9]{1,10}$/.test(lastTs)
            ? { lastTs }
            : {}),
        },
      };
      await this.persist();
    });
  }

  /**
   * Remember that the bot has taken part in this thread, with or without a
   * stored session. `searchDropped: true` also records that a session was
   * dropped because the run used Slack search, so the next run in the thread
   * re-reads the history from Slack instead of silently starting blank.
   */
  async markThread(
    channel: string,
    threadTs: string,
    options: { searchDropped?: boolean } = {},
  ): Promise<void> {
    const key = `${channel}:${threadTs}`;
    const nowIso = new Date().toISOString();
    await this.mutex.run(async () => {
      const previous = this.threads[key];
      this.threads = {
        ...this.threads,
        [key]: {
          updatedAt: nowIso,
          ...(options.searchDropped === true
            ? { searchDroppedAt: nowIso }
            : previous?.searchDroppedAt !== undefined
              ? { searchDroppedAt: previous.searchDroppedAt }
              : {}),
        },
      };
      await this.persist();
    });
  }

  /** The thread mark for one thread, or null. */
  threadMark(channel: string, threadTs: string): ThreadMark | null {
    return this.threads[`${channel}:${threadTs}`] ?? null;
  }

  /** Remove one session key (e.g. `!restart` in a thread). */
  async delete(key: string): Promise<boolean> {
    return this.mutex.run(async () => {
      if (!Object.prototype.hasOwnProperty.call(this.sessions, key)) return false;
      const next = { ...this.sessions };
      delete next[key];
      this.sessions = next;
      await this.persist();
      return true;
    });
  }

  /** Remove every session belonging to this user. Returns the count removed. */
  async deleteAllForUser(userId: string): Promise<number> {
    return this.mutex.run(async () => {
      const next: Record<string, SessionRecord> = {};
      let removed = 0;
      for (const [key, record] of Object.entries(this.sessions)) {
        if (record.ownerUserId === userId) {
          removed += 1;
        } else {
          next[key] = record;
        }
      }
      if (removed > 0) {
        this.sessions = next;
        await this.persist();
      }
      return removed;
    });
  }

  /** Sessions unused for longer than this are pruned from sessions.json. */
  static readonly MAX_UNUSED_MS = 90 * 24 * 60 * 60 * 1000;

  /**
   * Remove entries whose last use is older than `maxAgeMs` (default 90 days).
   * A record with an unparsable timestamp is treated as stale and removed.
   * Returns the number of removed entries.
   */
  async pruneUnused(
    maxAgeMs: number = SessionStore.MAX_UNUSED_MS,
    now: number = Date.now(),
  ): Promise<number> {
    return this.mutex.run(async () => {
      const next: Record<string, SessionRecord> = {};
      let removed = 0;
      for (const [key, record] of Object.entries(this.sessions)) {
        const updated = Date.parse(record.updatedAt);
        if (!Number.isFinite(updated) || now - updated > maxAgeMs) {
          removed += 1;
        } else {
          next[key] = record;
        }
      }
      const nextThreads: Record<string, ThreadMark> = {};
      let threadsRemoved = 0;
      for (const [key, mark] of Object.entries(this.threads)) {
        const updated = Date.parse(mark.updatedAt);
        if (!Number.isFinite(updated) || now - updated > maxAgeMs) {
          threadsRemoved += 1;
        } else {
          nextThreads[key] = mark;
        }
      }
      if (removed > 0 || threadsRemoved > 0) {
        this.sessions = next;
        this.threads = nextThreads;
        await this.persist();
      }
      return removed;
    });
  }

  /**
   * True when the bot has taken part in this thread: a stored session, or a
   * thread mark left behind by a session that was dropped (Slack search).
   */
  hasThread(channel: string, threadTs: string): boolean {
    const key = `${channel}:${threadTs}`;
    if (this.threads[key] !== undefined) return true;
    const prefix = `${key}:`;
    return Object.keys(this.sessions).some((session) => session.startsWith(prefix));
  }

  /** How many thread sessions this user owns (App Home). */
  countForUser(userId: string): number {
    return Object.values(this.sessions).filter(
      (record) => record.ownerUserId === userId,
    ).length;
  }

  private persist(): Promise<void> {
    const payload: SessionsFile = {
      version: 1,
      sessions: this.sessions,
      ...(Object.keys(this.threads).length > 0 ? { threads: this.threads } : {}),
    };
    return writeJsonAtomic(this.filePath, payload);
  }
}
