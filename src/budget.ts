/**
 * Monthly spend accounting and budgets: `data/budget.json`.
 *
 * Each scope (a Slack user or a Slack channel) has one record for the current
 * UTC month:
 *
 *   limitUsd      monthly budget in USD, or null for no limit
 *   billedUsd     cost from API-key runs (actual billed usage)
 *   notionalUsd   estimated cost from Claude subscription logins: these are
 *                 notional estimates, not billed per token
 *   warned75/90   whether the 75% / 90% warning was already emitted this month
 *   unknownRuns   runs whose cost was missing/invalid and safely recorded as 0
 *
 * Month boundaries are UTC (`YYYY-MM`). When a new month starts, spend and
 * warning flags reset while the configured monthly limit is kept.
 *
 * Reserve-free accounting
 * -----------------------
 * The intended flow is:
 *
 *   1. `check(scope)` before a run. It returns `allowed`, `remainingUsd`, and
 *      any newly-crossed warning levels (75 / 90). Pass `remainingUsd` as the
 *      SDK's `maxBudgetUsd` when it is a positive number.
 *   2. `record(scope, { costUsd, billed })` after the run. It adds the cost and
 *      returns any warnings newly crossed by that run.
 *
 * There is no reservation/lock held while a run is in flight. Two concurrent
 * runs can both pass `check()` while seeing the same remaining budget, and
 * both can spend, so combined spend can overshoot the monthly limit (by up to
 * the in-flight runs' `maxBudgetUsd` each). The 100% threshold blocks new runs
 * once recorded spend reaches the limit, but it cannot stop runs already in
 * flight. This is intentional: a crash must not leave a permanent reservation.
 *
 * Unknown cost handling
 * ---------------------
 * A missing, NaN, infinite or negative `costUsd` is never added to a total and
 * never poisons the totals with NaN. It is counted in `unknownRuns`, surfaced
 * by `record().unknownCost`, and mentioned in formatted output. Callers should
 * treat unknown-cost runs as unaccounted-for when interpreting remaining
 * budget.
 */

import { Mutex, isSafeSlackId, loadStoreData, readJsonFile, writeJsonAtomic } from "./store.js";

export const BUDGET_WARN_PERCENT = 75;
export const BUDGET_WARN_HIGH_PERCENT = 90;
export const BUDGET_BLOCK_PERCENT = 100;

export type BudgetScopeKind = "user" | "channel";

export interface BudgetScope {
  kind: BudgetScopeKind;
  id: string;
}

export function userBudgetScope(userId: string): BudgetScope {
  return { kind: "user", id: userId };
}

export function channelBudgetScope(channelId: string): BudgetScope {
  return { kind: "channel", id: channelId };
}

export type BudgetState = "ok" | "warn75" | "warn90" | "blocked";
export type BudgetWarningLevel = 75 | 90;

export interface BudgetSnapshot {
  scope: BudgetScope;
  /** UTC month key, `YYYY-MM`. */
  month: string;
  limitUsd: number | null;
  /** billedUsd + notionalUsd. */
  spentUsd: number;
  billedUsd: number;
  notionalUsd: number;
  /** Non-negative remaining budget, or null when there is no limit. */
  remainingUsd: number | null;
  /** Percentage of limit used, or null when there is no limit. */
  percentUsed: number | null;
  state: BudgetState;
  unknownRuns: number;
  /** Runs whose cost was this bot's estimate rather than the provider's. */
  estimatedRuns: number;
  updatedAt: string | null;
}

export interface BudgetCheck extends BudgetSnapshot {
  /** False when the budget is at or over 100% (or the limit is $0). */
  allowed: boolean;
  /** Warning levels newly crossed and claimed by this call. */
  warnings: BudgetWarningLevel[];
}

export interface BudgetRecordEntry {
  costUsd?: number | null;
  /** True when an API key paid for the run; false/omitted = subscription notional. */
  billed?: boolean;
  /** True when `costUsd` is an estimate priced from observed tokens. */
  estimated?: boolean;
}

export interface BudgetRecordResult extends BudgetCheck {
  /** True when the supplied cost was missing or invalid and counted as unknown. */
  unknownCost: boolean;
}

