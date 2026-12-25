/**
 * Per-user Slack user tokens for Slack's hosted MCP server: `data/slack-tokens.json`.
 *
 * Each record is sealed with the same v2 AES-256-GCM envelope as Claude
 * credentials, under its **own** purpose-bound id:
 *
 *     sealForUser(ring, "slack-user-token:<slackUserId>", JSON.stringify(bundle))
 *
 * so a sealed Slack token cannot be opened as (or swapped with) a Claude
 * credential, a memory note, channel instructions or a connector field, and
 * cannot be moved to another user, even with the same master key.
 *
 * The access token, the refresh token, the granted scopes and the team/org/app
 * identity are all inside the seal. The file itself holds ciphertext, the owner
 * id (a file name, not a secret) and a timestamp, mode 0600 inside `data/`.
 *
 * Refresh is single-flight per user: a run that starts while a refresh is in
 * flight waits for it instead of spending the (rotating) refresh token twice.
 * Slack rotates refresh tokens, so a refresh that is not persisted loses the
 * account. Every record also carries a change *generation* that a reconnect or
 * a disconnect bumps, so a refresh that lands after one of those can neither
 * overwrite the newer connection nor resurrect a deleted one.
 */

import { randomBytes } from "node:crypto";

import { keyIdOf, openForUser, sealForUser } from "./crypto.js";
import type { KeyRing } from "./keys.js";
import {
  type OAuthTokenResult,
  SLACK_CORE_SCOPES,
  SLACK_USER_SCOPES,
} from "./slackOAuth.js";
import {
  Mutex,
  isSafeSlackId,
  loadStoreData,
  readJsonFile,
  writeJsonAtomic,
  type RotationReport,
} from "./store.js";

/** Refresh this long before the access token expires. */
export const REFRESH_SKEW_MS = 60_000;

export interface SlackTokenBundle {
  accessToken: string;
  refreshToken: string | null;
  /** Milliseconds since the epoch, or null when Slack did not say. */
  expiresAt: number | null;
  scopes: string[];
  /** The Slack user this token belongs to. */
  userId: string;
  teamId: string | null;
  enterpriseId: string | null;
  appId: string;
  connectedAt: string;
  updatedAt: string;
}

export type SlackTokenStatus =
  | {
      state: "connected";
      scopes: string[];
      /** Required scopes this grant is missing (a partial grant). */
      missingScopes: string[];
      teamId: string | null;
      enterpriseId: string | null;
      connectedAt: string;
      updatedAt: string;
      expiresAt: number | null;
      expiring: boolean;
      canRefresh: boolean;
    }
  | { state: "disconnected" }
  | { state: "unreadable" };

export type EnsureFreshResult =
  | { ok: true; bundle: SlackTokenBundle }
  | { ok: false; reason: "disconnected" | "unreadable" | "expired" | "refresh-failed" };

export interface SlackUserTokenStoreOptions {
  log?: (message: string) => void;
  now?: () => number;
  /**
   * Refresh callback (`refreshUserToken` in production). Without it an expired
   * token is simply reported as expired.
   */
  refresh?: (refreshToken: string) => Promise<
    { ok: true; token: OAuthTokenResult } | { ok: false; error: string }
  >;
  /** Scope set a full connection asks for (for the "missing" list). */
  requestedScopes?: readonly string[];
  skewMs?: number;
}

interface StoredSlackToken {
  sealed: string;
  updatedAt: string;
}

interface SlackTokensFile {
  version: 1;
  users: Record<string, StoredSlackToken>;
}

/** Purpose-bound pseudo id: never a Slack user id, so it cannot collide. */
export function slackTokenBinding(userId: string): string {
  return `slack-user-token:${userId}`;
}

/** Scopes in `requested` that `granted` does not contain. */
export function missingScopes(
  granted: readonly string[],
  requested: readonly string[] = SLACK_USER_SCOPES,
): string[] {
  const have = new Set(granted);
  return requested.filter((scope) => !have.has(scope));
}

