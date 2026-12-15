/**
 * Pending revocations: a Slack grant the bot deleted but Slack has not
 * confirmed revoking yet.
 *
 * Why this exists: `auth.revoke` is a network call to Slack and it can fail
 * (an outage, a timeout, a rate limit). Deleting the local record is right —
 * the bot must stop using the token immediately — but the token itself would
 * stay live in Slack, and telling the user "revoked and deleted" would be a lie
 * about the part that matters most.
 *
 * So the delete is always immediate, and the *intent to revoke* is stored
 * separately, in its own sealed record:
 *
 *     sealForUser(ring, "slack-pending-revocation:<slackUserId>", JSON.stringify(record))
 *
 * The purpose-bound id means this ciphertext can never be opened as a Slack
 * token, a Claude credential, a memory note, a connector field or anything else,
 * and `slackRevocations` never hands the token to a run: nothing but the revoker
 * reads it, and the revoker only ever calls `auth.revoke` with it. The record is
 * removed the moment Slack confirms (or says the grant is already gone), and it
 * is given up after {@link PENDING_REVOCATION_TTL_MS} with a loud log line.
 *
 * Retries use exponential backoff (30 s, 1 m, 2 m, … capped at 6 h), are run
 * once at startup and then swept on a timer. An expired access token with a
 * refresh token is refreshed first so there is a live token to revoke; a refresh
 * that reports the grant already gone is a success.
 */

import { keyIdOf, openForUser, sealForUser } from "./crypto.js";
import type { KeyRing } from "./keys.js";
import {
  ALREADY_REVOKED_ERRORS,
  type OAuthExchangeOutcome,
  type RevokeOutcome,
} from "./slackOAuth.js";
import type { SlackTokenBundle } from "./slackUserTokens.js";
import {
  Mutex,
  isSafeSlackId,
  loadStoreData,
  readJsonFile,
  writeJsonAtomic,
  type RotationReport,
} from "./store.js";

/** Give up (with a warning) after this long: a month of retries is plenty. */
export const PENDING_REVOCATION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** First retry delay; doubles per attempt. */
export const FIRST_RETRY_MS = 30_000;
/** Backoff ceiling. */
export const MAX_RETRY_MS = 6 * 60 * 60 * 1000;
/** How often due records are looked at. */
export const REVOCATION_SWEEP_MS = 60_000;

export interface PendingRevocation {
  userId: string;
  /** The token Slack must revoke. Only the revoker reads this. */
  accessToken: string;
  refreshToken: string | null;
  /** Epoch ms when `accessToken` expires, when Slack said. */
  expiresAt: number | null;
  teamId: string | null;
  enterpriseId: string | null;
  appId: string;
  /** ISO timestamp of the disconnect that created this record. */
  disconnectedAt: string;
  attempts: number;
  /** Epoch ms of the next attempt. */
  nextAttemptAt: number;
}

interface StoredRevocation {
  sealed: string;
  updatedAt: string;
}

interface RevocationsFile {
  version: 1;
  users: Record<string, StoredRevocation>;
}

/** Purpose-bound pseudo id: never a Slack user id, so it cannot collide. */
export function revocationBinding(userId: string): string {
  return `slack-pending-revocation:${userId}`;
}

/** Exponential backoff for attempt `attempts` (1-based), capped. */
export function retryDelayMs(attempts: number): number {
  const step = Math.max(1, Math.trunc(attempts));
  const delay = FIRST_RETRY_MS * 2 ** Math.min(step - 1, 20);
  return Math.min(delay, MAX_RETRY_MS);
}

function isRecord(value: unknown): value is PendingRevocation {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.userId !== "string" || !isSafeSlackId(record.userId)) return false;
  if (typeof record.accessToken !== "string" || record.accessToken.length === 0) return false;
  if (record.refreshToken !== null && typeof record.refreshToken !== "string") return false;
  if (record.expiresAt !== null && typeof record.expiresAt !== "number") return false;
  if (record.teamId !== null && typeof record.teamId !== "string") return false;
  if (record.enterpriseId !== null && typeof record.enterpriseId !== "string") return false;
  if (typeof record.appId !== "string") return false;
  if (typeof record.disconnectedAt !== "string") return false;
  if (typeof record.attempts !== "number" || !Number.isFinite(record.attempts)) return false;
  if (typeof record.nextAttemptAt !== "number" || !Number.isFinite(record.nextAttemptAt)) {
    return false;
  }
  return true;
}

