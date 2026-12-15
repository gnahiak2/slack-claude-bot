/**
 * Cumulative usage stats: `data/usage.json`.
 *
 * Numbers only — token counts, costs, durations, model ids and the Slack user id
 * that owns the buckets. Never prompt text, answer text or credential material.
 *
 * Shape:
 *
 *   users[<slackUserId>] = {
 *     days:   { "2026-12-13": UsageTotals, ... }   // UTC date, last 90 kept
 *     models: { "claude-opus-5-5": UsageTotals }   // all time, per model
 *     allTime: UsageTotals
 *   }
 *
 * Daily buckets are pruned to USAGE_RETENTION_DAYS on every write; the all-time
 * total and the per-model buckets are never pruned. Writes use the same atomic
 * 0600 JSON path as the other stores (temp file + fsync + rename), serialized by
 * a Mutex so two runs finishing at once cannot interleave a read-modify-write.
 */

import type { AgentUsage } from "./events.js";
import {
  Mutex,
  STORE_VERSION,
  isSafeSlackId,
  loadStoreData,
  readJsonFile,
  writeJsonAtomic,
} from "./store.js";

/** Daily buckets older than this are dropped on the next write. */
export const USAGE_RETENTION_DAYS = 90;
/** Days in the `week` range, today included. */
export const USAGE_WEEK_DAYS = 7;

export type UsageOutcome = "ok" | "failed" | "stopped";

/** One finished run, as recorded. */
export interface UsageEntry {
  outcome: UsageOutcome;
  /** Model that ran; null when the run never got that far. */
  model: string | null;
  /** Token usage, when the provider reported it (stopped runs usually have none). */
  usage: AgentUsage | null;
  /**
   * True when an API key paid for this run, i.e. `usage.costUsd` is billed
   * rather than notional (a Claude subscription is not billed per token).
   */
  billed: boolean;
  /**
   * True when `usage.costUsd` is this bot's estimate (priced from observed
   * tokens) rather than the provider's own number. Stopped, timed-out and
   * failed runs often have no provider cost, and budgets still need a number.
   */
  costEstimated?: boolean;
}

export interface UsageTotals {
  runs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Billed cost in USD (API-key runs). */
  costUsd: number;
  /** Notional cost of subscription runs. Never billed per token. */
  notionalCostUsd: number;
  /** Generation time measured for `timedOutputTokens`, in ms. */
  generationMs: number;
  /** Output tokens covered by `generationMs` (average TPS is their ratio). */
  timedOutputTokens: number;
  errors: number;
  stopped: number;
  /** Runs in this bucket whose cost was estimated rather than reported. */
  estimatedRuns: number;
}

export type UsageRange = "today" | "week" | "all";

export interface UsageUserRecord {
  days: Record<string, UsageTotals>;
  models: Record<string, UsageTotals>;
  allTime: UsageTotals;
}

interface UsageFile {
  version: 1;
  users: Record<string, UsageUserRecord>;
}

export function emptyTotals(): UsageTotals {
  return {
    runs: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    notionalCostUsd: 0,
    generationMs: 0,
    timedOutputTokens: 0,
    errors: 0,
    stopped: 0,
    estimatedRuns: 0,
  };
}

/** Add one run to a bucket. Returns a new object (never mutates the input). */
export function addUsage(totals: UsageTotals, entry: UsageEntry): UsageTotals {
  const usage = entry.usage;
  const cost = usage?.costUsd ?? 0;
  return {
    runs: totals.runs + 1,
    inputTokens: totals.inputTokens + (usage?.inputTokens ?? 0),
    outputTokens: totals.outputTokens + (usage?.outputTokens ?? 0),
    cacheReadTokens: totals.cacheReadTokens + (usage?.cacheReadTokens ?? 0),
    cacheWriteTokens: totals.cacheWriteTokens + (usage?.cacheWriteTokens ?? 0),
    costUsd: totals.costUsd + (entry.billed ? cost : 0),
    notionalCostUsd: totals.notionalCostUsd + (entry.billed ? 0 : cost),
    generationMs: totals.generationMs + (usage?.generationMs ?? 0),
    timedOutputTokens: totals.timedOutputTokens + (usage?.timedOutputTokens ?? 0),
    errors: totals.errors + (entry.outcome === "failed" ? 1 : 0),
    stopped: totals.stopped + (entry.outcome === "stopped" ? 1 : 0),
    estimatedRuns: totals.estimatedRuns + (entry.costEstimated === true ? 1 : 0),
  };
}