/** The record shape a store keeps in memory. */
function sanitizeRecord(raw: unknown): StoredSlackToken | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.sealed !== "string" || record.sealed.length === 0) return null;
  if (typeof record.updatedAt !== "string" || !Number.isFinite(Date.parse(record.updatedAt))) {
    return null;
  }
  return { sealed: record.sealed, updatedAt: record.updatedAt };
}

function isBundle(value: unknown): value is SlackTokenBundle {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.accessToken !== "string" || record.accessToken.length === 0) return false;
  if (record.refreshToken !== null && typeof record.refreshToken !== "string") return false;
  if (record.expiresAt !== null && typeof record.expiresAt !== "number") return false;
  if (!Array.isArray(record.scopes)) return false;
  if (typeof record.userId !== "string" || !isSafeSlackId(record.userId)) return false;
  if (record.teamId !== null && typeof record.teamId !== "string") return false;
  if (record.enterpriseId !== null && typeof record.enterpriseId !== "string") return false;
  if (typeof record.appId !== "string") return false;
  if (typeof record.connectedAt !== "string" || typeof record.updatedAt !== "string") return false;
  return true;
}

export class SlackUserTokenStore {
  private readonly mutex = new Mutex();
  private readonly refreshing = new Map<string, Promise<EnsureFreshResult>>();
  /**
   * Per-user change counter. Every `set` (a new connection) and every successful
   * `delete` (a disconnect) bumps it. A refresh that was already in flight when
   * that happened must not write its result: it would either overwrite the newer
   * connection with an older token bundle or resurrect a stored record the user
   * just disconnected.
   */
  private readonly generations = new Map<string, number>();
  private users: Record<string, StoredSlackToken> = {};
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly refresh:
    | ((refreshToken: string) => Promise<
        { ok: true; token: OAuthTokenResult } | { ok: false; error: string }
      >)
    | undefined;
  private readonly requestedScopes: readonly string[];
  private readonly skewMs: number;

  constructor(
    private readonly filePath: string,
    private readonly ring: KeyRing,
    options: SlackUserTokenStoreOptions = {},
  ) {
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? Date.now;
    this.refresh = options.refresh;
    this.requestedScopes = options.requestedScopes ?? SLACK_USER_SCOPES;
    this.skewMs = Math.max(0, options.skewMs ?? REFRESH_SKEW_MS);
  }

  /** The current change counter for a user (tests use it to reason about races). */
  generationOf(userId: string): number {
    return this.generations.get(userId) ?? 0;
  }

  private bumpGeneration(userId: string): void {
    this.generations.set(userId, this.generationOf(userId) + 1);
  }

  async init(): Promise<void> {
    const data = loadStoreData<SlackTokensFile>(
      this.filePath,
      await readJsonFile<SlackTokensFile>(this.filePath),
      { required: ["users"] },
    );
    const users: Record<string, StoredSlackToken> = {};
    for (const [userId, raw] of Object.entries(data.users ?? {})) {
      if (!isSafeSlackId(userId)) {
        this.log("slack tokens: dropping a record with an invalid user id");
        continue;
      }
      const clean = sanitizeRecord(raw);
      if (clean === null) {
        this.log(`slack tokens: dropping a malformed record for user=${userId}`);
        continue;
      }
      users[userId] = clean;
    }
    this.users = users;
  }