/**
 * Sealed, per-user store of grants waiting to be revoked (`data/slack-pending-revocations.json`).
 */
export class PendingRevocationStore {
  private readonly mutex = new Mutex();
  private records: Record<string, StoredRevocation> = {};
  /** Users whose unreadable record was already reported. */
  private readonly warned = new Set<string>();
  private readonly log: (message: string) => void;
  private readonly now: () => number;

  constructor(
    private readonly filePath: string,
    private readonly ring: KeyRing,
    options: { log?: (message: string) => void; now?: () => number } = {},
  ) {
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? Date.now;
  }

  async init(): Promise<void> {
    const data = loadStoreData<RevocationsFile>(
      this.filePath,
      await readJsonFile<RevocationsFile>(this.filePath),
      { required: ["users"] },
    );
    const users: Record<string, StoredRevocation> = {};
    for (const [userId, raw] of Object.entries(data.users ?? {})) {
      if (!isSafeSlackId(userId)) {
        this.log("slack revocations: dropping a record with an invalid user id");
        continue;
      }
      if (
        typeof raw !== "object" ||
        raw === null ||
        typeof (raw as { sealed?: unknown }).sealed !== "string"
      ) {
        this.log(`slack revocations: dropping a malformed record for user=${userId}`);
        continue;
      }
      users[userId] = {
        sealed: (raw as { sealed: string }).sealed,
        updatedAt:
          typeof (raw as { updatedAt?: unknown }).updatedAt === "string"
            ? (raw as { updatedAt: string }).updatedAt
            : new Date(this.now()).toISOString(),
      };
    }
    this.records = users;
  }