export interface BudgetEvaluation {
  state: BudgetState;
  allowed: boolean;
  percentUsed: number | null;
  remainingUsd: number | null;
}

export type BudgetErrorCode = "invalid-scope" | "invalid-limit";

export class BudgetError extends Error {
  constructor(
    readonly code: BudgetErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BudgetError";
  }
}

interface StoredScopeRecord {
  month: string;
  limitUsd: number | null;
  billedUsd: number;
  notionalUsd: number;
  warned75: boolean;
  warned90: boolean;
  unknownRuns: number;
  estimatedRuns: number;
  updatedAt: string;
}

interface BudgetFile {
  version: 1;
  users: Record<string, StoredScopeRecord>;
  channels: Record<string, StoredScopeRecord>;
}

export interface BudgetStoreOptions {
  /** Injectable clock. */
  now?: () => Date;
  /** Log sink; messages never contain prompt or answer content. */
  log?: (message: string) => void;
}

export interface BudgetQueryOptions {
  /**
   * Override the stored limit for this call (e.g. a channel's configured
   * monthly budget). Does not persist the override.
   */
  limitUsd?: number | null;
}

const MONTH_KEY_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/** UTC month key (`YYYY-MM`) for a date. */
export function utcMonthKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 7);
}

/** UTC month window `[start, end)` containing `date`. */
export function utcMonthBounds(date: Date = new Date()): { start: Date; end: Date } {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
    end: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)),
  };
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function checkScope(scope: BudgetScope): void {
  if (
    typeof scope !== "object" ||
    scope === null ||
    (scope.kind !== "user" && scope.kind !== "channel") ||
    typeof scope.id !== "string" ||
    !isSafeSlackId(scope.id)
  ) {
    throw new BudgetError("invalid-scope", "Invalid budget scope.");
  }
}

function checkLimit(limit: number | null): number | null {
  if (limit === null) return null;
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit < 0) {
    throw new BudgetError(
      "invalid-limit",
      "A monthly budget must be a non-negative number of USD, or null for no limit.",
    );
  }
  return limit;
}

/**
 * Pure threshold evaluation. `spentUsd` is treated as 0 when it is not a
 * finite non-negative number. A $0 limit blocks all runs.
 */
export function evaluateBudget(input: {
  limitUsd: number | null;
  spentUsd: number;
}): BudgetEvaluation {
  const spent =
    typeof input.spentUsd === "number" &&
    Number.isFinite(input.spentUsd) &&
    input.spentUsd > 0
      ? input.spentUsd
      : 0;

  if (input.limitUsd === null) {
    return { state: "ok", allowed: true, percentUsed: null, remainingUsd: null };
  }

  const limit =
    typeof input.limitUsd === "number" &&
    Number.isFinite(input.limitUsd) &&
    input.limitUsd >= 0
      ? input.limitUsd
      : 0;

  if (limit === 0) {
    return {
      state: "blocked",
      allowed: false,
      percentUsed: spent > 0 ? Infinity : 100,
      remainingUsd: 0,
    };
  }

  const percentUsed = (spent / limit) * 100;
  const remainingUsd = Math.max(0, roundUsd(limit - spent));
  let state: BudgetState = "ok";
  if (spent >= limit || percentUsed >= BUDGET_BLOCK_PERCENT) state = "blocked";
  else if (percentUsed >= BUDGET_WARN_HIGH_PERCENT) state = "warn90";
  else if (percentUsed >= BUDGET_WARN_PERCENT) state = "warn75";

  return {
    state,
    allowed: state !== "blocked",
    percentUsed,
    remainingUsd,
  };
}

function formatUsd(value: number): string {
  const safe = Number.isFinite(value) && value >= 0 ? value : 0;
  return `$${safe.toFixed(2)}`;
}

/**
 * Format a snapshot for Slack/logs. Subscription-login spend is explicitly
 * labelled as a notional estimate (not billed), and unknown-cost runs are
 * called out instead of being treated as zero silently.
 */