  has(userId: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.users, userId);
  }

  /**
   * The decrypted token bundle, or null when the user has not connected (or the
   * record cannot be decrypted: that is reported as "unreadable" by `status`).
   */
  async get(userId: string): Promise<SlackTokenBundle | null> {
    if (!isSafeSlackId(userId)) return null;
    return this.mutex.run(async () => {
      const record = this.users[userId];
      if (record === undefined) return null;
      const opened = this.openBundle(userId, record, []);
      if (opened === null) return null;
      if (opened.resealed !== undefined) {
        await this.persistSealed(userId, opened.resealed);
      }
      return opened.bundle;
    });
  }

  async status(userId: string): Promise<SlackTokenStatus> {
    if (!isSafeSlackId(userId)) return { state: "disconnected" };
    const record = this.users[userId];
    if (record === undefined) return { state: "disconnected" };

    return this.mutex.run(async () => {
      const current = this.users[userId];
      if (current === undefined) return { state: "disconnected" as const };
      const opened = this.openBundle(userId, current, []);
      if (opened === null) return { state: "unreadable" as const };
      if (opened.resealed !== undefined) await this.persistSealed(userId, opened.resealed);
      const bundle = opened.bundle;
      return {
        state: "connected" as const,
        scopes: [...bundle.scopes],
        missingScopes: missingScopes(bundle.scopes, this.requestedScopes),
        teamId: bundle.teamId,
        enterpriseId: bundle.enterpriseId,
        connectedAt: bundle.connectedAt,
        updatedAt: bundle.updatedAt,
        expiresAt: bundle.expiresAt,
        expiring: this.isExpiring(bundle),
        canRefresh: bundle.refreshToken !== null,
      };
    });
  }

  /** Store a freshly minted token for this user. */
  async set(userId: string, token: OAuthTokenResult): Promise<void> {
    if (!isSafeSlackId(userId)) throw new Error("Invalid Slack user id");
    if (token.userId !== userId) throw new Error("Token does not belong to this user");

    const nowIso = new Date(this.now()).toISOString();
    const bundle: SlackTokenBundle = {
      accessToken: token.accessToken,
      refreshToken: token.refreshToken,
      expiresAt:
        token.expiresIn === null ? null : this.now() + Math.max(0, token.expiresIn) * 1000,
      scopes: [...token.scopes],
      userId,
      teamId: token.teamId,
      enterpriseId: token.enterpriseId,
      appId: token.appId,
      connectedAt: nowIso,
      updatedAt: nowIso,
    };
    await this.mutex.run(async () => {
      // A new connection replaces any older token bundle, and invalidates a
      // refresh (and a retry loop) that started before it.
      this.bumpGeneration(userId);
      this.users = { ...this.users, [userId]: this.sealRecord(userId, bundle) };
      await this.persist();
    });
  }

  async delete(userId: string): Promise<boolean> {
    if (!isSafeSlackId(userId)) return false;
    return this.mutex.run(async () => {
      if (this.users[userId] === undefined) return false;
      // A refresh for the token that is being deleted must not write its result
      // back, or it would resurrect a connection the user just disconnected.
      this.bumpGeneration(userId);
      const next = { ...this.users };
      delete next[userId];
      this.users = next;
      await this.persist();
      return true;
    });
  }

  /**
   * The user (if any) whose stored connection uses this exact access token.
   *
   * Used by the OAuth callback before it revokes a token whose identity does not
   * match the state: revoking a token another user already has connected would
   * silently break their working connection. Only the mismatch path calls this,
   * so the cost of decrypting every record is paid on a rare event.
   */
  async findByAccessToken(accessToken: string): Promise<string | null> {
    if (typeof accessToken !== "string" || accessToken.length === 0) return null;
    return this.mutex.run(async () => {
      for (const [userId, record] of Object.entries(this.users)) {
        const opened = this.openBundle(userId, record, []);
        if (opened === null) continue;
        if (opened.bundle.accessToken === accessToken) return userId;
      }
      return null;
    });
  }

  /**
   * A usable bundle for one run: refreshes when the access token is about to
   * expire, coalescing concurrent callers per user. Never returns an expired
   * token it could not refresh.
   */
  async ensureFresh(userId: string): Promise<EnsureFreshResult> {
    if (!isSafeSlackId(userId)) return { ok: false, reason: "disconnected" };
    const running = this.refreshing.get(userId);
    if (running) return running;

    const record = this.users[userId];
    if (record === undefined) return { ok: false, reason: "disconnected" };

    const opened = this.mutex.run(async () => {
      const current = this.users[userId];
      if (current === undefined) return null;
      const value = this.openBundle(userId, current, []);
      if (value === null) return null;
      if (value.resealed !== undefined) await this.persistSealed(userId, value.resealed);
      return value.bundle;
    });

    const bundle = await opened;
    if (bundle === null) return { ok: false, reason: "unreadable" };
    if (!this.isExpiring(bundle)) return { ok: true, bundle };

    if (bundle.refreshToken === null || this.refresh === undefined) {
      return { ok: false, reason: "expired" };
    }

    // Another caller may have started a refresh while this one was reading the
    // record: join it instead of spending the rotating refresh token twice.
    const concurrent = this.refreshing.get(userId);
    if (concurrent) return concurrent;

    const pending = this.refreshNow(userId, bundle, this.generationOf(userId));
    const tracked: Promise<EnsureFreshResult> = pending.finally(() => {
      // Drop only this entry: a later refresh may already have replaced it.
      if (this.refreshing.get(userId) === tracked) this.refreshing.delete(userId);
    });
    this.refreshing.set(userId, tracked);
    return tracked;
  }

  /**
   * The stored bundle after a refresh was superseded by a newer connection or
   * disconnect. Returns the newer claim when it is usable, and never the token
   * the abandoned refresh was working with.
   */
  private async currentClaim(userId: string): Promise<EnsureFreshResult> {
    const current = await this.mutex.run(async () => {
      const record = this.users[userId];
      if (record === undefined) return null;
      const opened = this.openBundle(userId, record, []);
      if (opened === null) return null;
      if (opened.resealed !== undefined) await this.persistSealed(userId, opened.resealed);
      return opened.bundle;
    });
    if (current === null) return { ok: false, reason: "disconnected" };
    if (this.isExpiring(current)) return { ok: false, reason: "refresh-failed" };
    return { ok: true, bundle: current };
  }

  private refreshNow(
    userId: string,
    bundle: SlackTokenBundle,
    generation: number,
  ): Promise<EnsureFreshResult> {
    const refreshToken = bundle.refreshToken;
    if (refreshToken === null || this.refresh === undefined) {
      return Promise.resolve({ ok: false, reason: "expired" });
    }
    const superseded = (): boolean => this.generationOf(userId) !== generation;

    return this.refresh(refreshToken)
      .then(async (outcome): Promise<EnsureFreshResult> => {
        if (!outcome.ok) {
          if (
            outcome.error === "invalid_refresh_token" ||
            outcome.error === "token_revoked" ||
            outcome.error === "invalid_auth" ||
            outcome.error === "account_inactive"
          ) {
            // Slack says this grant is gone: forget it, ask the user to connect
            // — unless the user reconnected or disconnected in the meantime, in
            // which case this answer is about a token nothing uses any more.
            if (superseded()) return this.currentClaim(userId);
            await this.delete(userId).catch(() => false);
            this.log(`slack tokens: refresh rejected for user=${userId} (${outcome.error})`);
            return { ok: false, reason: "disconnected" };
          }
          this.log(`slack tokens: refresh failed for user=${userId} (${outcome.error})`);
          return { ok: false, reason: "refresh-failed" };
        }

        // A refresh must not silently move the account to another user.
        if (outcome.token.userId !== userId) {
          if (superseded()) return this.currentClaim(userId);
          await this.delete(userId).catch(() => false);
          this.log(`slack tokens: refresh returned a token for a different user; dropped`);
          return { ok: false, reason: "disconnected" };
        }

        const nowIso = new Date(this.now()).toISOString();
        const next: SlackTokenBundle = {
          ...bundle,
          accessToken: outcome.token.accessToken,
          // Slack rotates refresh tokens: keep the new one, or the account dies.
          refreshToken: outcome.token.refreshToken ?? bundle.refreshToken,
          expiresAt:
            outcome.token.expiresIn === null
              ? bundle.expiresAt
              : this.now() + Math.max(0, outcome.token.expiresIn) * 1000,
          scopes:
            outcome.token.scopes.length > 0 ? [...outcome.token.scopes] : bundle.scopes,
          updatedAt: nowIso,
        };
        const written = await this.mutex.run(async (): Promise<boolean> => {
          // The user may have disconnected, or reconnected with a newer grant,
          // while the refresh was in flight. Writing now would either resurrect
          // the old record or overwrite the newer connection.
          if (superseded()) return false;
          if (this.users[userId] === undefined) return false;
          this.users = { ...this.users, [userId]: this.sealRecord(userId, next) };
          await this.persist();
          return true;
        });
        if (!written) {
          this.log(
            `slack tokens: refresh for user=${userId} was superseded by a newer connection; it was not stored`,
          );
          return this.currentClaim(userId);
        }
        this.log(`slack tokens: refreshed user=${userId} expires=${next.expiresAt ?? "unknown"}`);
        return { ok: true, bundle: next };
      })
      .catch((err: unknown) => {
        this.log(
          `slack tokens: refresh threw for user=${userId}: ${
            err instanceof Error ? err.message : "unknown error"
          }`,
        );
        return { ok: false, reason: "refresh-failed" as const };
      });
  }

  /** Re-encrypt every readable record with the active key (`bun run rotate-keys`). */
  async rotateAll(): Promise<RotationReport> {
    return this.mutex.run(async () => {
      const countKids = (users: Record<string, StoredSlackToken>): Record<string, number> => {
        const counts: Record<string, number> = {};
        for (const record of Object.values(users)) {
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
        kidsBefore: countKids(this.users),
        kidsAfter: {},
      };
      const next: Record<string, StoredSlackToken> = { ...this.users };

      for (const [userId, record] of Object.entries(this.users)) {
        report.total += 1;
        const opened = this.openBundle(userId, record, []);
        if (opened === null) {
          report.failed += 1;
          continue;
        }
        if (opened.resealed === undefined) {
          report.alreadyActive += 1;
          continue;
        }
        next[userId] = { sealed: opened.resealed, updatedAt: record.updatedAt };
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

  private isExpiring(bundle: SlackTokenBundle): boolean {
    if (bundle.expiresAt === null) return false;
    return bundle.expiresAt - this.skewMs <= this.now();
  }

  private sealRecord(userId: string, bundle: SlackTokenBundle): StoredSlackToken {
    return {
      sealed: sealForUser(this.ring, slackTokenBinding(userId), JSON.stringify(bundle)),
      updatedAt: bundle.updatedAt,
    };
  }

  private openBundle(
    userId: string,
    record: StoredSlackToken,
    rotations: Array<{ userId: string; sealed: string }>,
  ): { bundle: SlackTokenBundle; resealed?: string } | null {
    const binding = slackTokenBinding(userId);
    if (keyIdOf(record.sealed) === "legacy") {
      this.log(
        `slack tokens: user=${userId} uses the legacy v1 envelope, which has no scope binding; ignoring it`,
      );
      return null;
    }
    let opened;
    try {
      opened = openForUser(this.ring, binding, record.sealed);
    } catch (err) {
      this.log(
        `slack tokens: user=${userId} cannot be decrypted (wrong key, or the record was moved or altered): ${
          err instanceof Error ? err.message : "unknown error"
        }`,
      );
      return null;
    }
    let bundle: unknown;
    try {
      bundle = JSON.parse(opened.token);
    } catch {
      this.log(`slack tokens: user=${userId} record is not valid JSON`);
      return null;
    }
    if (!isBundle(bundle) || bundle.userId !== userId) {
      this.log(`slack tokens: user=${userId} record has a shape this build does not accept`);
      return null;
    }
    const resealed = opened.needsRotation
      ? sealForUser(this.ring, binding, opened.token)
      : undefined;
    if (resealed !== undefined) rotations.push({ userId, sealed: resealed });
    return { bundle, ...(resealed !== undefined ? { resealed } : {}) };
  }

  private async persistSealed(userId: string, sealed: string): Promise<void> {
    this.users = {
      ...this.users,
      [userId]: { sealed, updatedAt: this.users[userId]?.updatedAt ?? new Date(this.now()).toISOString() },
    };
    try {
      await this.persist();
    } catch (err) {
      this.log(
        `slack tokens: could not persist the re-encrypted record for user=${userId}: ${
          err instanceof Error ? err.message : "unknown error"
        }`,
      );
    }
  }

  private persist(): Promise<void> {
    const payload: SlackTokensFile = { version: 1, users: this.users };
    return writeJsonAtomic(this.filePath, payload);
  }
}

/**
 * A stable, non-reversible id for the OAuth `state` binding. Used only in tests
 * and logs; the state store keys by a SHA-256 digest of the value.
 */
export function randomStateValue(): string {
  return randomBytes(32).toString("base64url");
}