  has(userId: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.records, userId);
  }

  /** Queue the intent to revoke a grant this bot has just deleted. */
  async add(bundle: SlackTokenBundle): Promise<void> {
    if (!isSafeSlackId(bundle.userId)) throw new Error("Invalid Slack user id");
    const now = this.now();
    const previous = this.records[bundle.userId];
    if (previous !== undefined) {
      const opened = this.open(bundle.userId, previous);
      if (opened !== null && opened.accessToken !== bundle.accessToken) {
        // One pending record per user: a second disconnect before the first was
        // revoked replaces it, and the older grant needs the admin path.
        this.log(
          `slack revocations: user=${bundle.userId} disconnected again before the previous grant was revoked; the older token can no longer be retried here, remove the app's access in Slack if it matters`,
        );
      }
    }
    const record: PendingRevocation = {
      userId: bundle.userId,
      accessToken: bundle.accessToken,
      refreshToken: bundle.refreshToken,
      expiresAt: bundle.expiresAt,
      teamId: bundle.teamId,
      enterpriseId: bundle.enterpriseId,
      appId: bundle.appId,
      disconnectedAt: new Date(now).toISOString(),
      attempts: 0,
      nextAttemptAt: now,
    };
    await this.mutex.run(async () => {
      this.records = { ...this.records, [bundle.userId]: this.seal(bundle.userId, record) };
      await this.persist();
    });
  }

  async remove(userId: string): Promise<boolean> {
    return this.mutex.run(async () => {
      if (this.records[userId] === undefined) return false;
      const next = { ...this.records };
      delete next[userId];
      this.records = next;
      await this.persist();
      return true;
    });
  }

  /** Every readable record (a record that cannot be decrypted is reported once). */
  async list(): Promise<PendingRevocation[]> {
    return this.mutex.run(async () => {
      const out: PendingRevocation[] = [];
      for (const [userId, stored] of Object.entries(this.records)) {
        const opened = this.open(userId, stored);
        if (opened === null) continue;
        out.push(opened);
      }
      return out;
    });
  }

  /** Records whose next attempt is due at `now`. */
  async due(now: number = this.now()): Promise<PendingRevocation[]> {
    return (await this.list()).filter((record) => record.nextAttemptAt <= now);
  }

  /** Persist the new attempt count and next attempt time. */
  async recordAttempt(args: {
    userId: string;
    attempts: number;
    nextAttemptAt: number;
  }): Promise<void> {
    if (!isSafeSlackId(args.userId)) return;
    await this.mutex.run(async () => {
      const stored = this.records[args.userId];
      if (stored === undefined) return;
      const opened = this.open(args.userId, stored);
      if (opened === null) return;
      const next: PendingRevocation = {
        ...opened,
        attempts: Math.max(0, Math.trunc(args.attempts)),
        nextAttemptAt: args.nextAttemptAt,
      };
      this.records = {
        ...this.records,
        [args.userId]: this.seal(args.userId, next),
      };
      await this.persist();
    });
  }

  /** Re-encrypt every readable record with the active key (`npm run rotate-keys`). */
  async rotateAll(): Promise<RotationReport> {
    return this.mutex.run(async () => {
      const countKids = (records: Record<string, StoredRevocation>): Record<string, number> => {
        const counts: Record<string, number> = {};
        for (const record of Object.values(records)) {
          const kid = keyIdOf(record.sealed);
          counts[kid] = (counts[kid] ?? 0) + 1;
        }
        return counts;
      };

      const report: RotationReport = {
        total: 0,
        reencrypted: 0,
        alreadyActive: 0,
        failed: 0,
        kidsBefore: countKids(this.records),
        kidsAfter: {},
      };
      const next: Record<string, StoredRevocation> = { ...this.records };
      for (const [userId, stored] of Object.entries(this.records)) {
        report.total += 1;
        const binding = revocationBinding(userId);
        if (keyIdOf(stored.sealed) === "legacy") {
          report.failed += 1;
          continue;
        }
        let opened;
        try {
          opened = openForUser(this.ring, binding, stored.sealed);
        } catch {
          report.failed += 1;
          continue;
        }
        if (!opened.needsRotation) {
          report.alreadyActive += 1;
          continue;
        }
        next[userId] = {
          sealed: sealForUser(this.ring, binding, opened.token),
          updatedAt: stored.updatedAt,
        };
        report.reencrypted += 1;
      }
      if (report.reencrypted > 0) {
        this.records = next;
        await this.persist();
      }
      report.kidsAfter = countKids(this.records);
      return report;
    });
  }

  private seal(userId: string, record: PendingRevocation): StoredRevocation {
    return {
      sealed: sealForUser(this.ring, revocationBinding(userId), JSON.stringify(record)),
      updatedAt: new Date(this.now()).toISOString(),
    };
  }

  private open(userId: string, stored: StoredRevocation): PendingRevocation | null {
    const binding = revocationBinding(userId);
    const warn = (message: string): void => {
      // Once per record: the sweep runs every minute and must not spam.
      if (this.warned.has(userId)) return;
      this.warned.add(userId);
      this.log(message);
    };
    if (keyIdOf(stored.sealed) === "legacy") {
      warn(
        `slack revocations: user=${userId} uses the legacy v1 envelope and cannot be read; it was left alone`,
      );
      return null;
    }
    let opened;
    try {
      opened = openForUser(this.ring, binding, stored.sealed);
    } catch {
      warn(
        `slack revocations: user=${userId} record cannot be decrypted (wrong key, or it was moved or altered); it was left alone`,
      );
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(opened.token);
    } catch {
      warn(`slack revocations: user=${userId} record is not valid JSON`);
      return null;
    }
    if (!isRecord(parsed) || parsed.userId !== userId) {
      warn(`slack revocations: user=${userId} record has a shape this build does not accept`);
      return null;
    }
    return parsed;
  }

  private persist(): Promise<void> {
    const payload: RevocationsFile = { version: 1, users: this.records };
    return writeJsonAtomic(this.filePath, payload);
  }
}

// ---------------------------------------------------------------------------
// Disconnecting an account
// ---------------------------------------------------------------------------

/**
 * What actually happened when a user disconnected. The UI must tell the truth
 * per case: only `revoked` may be described as "revoked and deleted".
 */
export type SlackDisconnectState =
  /** Nothing was stored for this user. */
  | "none"
  /** The record is gone and Slack confirmed the grant is revoked. */
  | "revoked"
  /** Deleted locally; Slack did not confirm, so it is queued for retries. */
  | "pending"
  /** Deleted locally, but the token could not be read, so it cannot be revoked. */
  | "unreadable"
  /** Deleted locally and the retry record could not be written: nothing more we can do. */
  | "failed";

export interface SlackDisconnectResult {
  state: SlackDisconnectState;
  /** The stored record was deleted (or was already gone). */
  removed: boolean;
  /** Slack confirmed the revocation. */
  revoked: boolean;
  /** For `none`, whether a record existed before the disconnect. */
  existed: boolean;
}

export interface DisconnectSlackAccountArgs {
  userId: string;
  /** A record existed before the disconnect started. */
  existed: boolean;
  /** A usable (possibly just refreshed) bundle, or null when unreadable. */
  bundle: SlackTokenBundle | null;
  /** Delete the stored record; called exactly once, before any network call. */
  remove: () => Promise<boolean>;
  pending: PendingRevocationStore;
  revoke: (args: { token: string }) => Promise<RevokeOutcome>;
  refresh?: ((refreshToken: string) => Promise<OAuthExchangeOutcome>) | undefined;
  now?: () => number;
  log: (message: string) => void;
}