export function formatBudgetStatus(snapshot: BudgetSnapshot): string {
  const parts: string[] = [];

  if (snapshot.limitUsd === null) {
    parts.push(
      `Monthly spend (UTC ${snapshot.month}): ${formatUsd(snapshot.spentUsd)} used (no limit set).`,
    );
  } else {
    const percentText =
      snapshot.percentUsed === null
        ? "n/a"
        : Number.isFinite(snapshot.percentUsed)
          ? `${Math.round(snapshot.percentUsed)}%`
          : "over limit";
    parts.push(
      `Monthly budget (UTC ${snapshot.month}): ${formatUsd(snapshot.spentUsd)} of ${formatUsd(snapshot.limitUsd)} used (${percentText}), ${formatUsd(snapshot.remainingUsd ?? 0)} remaining.`,
    );
    if (snapshot.state === "blocked") {
      parts.push("Monthly budget reached; new runs are blocked.");
    } else if (snapshot.state === "warn90") {
      parts.push("Warning: 90% of the monthly budget has been used.");
    } else if (snapshot.state === "warn75") {
      parts.push("Warning: 75% of the monthly budget has been used.");
    }
  }

  if (snapshot.notionalUsd > 0) {
    parts.push(
      `Includes ${formatUsd(snapshot.notionalUsd)} notional estimate from subscription logins (not billed).`,
    );
  }
  if (snapshot.billedUsd > 0 && snapshot.notionalUsd > 0) {
    parts.push(`${formatUsd(snapshot.billedUsd)} was billed via API-key runs.`);
  }
  if (snapshot.estimatedRuns > 0) {
    parts.push(
      `${snapshot.estimatedRuns} run${snapshot.estimatedRuns === 1 ? "" : "s"} recorded an estimated cost (stopped, timed out or failed before the provider reported one).`,
    );
  }
  if (snapshot.unknownRuns > 0) {
    parts.push(
      `${snapshot.unknownRuns} run${snapshot.unknownRuns === 1 ? "" : "s"} had unknown cost and ${snapshot.unknownRuns === 1 ? "was" : "were"} not counted.`,
    );
  }

  return parts.join(" ");
}

function emptyRecord(month: string, nowIso: string, limitUsd: number | null = null): StoredScopeRecord {
  return {
    month,
    limitUsd,
    billedUsd: 0,
    notionalUsd: 0,
    warned75: false,
    warned90: false,
    unknownRuns: 0,
    estimatedRuns: 0,
    updatedAt: nowIso,
  };
}

function sanitizeRecord(raw: unknown): StoredScopeRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.month !== "string" || !MONTH_KEY_PATTERN.test(record.month)) {
    return null;
  }
  let limitUsd: number | null;
  if (record.limitUsd === null) {
    limitUsd = null;
  } else if (
    typeof record.limitUsd === "number" &&
    Number.isFinite(record.limitUsd) &&
    record.limitUsd >= 0
  ) {
    limitUsd = record.limitUsd;
  } else {
    return null;
  }
  if (
    typeof record.billedUsd !== "number" ||
    !Number.isFinite(record.billedUsd) ||
    record.billedUsd < 0 ||
    typeof record.notionalUsd !== "number" ||
    !Number.isFinite(record.notionalUsd) ||
    record.notionalUsd < 0
  ) {
    return null;
  }
  if (typeof record.warned75 !== "boolean" || typeof record.warned90 !== "boolean") {
    return null;
  }
  if (
    typeof record.unknownRuns !== "number" ||
    !Number.isInteger(record.unknownRuns) ||
    record.unknownRuns < 0
  ) {
    return null;
  }
  if (
    typeof record.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(record.updatedAt))
  ) {
    return null;
  }
  // Files written before this counter existed simply report zero estimates.
  const estimatedRuns =
    typeof record.estimatedRuns === "number" &&
    Number.isInteger(record.estimatedRuns) &&
    record.estimatedRuns >= 0
      ? record.estimatedRuns
      : 0;
  return {
    month: record.month,
    limitUsd,
    billedUsd: record.billedUsd,
    notionalUsd: record.notionalUsd,
    warned75: record.warned75,
    warned90: record.warned90,
    unknownRuns: record.unknownRuns,
    estimatedRuns,
    updatedAt: record.updatedAt,
  };
}

export class BudgetStore {
  private readonly mutex = new Mutex();
  private users: Record<string, StoredScopeRecord> = {};
  private channels: Record<string, StoredScopeRecord> = {};
  private readonly now: () => Date;
  private readonly log: (message: string) => void;