/** Sum two buckets (window aggregation: today + yesterday + ...). */
export function mergeTotals(a: UsageTotals, b: UsageTotals): UsageTotals {
  return {
    runs: a.runs + b.runs,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    costUsd: a.costUsd + b.costUsd,
    notionalCostUsd: a.notionalCostUsd + b.notionalCostUsd,
    generationMs: a.generationMs + b.generationMs,
    timedOutputTokens: a.timedOutputTokens + b.timedOutputTokens,
    errors: a.errors + b.errors,
    stopped: a.stopped + b.stopped,
    estimatedRuns: a.estimatedRuns + b.estimatedRuns,
  };
}

/** `2026-12-13`: the UTC date key a run is counted under. */
export function usageDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function shiftDay(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 86_400_000);
}

/** Fill in missing counters in a bucket written by an older build. */
function normalizeTotals(value: unknown): UsageTotals {
  const totals = emptyTotals();
  if (typeof value !== "object" || value === null) return totals;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(totals) as Array<keyof UsageTotals>) {
    const number = record[key];
    if (typeof number === "number" && Number.isFinite(number) && number >= 0) {
      totals[key] = number;
    }
  }
  return totals;
}

/**
 * Normalise one user's record. Record-level damage is dropped rather than
 * crashing the bot; the file envelope itself is validated before this runs.
 */
function normalizeRecord(value: unknown): UsageUserRecord {
  const out = emptyUserRecord();
  if (typeof value !== "object" || value === null) return out;
  const record = value as Record<string, unknown>;

  if (typeof record.days === "object" && record.days !== null) {
    for (const [day, bucket] of Object.entries(record.days as Record<string, unknown>)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
      out.days[day] = normalizeTotals(bucket);
    }
  }
  if (typeof record.models === "object" && record.models !== null) {
    for (const [model, bucket] of Object.entries(
      record.models as Record<string, unknown>,
    )) {
      if (model.length === 0 || model.length > 200) continue;
      out.models[model] = normalizeTotals(bucket);
    }
  }
  out.allTime = normalizeTotals(record.allTime);
  return out;
}

function emptyUserRecord(): UsageUserRecord {
  return { days: {}, models: {}, allTime: emptyTotals() };
}

/** Add two day buckets from a possibly-undefined map entry. */
function bump(
  buckets: Record<string, UsageTotals>,
  key: string,
  entry: UsageEntry,
): void {
  buckets[key] = addUsage(buckets[key] ?? emptyTotals(), entry);
}

export class UsageStore {
  private readonly mutex = new Mutex();
  private users: Record<string, UsageUserRecord> = {};