/**
 * Delete the stored token immediately, then try to revoke it with Slack. A
 * failure is recorded (sealed, purpose-bound) for the retry loop, and reported
 * as `pending` — never as a success.
 */
export async function disconnectSlackAccount(
  args: DisconnectSlackAccountArgs,
): Promise<SlackDisconnectResult> {
  const now = args.now ?? Date.now;
  const removed = await args.remove().catch(() => false);
  const existed = args.existed;

  if (args.bundle === null) {
    if (!existed) return { state: "none", removed, revoked: false, existed };
    // The record was deleted but could not be decrypted: there is no token to
    // revoke, and saying "revoked" would be wrong.
    args.log(
      `slack oauth: disconnected user=${args.userId}; the stored token could not be read, so nothing could be revoked`,
    );
    return { state: "unreadable", removed, revoked: false, existed };
  }

  let token = args.bundle.accessToken;
  const expired =
    args.bundle.expiresAt !== null && args.bundle.expiresAt <= now();
  if (expired && args.bundle.refreshToken !== null && args.refresh !== undefined) {
    // An expired access token cannot be revoked; refresh first so the revoke
    // call has something live to spend.
    const refreshed = await args
      .refresh(args.bundle.refreshToken)
      .catch((): OAuthExchangeOutcome => ({ ok: false, error: "network" }));
    if (refreshed.ok) {
      token = refreshed.token.accessToken;
    } else if (GONE_REFRESH_ERRORS.has(refreshed.error)) {
      // Slack no longer knows the refresh token: the grant is already gone.
      await args.pending.remove(args.userId).catch(() => false);
      args.log(
        `slack oauth: disconnected user=${args.userId}; the grant was already revoked (${refreshed.error})`,
      );
      return { state: "revoked", removed, revoked: true, existed };
    }
  }

  const outcome = await args
    .revoke({ token })
    .catch((): RevokeOutcome => ({ ok: false, error: "network" }));
  if (outcome.ok) {
    // A leftover record (a failed earlier attempt) is settled too.
    await args.pending.remove(args.userId).catch(() => false);
    args.log(`slack oauth: disconnected user=${args.userId} (revoked)`);
    return { state: "revoked", removed, revoked: true, existed };
  }

  try {
    await args.pending.add(args.bundle);
    args.log(
      `slack oauth: disconnected user=${args.userId}; Slack did not confirm the revocation (${outcome.error}), so it is queued for retry`,
    );
    return { state: "pending", removed, revoked: false, existed };
  } catch {
    args.log(
      `slack oauth: disconnected user=${args.userId}; the revocation failed (${outcome.error}) and could not be queued`,
    );
    return { state: "failed", removed, revoked: false, existed };
  }
}


export interface PendingRevokerDeps {
  store: PendingRevocationStore;
  revoke: (args: { token: string }) => Promise<RevokeOutcome>;
  /** `refreshUserToken`; omitted when OAuth is not configured. */
  refresh?: ((refreshToken: string) => Promise<OAuthExchangeOutcome>) | undefined;
  log: (message: string) => void;
  now?: () => number;
  /** Backoff base (tests use a few milliseconds). */
  firstRetryMs?: number;
  maxRetryMs?: number;
  ttlMs?: number;
  sweepMs?: number;
}

export interface RevokeSweepReport {
  attempted: number;
  /** Slack confirmed, or said the grant is already gone. */
  done: number;
  /** Still failed; a retry is scheduled. */
  pending: number;
  /** Given up after the TTL. */
  abandoned: number;
}

/** Errors from a refresh that mean the grant is already gone. */
const GONE_REFRESH_ERRORS: ReadonlySet<string> = new Set([
  ...ALREADY_REVOKED_ERRORS,
  "invalid_refresh_token",
]);