  constructor(
    private readonly filePath: string,
    options: BudgetStoreOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => undefined);
  }

  async init(): Promise<void> {
    const data = loadStoreData<BudgetFile>(
      this.filePath,
      await readJsonFile<BudgetFile>(this.filePath),
      { required: [], objects: ["users", "channels"] },
    );
    const users: Record<string, StoredScopeRecord> = {};
    const channels: Record<string, StoredScopeRecord> = {};

    this.loadBucket("user", data.users, users);
    this.loadBucket("channel", data.channels, channels);
    this.users = users;
    this.channels = channels;
  }

  /** Set or clear a scope's recurring monthly limit. */
  async setLimit(scope: BudgetScope, limitUsd: number | null): Promise<BudgetSnapshot> {
    checkScope(scope);
    const limit = checkLimit(limitUsd);
    return this.mutex.run(async () => {
      const now = this.now();
      const nowIso = now.toISOString();
      const current = this.ensureCurrent(scope, now);
      const changed = current.record.limitUsd !== limit;
      const record: StoredScopeRecord = {
        ...current.record,
        limitUsd: limit,
        ...(changed ? { warned75: false, warned90: false } : {}),
        updatedAt: nowIso,
      };
      this.putRecord(scope, record);
      await this.persist();
      return this.makeSnapshot(scope, record, limit);
    });
  }

  /** Current-month snapshot without claiming any warnings. */
  async snapshot(
    scope: BudgetScope,
    options: BudgetQueryOptions = {},
  ): Promise<BudgetSnapshot> {
    checkScope(scope);
    return this.mutex.run(async () => {
      const now = this.now();
      const current = this.ensureCurrent(scope, now);
      const limit = this.effectiveLimit(current.record, options);
      if (current.changed) await this.persist();
      return this.makeSnapshot(scope, current.record, limit);
    });
  }

  /** Remaining budget in USD (or null when no limit is configured). */
  async remaining(
    scope: BudgetScope,
    options: BudgetQueryOptions = {},
  ): Promise<number | null> {
    return (await this.snapshot(scope, options)).remainingUsd;
  }

  /**
   * Pre-run check. Returns whether a run may start, the remaining budget to
   * use as `maxBudgetUsd`, and any 75%/90% warnings newly claimed here.
   * Marks claimed warnings so each threshold is emitted at most once a month.
   */
  async check(
    scope: BudgetScope,
    options: BudgetQueryOptions = {},
  ): Promise<BudgetCheck> {
    checkScope(scope);
    return this.mutex.run(async () => {
      const now = this.now();
      const nowIso = now.toISOString();
      const current = this.ensureCurrent(scope, now);
      const limit = this.effectiveLimit(current.record, options);
      const record: StoredScopeRecord = { ...current.record };
      const spent = roundUsd(record.billedUsd + record.notionalUsd);
      const warnings = claimWarnings(record, limit, spent);
      const evaluation = evaluateBudget({ limitUsd: limit, spentUsd: spent });
      const mutated = current.changed || warnings.length > 0;
      if (warnings.length > 0) record.updatedAt = nowIso;
      this.putRecord(scope, record);
      if (mutated) await this.persist();
      return {
        ...this.makeSnapshot(scope, record, limit, evaluation),
        allowed: evaluation.allowed,
        warnings,
      };
    });
  }

  /**
   * Post-run record. Unknown/invalid cost is counted in unknownRuns and added
   * as zero. Returns newly crossed warnings and whether the budget is now over.
   */
  async record(
    scope: BudgetScope,
    entry: BudgetRecordEntry,
    options: BudgetQueryOptions = {},
  ): Promise<BudgetRecordResult> {
    checkScope(scope);
    return this.mutex.run(async () => {
      const now = this.now();
      const nowIso = now.toISOString();
      const current = this.ensureCurrent(scope, now);
      const limit = this.effectiveLimit(current.record, options);
      const record: StoredScopeRecord = { ...current.record };

      const rawCost = entry?.costUsd;
      let unknownCost = false;
      if (typeof rawCost !== "number" || !Number.isFinite(rawCost) || rawCost < 0) {
        unknownCost = true;
        record.unknownRuns += 1;
      } else {
        const cost = roundUsd(rawCost);
        if (entry?.billed === true) {
          record.billedUsd = roundUsd(record.billedUsd + cost);
        } else {
          record.notionalUsd = roundUsd(record.notionalUsd + cost);
        }
        if (entry?.estimated === true) record.estimatedRuns += 1;
      }

      const spent = roundUsd(record.billedUsd + record.notionalUsd);
      const warnings = claimWarnings(record, limit, spent);
      const evaluation = evaluateBudget({ limitUsd: limit, spentUsd: spent });
      record.updatedAt = nowIso;
      this.putRecord(scope, record);
      await this.persist();
      return {
        ...this.makeSnapshot(scope, record, limit, evaluation),
        allowed: evaluation.allowed,
        warnings,
        unknownCost,
      };
    });
  }

  private loadBucket(
    kind: BudgetScopeKind,
    raw: unknown,
    target: Record<string, StoredScopeRecord>,
  ): void {
    if (typeof raw !== "object" || raw === null) return;
    for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!isSafeSlackId(id)) {
        this.log(`budget: dropping ${kind} entry with invalid id`);
        continue;
      }
      const clean = sanitizeRecord(value);
      if (clean === null) {
        this.log(`budget: dropping malformed ${kind} record for id=${id}`);
        continue;
      }
      target[id] = clean;
    }
  }

  private bucketFor(scope: BudgetScope): Record<string, StoredScopeRecord> {
    return scope.kind === "user" ? this.users : this.channels;
  }

  private putRecord(scope: BudgetScope, record: StoredScopeRecord): void {
    if (scope.kind === "user") {
      this.users = { ...this.users, [scope.id]: record };
    } else {
      this.channels = { ...this.channels, [scope.id]: record };
    }
  }

  private ensureCurrent(
    scope: BudgetScope,
    now: Date,
  ): { record: StoredScopeRecord; changed: boolean } {
    const bucket = this.bucketFor(scope);
    const existing = bucket[scope.id];
    const month = utcMonthKey(now);
    const nowIso = now.toISOString();

    if (existing !== undefined && existing.month === month) {
      return { record: existing, changed: false };
    }

    const rolled = emptyRecord(month, nowIso, existing?.limitUsd ?? null);
    this.putRecord(scope, rolled);
    return { record: rolled, changed: existing !== undefined };
  }

  private effectiveLimit(
    record: StoredScopeRecord,
    options: BudgetQueryOptions,
  ): number | null {
    if (options !== undefined && options.limitUsd !== undefined) {
      return checkLimit(options.limitUsd);
    }
    return record.limitUsd;
  }

  private makeSnapshot(
    scope: BudgetScope,
    record: StoredScopeRecord,
    limitUsd: number | null,
    evaluation?: BudgetEvaluation,
  ): BudgetSnapshot {
    const spentUsd = roundUsd(record.billedUsd + record.notionalUsd);
    const result = evaluation ?? evaluateBudget({ limitUsd, spentUsd });
    return {
      scope: { kind: scope.kind, id: scope.id },
      month: record.month,
      limitUsd,
      spentUsd,
      billedUsd: record.billedUsd,
      notionalUsd: record.notionalUsd,
      remainingUsd: result.remainingUsd,
      percentUsed: result.percentUsed,
      state: result.state,
      unknownRuns: record.unknownRuns,
      estimatedRuns: record.estimatedRuns,
      updatedAt: record.updatedAt,
    };
  }

  private persist(): Promise<void> {
    const payload: BudgetFile = {
      version: 1,
      users: this.users,
      channels: this.channels,
    };
    return writeJsonAtomic(this.filePath, payload);
  }
}

function claimWarnings(
  record: StoredScopeRecord,
  limitUsd: number | null,
  spentUsd: number,
): BudgetWarningLevel[] {
  const warnings: BudgetWarningLevel[] = [];
  if (limitUsd === null || limitUsd <= 0) return warnings;
  const percent = (spentUsd / limitUsd) * 100;
  if (percent >= BUDGET_WARN_PERCENT && !record.warned75) {
    warnings.push(75);
    record.warned75 = true;
  }
  if (percent >= BUDGET_WARN_HIGH_PERCENT && !record.warned90) {
    warnings.push(90);
    record.warned90 = true;
  }
  return warnings;
}