  constructor(
    private readonly filePath: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async init(): Promise<void> {
    const data = loadStoreData<UsageFile>(
      this.filePath,
      await readJsonFile<UsageFile>(this.filePath),
      { version: STORE_VERSION, required: ["users"] },
    );
    this.users = {};
    for (const [userId, record] of Object.entries(data.users ?? {})) {
      if (!isSafeSlackId(userId)) continue;
      this.users[userId] = normalizeRecord(record);
    }
  }

  /**
   * Record one finished run: totals, its UTC day, its model and the all-time
   * total. Stopped and failed runs are recorded too (they still cost time and
   * sometimes money); they simply carry less usage.
   */
  async record(userId: string, entry: UsageEntry): Promise<void> {
    if (!isSafeSlackId(userId)) throw new Error("Invalid Slack user id");
    await this.mutex.run(async () => {
      const previous = this.users[userId] ?? emptyUserRecord();
      const days = { ...previous.days };
      const models = { ...previous.models };

      bump(days, usageDayKey(this.now()), entry);
      if (entry.model !== null && entry.model.length > 0) {
        bump(models, entry.model, entry);
      }

      this.users = {
        ...this.users,
        [userId]: {
          days: this.pruneDays(days),
          models,
          allTime: addUsage(previous.allTime, entry),
        },
      };
      await this.persist();
    });
  }

  /** Today / last 7 days / all time for one user. */
  totalsFor(userId: string, range: UsageRange): UsageTotals {
    const record = this.users[userId];
    if (!record) return emptyTotals();

    if (range === "all") return record.allTime;
    if (range === "today") return record.days[usageDayKey(this.now())] ?? emptyTotals();

    let total = emptyTotals();
    for (const key of this.recentDayKeys(USAGE_WEEK_DAYS)) {
      const day = record.days[key];
      if (day) total = mergeTotals(total, day);
    }
    return total;
  }

  /** Output tokens per day for the last `days` days, oldest first. */
  dailyOutputTokens(userId: string, days = USAGE_WEEK_DAYS): number[] {
    const record = this.users[userId];
    return this.recentDayKeys(days).map(
      (key) => record?.days[key]?.outputTokens ?? 0,
    );
  }

  /** The model with the most output tokens (ties go to input tokens), or null. */
  topModel(userId: string): string | null {
    const record = this.users[userId];
    if (!record) return null;

    let best: string | null = null;
    let bestOutput = 0;
    let bestInput = 0;
    for (const [model, totals] of Object.entries(record.models)) {
      if (totals.runs === 0) continue;
      if (
        totals.outputTokens > bestOutput ||
        (totals.outputTokens === bestOutput && totals.inputTokens > bestInput)
      ) {
        best = model;
        bestOutput = totals.outputTokens;
        bestInput = totals.inputTokens;
      }
    }
    return best;
  }

  /** Workspace totals for a range (admin view). */
  workspaceTotals(range: UsageRange): UsageTotals {
    let total = emptyTotals();
    for (const userId of Object.keys(this.users)) {
      total = mergeTotals(total, this.totalsFor(userId, range));
    }
    return total;
  }

  /** Users with the most tokens (input + output, all time), highest first. */
  topUsers(limit = 5): Array<{ userId: string; tokens: number }> {
    return Object.entries(this.users)
      .map(([userId, record]) => ({
        userId,
        tokens: record.allTime.inputTokens + record.allTime.outputTokens,
      }))
      .filter((entry) => isSafeSlackId(entry.userId) && entry.tokens > 0)
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, Math.max(0, limit));
  }

  /** How many users have any recorded usage (admin view). */
  get userCount(): number {
    return Object.keys(this.users).length;
  }

  private recentDayKeys(days: number): string[] {
    const today = this.now();
    const keys: string[] = [];
    for (let offset = days - 1; offset >= 0; offset -= 1) {
      keys.push(usageDayKey(shiftDay(today, -offset)));
    }
    return keys;
  }

  private pruneDays(days: Record<string, UsageTotals>): Record<string, UsageTotals> {
    const cutoff = usageDayKey(shiftDay(this.now(), -(USAGE_RETENTION_DAYS - 1)));
    const kept: Record<string, UsageTotals> = {};
    for (const [key, totals] of Object.entries(days)) {
      // ISO date keys compare correctly as strings.
      if (key >= cutoff) kept[key] = totals;
    }
    return kept;
  }

  private persist(): Promise<void> {
    const payload: UsageFile = { version: 1, users: this.users };
    return writeJsonAtomic(this.filePath, payload);
  }
}