export class PendingRevoker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private readonly now: () => number;
  private readonly firstRetryMs: number;
  private readonly maxRetryMs: number;
  private readonly ttlMs: number;
  private readonly sweepMs: number;

  constructor(private readonly deps: PendingRevokerDeps) {
    this.now = deps.now ?? Date.now;
    this.firstRetryMs = Math.max(1, deps.firstRetryMs ?? FIRST_RETRY_MS);
    this.maxRetryMs = Math.max(this.firstRetryMs, deps.maxRetryMs ?? MAX_RETRY_MS);
    this.ttlMs = Math.max(1, deps.ttlMs ?? PENDING_REVOCATION_TTL_MS);
    this.sweepMs = Math.max(1, deps.sweepMs ?? REVOCATION_SWEEP_MS);
  }

  private delay(attempts: number): number {
    const step = Math.max(1, Math.trunc(attempts));
    return Math.min(this.firstRetryMs * 2 ** Math.min(step - 1, 20), this.maxRetryMs);
  }

  /**
   * One pass over the records that are due. Never throws: a store or network
   * failure is a log line and a later retry.
   */
  async runOnce(): Promise<RevokeSweepReport> {
    const report: RevokeSweepReport = { attempted: 0, done: 0, pending: 0, abandoned: 0 };
    if (this.running) return report;
    this.running = true;
    try {
      const now = this.now();
      let records: PendingRevocation[];
      try {
        records = await this.deps.store.due(now);
      } catch {
        this.deps.log("slack revocations: could not read the pending revocations; will retry");
        return report;
      }

      for (const record of records) {
        report.attempted += 1;
        const age = now - Date.parse(record.disconnectedAt);
        if (Number.isFinite(age) && age > this.ttlMs) {
          report.abandoned += 1;
          await this.deps.store.remove(record.userId).catch(() => false);
          this.deps.log(
            `slack revocations: gave up revoking the Slack token for user=${record.userId} after ${record.attempts} attempt(s); remove the app's access in Slack to be sure`,
          );
          continue;
        }

        const outcome = await this.attempt(record);
        if (outcome.kind === "done") {
          report.done += 1;
          await this.deps.store.remove(record.userId).catch(() => false);
          this.deps.log(
            `slack revocations: Slack confirmed the token for user=${record.userId} is revoked (attempt ${record.attempts + 1})`,
          );
          continue;
        }
        if (outcome.kind === "abandon") {
          report.abandoned += 1;
          await this.deps.store.remove(record.userId).catch(() => false);
          this.deps.log(
            `slack revocations: could not revoke the token for user=${record.userId} (${outcome.error}); it was removed from the retry queue, remove the app's access in Slack`,
          );
          continue;
        }

        const attempts = record.attempts + 1;
        report.pending += 1;
        await this.deps.store
          .recordAttempt({
            userId: record.userId,
            attempts,
            nextAttemptAt: this.now() + this.delay(attempts),
          })
          .catch(() => undefined);
        this.deps.log(
          `slack revocations: revoking the token for user=${record.userId} failed (${outcome.error}); retry ${attempts} scheduled`,
        );
      }
      return report;
    } finally {
      this.running = false;
    }
  }

  /**
   * One record: refresh an expired access token first (so there is a live token
   * to revoke), then revoke. Slack saying "already gone" counts as done.
   */
  private async attempt(
    record: PendingRevocation,
  ): Promise<{ kind: "done" } | { kind: "retry"; error: string } | { kind: "abandon"; error: string }> {
    let token = record.accessToken;
    const expired = record.expiresAt !== null && record.expiresAt <= this.now();

    if (expired && record.refreshToken !== null && this.deps.refresh !== undefined) {
      let refreshed: OAuthExchangeOutcome;
      try {
        refreshed = await this.deps.refresh(record.refreshToken);
      } catch {
        return { kind: "retry", error: "network" };
      }
      if (!refreshed.ok) {
        // A refresh token Slack no longer knows means the grant is gone.
        if (GONE_REFRESH_ERRORS.has(refreshed.error)) return { kind: "done" };
        return { kind: "retry", error: refreshed.error };
      }
      token = refreshed.token.accessToken;
    }

    let outcome: RevokeOutcome;
    try {
      outcome = await this.deps.revoke({ token });
    } catch {
      return { kind: "retry", error: "network" };
    }
    if (outcome.ok) return { kind: "done" };
    // A malformed or impossible answer is not worth retrying forever.
    if (outcome.error === "malformed" || outcome.error === "invalid_token") {
      return { kind: "abandon", error: outcome.error };
    }
    return { kind: "retry", error: outcome.error };
  }

  /** Sweep now and then on a timer. The timer is unref'd. */
  start(): void {
    if (this.timer !== null) return;
    void this.runOnce().catch(() => undefined);
    this.timer = setInterval(() => {
      void this.runOnce().catch(() => undefined);
    }, this.sweepMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}
