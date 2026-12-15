import { randomUUID } from "node:crypto";

import { keyIdOf, openForUser, sealForUser } from "./crypto.js";
import type { KeyRing } from "./keys.js";
import { Mutex, isSafeSlackId, loadStoreData, readJsonFile, writeJsonAtomic } from "./store.js";
import type { RotationReport } from "./store.js";

/**
 * Recurring prompts: `data/schedules.json`.
 *
 * A schedule is a typed repeat rule (never raw cron):
 *
 *   once    { kind: "once",   at }              one ISO-8601 instant
 *   hourly  { kind: "hourly", minute }          every hour at :mm
 *   daily   { kind: "daily",  time: "HH:MM" }   local time in the schedule's zone
 *   weekly  { kind: "weekly", days, time }      days are 0 (Sunday) .. 6
 *
 * A one-off run must be at least a minute in the future; repeating rules are
 * hourly or slower. A user may own at most ten schedules, and a timezone must be
 * a real IANA zone (validated with Intl).
 *
 * Wall-clock rules
 * ----------------
 * Recurring rules describe a *local* time in the schedule's timezone, so DST is
 * resolved explicitly rather than by arithmetic on UTC:
 *
 *   skipped hour (spring forward)  the rule cannot fire then, so it fires at the
 *                                  moment the clock jumps (the next valid time:
 *                                  02:30 becomes 03:00 in a one-hour gap).
 *                                  For `hourly` the missing hour is simply not
 *                                  run, because "the next hour" already exists.
 *   repeated hour (fall back)       the wall time exists twice; `daily`/`weekly`
 *                                  fire once, at the first occurrence. `hourly`
 *                                  fires at both, because two real hours pass.
 *
 * Everything above is done with Intl.DateTimeFormat only; no cron library.
 *
 * Prompt encryption
 * -----------------
 * The prompt is sealed exactly like a memory note, with a scoped pseudo id as
 * the binding input (crypto.ts has no separate purpose parameter):
 *
 *     schedule:user:<ownerUserId>:<scheduleId>
 *
 * A prompt blob therefore cannot be opened as a Claude credential or as a
 * memory note, and cannot be moved to another owner or id. Legacy v1 envelopes
 * are refused on read, since they carry no AAD.
 *
 * Delivery and recovery
 * ----------------------
 * `Scheduler` claims a job by advancing (and persisting) its `nextRunAt` and a
 * pending marker before the prompt runs. A pending claim with no `startedAt`
 * survives a restart (including a one-off); once `startedAt` is persisted the
 * slot is never repeated, and a started run found after a crash is recorded as
 * interrupted and its owner is told. Runs never overlap, at most
 * `maxConcurrent` (default 2) run at once *and* at most one per owner, and one
 * run has a configurable wall-clock limit. A job missed while the process was
 * down runs once if it is less than an hour late and is skipped otherwise, and
 * three consecutive failures disable the schedule.
 */

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

export const MIN_INTERVAL_MS = HOUR_MS;
/** A one-off run must be at least this far ahead (recurring rules are hourly+). */
export const ONCE_MIN_LEAD_MS = MINUTE_MS;
export const MAX_SCHEDULES_PER_USER = 10;
export const MAX_CONSECUTIVE_FAILURES = 3;
export const MAX_PROMPT_CHARS = 4000;
/** How long stop() waits for in-flight runs after aborting them. */
export const SCHEDULER_STOP_TIMEOUT_MS = 5_000;
/** Largest delay a JS timer accepts; longer waits are armed in chunks. */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface OnceSpec {
  kind: "once";
  /** ISO-8601 instant. */
  at: string;
}

export interface HourlySpec {
  kind: "hourly";
  /** Minute past the hour, 0-59. */
  minute: number;
}

export interface DailySpec {
  kind: "daily";
  /** Local "HH:MM", 24-hour clock. */
  time: string;
}

export interface WeeklySpec {
  kind: "weekly";
  /** Local weekdays, 0 = Sunday .. 6 = Saturday, no repeats. */
  days: number[];
  /** Local "HH:MM", 24-hour clock. */
  time: string;
}

export type ScheduleSpec = OnceSpec | HourlySpec | DailySpec | WeeklySpec;

/** Outcome of the most recent slot: ran, failed, interrupted, or skipped as stale. */
export type ScheduleRunStatus = "ok" | "failed" | "interrupted" | "skipped";

export interface Schedule {
  id: string;
  ownerUserId: string;
  /** Channel the prompt is posted in. */
  channel: string;
  /** Thread root to reply in, or null for a new message. */
  threadTs: string | null;
  /** Decrypted prompt text. */
  prompt: string;
  spec: ScheduleSpec;
  timezone: string;
  enabled: boolean;
  createdAt: string;
  /** ISO instant of the next run, or null when there is none (finished once). */
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: ScheduleRunStatus | null;
  consecutiveFailures: number;
}

/** Everything the runner needs for one fire-and-forget execution. */
export interface ClaimedJob {
  id: string;
  ownerUserId: string;
  channel: string;
  threadTs: string | null;
  prompt: string;
  spec: ScheduleSpec;
  timezone: string;
  /** The `nextRunAt` this run was claimed for. */
  scheduledFor: string;
}

export type ScheduleErrorCode =
  | "invalid-spec"
  | "invalid-timezone"
  | "invalid-target"
  | "spec-too-soon"
  | "spec-expired"
  | "limit-reached"
  | "not-found";

/** A schedule operation was rejected; `message` is safe to show in Slack. */
export class ScheduleError extends Error {
  constructor(
    readonly code: ScheduleErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ScheduleError";
  }
}

interface StoredSchedule {
  id: string;
  ownerUserId: string;
  channel: string;
  threadTs?: string;
  /** Sealed prompt (JSON envelope produced by crypto.sealForUser). */
  sealed: string;
  spec: ScheduleSpec;
  timezone: string;
  enabled: boolean;
  createdAt: string;
  nextRunAt: string | null;
  lastRunAt?: string;
  lastStatus?: ScheduleRunStatus;
  consecutiveFailures: number;
  /**
   * Persisted claim before a run starts. `startedAt` is written right before
   * the runner is invoked: a pending claim with no startedAt is replayed after
   * a restart (so a one-off claimed but not started survives), while a claim
   * with startedAt is never repeated and is reported interrupted instead.
   */
  pending?: {
    scheduledFor: string;
    claimedAt: string;
    startedAt?: string;
  };
}

interface SchedulesFile {
  version: 1;
  schedules: Record<string, StoredSchedule>;
}

const TIME_OF_DAY = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const THREAD_TS = /^[0-9]{1,20}\.[0-9]{1,10}$/;
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;

// ---------------------------------------------------------------------------
// Timezones and wall-clock arithmetic (Intl only)
// ---------------------------------------------------------------------------

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached !== undefined) return cached;

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  formatters.set(timeZone, formatter);
  return formatter;
}

export function isValidTimezone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string") return false;
  if (timeZone.length === 0 || timeZone.length > 64) return false;
  // Keeps the label printable and rules out the raw-offset forms Intl accepts.
  if (!/^[A-Za-z0-9_+/-]+$/.test(timeZone)) return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

export interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** The local calendar reading of `instant` in `timeZone`. */
export function wallClockAt(instant: number, timeZone: string): WallClock {
  const out: WallClock = { year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0 };

  for (const part of formatterFor(timeZone).formatToParts(new Date(instant))) {
    if (part.type === "year") out.year = Number(part.value);
    else if (part.type === "month") out.month = Number(part.value);
    else if (part.type === "day") out.day = Number(part.value);
    else if (part.type === "hour") out.hour = Number(part.value);
    else if (part.type === "minute") out.minute = Number(part.value);
    else if (part.type === "second") out.second = Number(part.value);
  }

  return out;
}

/** The local reading as a pseudo-UTC timestamp, for comparison and arithmetic. */
function wallMsAt(instant: number, timeZone: string): number {
  const wall = wallClockAt(instant, timeZone);
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
}

/** UTC offset (wall minus instant) in milliseconds at `instant`. */
function offsetAt(instant: number, timeZone: string): number {
  const whole = instant - (((instant % SECOND_MS) + SECOND_MS) % SECOND_MS);
  return wallMsAt(whole, timeZone) - whole;
}

/**
 * Every real instant whose local reading in `timeZone` equals `wallMs`:
 * usually one, two inside a repeated hour, none inside a skipped hour.
 */
function instantsForWall(wallMs: number, timeZone: string): number[] {
  const offsets = new Set<number>();
  for (const delta of [-36 * HOUR_MS, -12 * HOUR_MS, -HOUR_MS, 0, HOUR_MS, 12 * HOUR_MS, 36 * HOUR_MS]) {
    offsets.add(offsetAt(wallMs + delta, timeZone));
  }

  const found: number[] = [];
  for (const offset of offsets) {
    const candidate = wallMs - offset;
    if (wallMsAt(candidate, timeZone) === wallMs && !found.includes(candidate)) {
      found.push(candidate);
    }
  }
  found.sort((a, b) => a - b);
  return found;
}

/**
 * The first instant at which the local clock reads at or past `wallMs`. Used
 * only for a wall time that does not exist: the answer is the moment the clock
 * jumps over it.
 */
function gapEnd(wallMs: number, timeZone: string): number {
  let low = wallMs - 30 * HOUR_MS;
  let high = wallMs + 30 * HOUR_MS;

  if (wallMsAt(high, timeZone) < wallMs) return high;

  for (let guard = 0; guard < 64 && high - low > 1; guard += 1) {
    const mid = low + Math.floor((high - low) / 2);
    if (wallMsAt(mid, timeZone) >= wallMs) high = mid;
    else low = mid;
  }
  return high;
}

/**
 * The single instant a wall-clock rule fires at: the earliest occurrence when
 * the wall time happens twice, and the moment of the jump when it never
 * happens at all.
 */
function resolveWall(wallMs: number, timeZone: string): number {
  const instants = instantsForWall(wallMs, timeZone);
  if (instants.length > 0) return instants[0] as number;
  return gapEnd(wallMs, timeZone);
}

// ---------------------------------------------------------------------------
// Spec validation
// ---------------------------------------------------------------------------

function parseTimeOfDay(value: unknown): { hour: number; minute: number } {
  const match = typeof value === "string" ? TIME_OF_DAY.exec(value) : null;
  if (match === null) {
    throw new ScheduleError(
      "invalid-spec",
      'A time of day must look like "09:30" (24-hour clock, zero padded).',
    );
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export interface ValidateSpecOptions {
  /** Clock used for the "at least an hour from now" rule. */
  now?: number;
  /**
   * Also enforce the one-off timing rules. Off when re-reading the store, where
   * a stored time in the past is legal (it is simply finished).
   */
  checkTime?: boolean;
}

/** Throw a `ScheduleError` unless `raw` is a well-formed repeat rule. */
export function validateSpec(raw: unknown, options: ValidateSpecOptions = {}): void {
  const kind = (raw as { kind?: unknown } | null | undefined)?.kind;

  if (kind === "once") {
    const at = (raw as { at?: unknown }).at;
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) {
      throw new ScheduleError(
        "invalid-spec",
        "A one-off schedule needs a valid ISO-8601 time, for example 2026-01-02T09:00:00Z.",
      );
    }
    if (options.checkTime === false) return;

    const now = options.now ?? Date.now();
    const target = Date.parse(at);
    if (target <= now) {
      throw new ScheduleError("spec-too-soon", "That time has already passed; pick a time in the future.");
    }
    if (target - now < ONCE_MIN_LEAD_MS) {
      throw new ScheduleError("spec-too-soon", "A one-off run has to be at least a minute away.");
    }
    return;
  }

  if (kind === "hourly") {
    const minute = (raw as { minute?: unknown }).minute;
    if (typeof minute !== "number" || !Number.isInteger(minute) || minute < 0 || minute > 59) {
      throw new ScheduleError("invalid-spec", "An hourly schedule needs a minute between 0 and 59.");
    }
    return;
  }

  if (kind === "daily") {
    parseTimeOfDay((raw as { time?: unknown }).time);
    return;
  }

  if (kind === "weekly") {
    parseTimeOfDay((raw as { time?: unknown }).time);
    const days = (raw as { days?: unknown }).days;
    if (!Array.isArray(days) || days.length === 0) {
      throw new ScheduleError("invalid-spec", "A weekly schedule needs at least one day of the week.");
    }
    const seen = new Set<number>();
    for (const day of days) {
      if (typeof day !== "number" || !Number.isInteger(day) || day < 0 || day > 6) {
        throw new ScheduleError("invalid-spec", "Days of the week are 0 (Sunday) to 6 (Saturday).");
      }
      if (seen.has(day)) {
        throw new ScheduleError("invalid-spec", "A weekly schedule listed the same day twice.");
      }
      seen.add(day);
    }
    return;
  }

  throw new ScheduleError("invalid-spec", "A schedule needs a repeat rule: once, hourly, daily or weekly.");
}

/** Rebuild a clean `ScheduleSpec` from untrusted JSON, or null. */
export function parseSpec(raw: unknown, options: ValidateSpecOptions = {}): ScheduleSpec | null {
  try {
    validateSpec(raw, options);
  } catch {
    return null;
  }

  const kind = (raw as { kind: string }).kind;
  if (kind === "once") {
    return { kind, at: new Date(Date.parse((raw as { at: string }).at)).toISOString() };
  }
  if (kind === "hourly") {
    return { kind, minute: (raw as { minute: number }).minute };
  }
  if (kind === "daily") {
    return { kind, time: (raw as { time: string }).time };
  }
  const { days, time } = raw as { days: number[]; time: string };
  return { kind: "weekly", days: [...days].sort((a, b) => a - b), time };
}

// ---------------------------------------------------------------------------
// nextRun
// ---------------------------------------------------------------------------

/**
 * The next instant this rule fires strictly after `after`, or null when there is
 * none (a one-off that already passed).
 *
 * Pure: no clock, no I/O. `after` is only the starting point.
 */
export function nextRun(
  spec: ScheduleSpec,
  timeZone: string,
  after: Date,
): Date | null {
  validateSpec(spec, { checkTime: false });
  if (!isValidTimezone(timeZone)) {
    throw new ScheduleError("invalid-timezone", `"${String(timeZone)}" is not a known IANA time zone.`);
  }

  const afterMs = after.getTime();
  if (!Number.isFinite(afterMs)) {
    throw new ScheduleError("invalid-spec", "nextRun needs a real date to start from.");
  }

  if (spec.kind === "once") {
    const at = Date.parse(spec.at);
    return at > afterMs ? new Date(at) : null;
  }

  const local = wallClockAt(afterMs, timeZone);

  if (spec.kind === "hourly") {
    for (let offset = 0; offset <= 2; offset += 1) {
      for (let hour = 0; hour < 24; hour += 1) {
        const wallMs = Date.UTC(local.year, local.month - 1, local.day + offset, hour, spec.minute, 0);
        // A skipped hour has no instant: the job does not run that hour, the
        // next one (an hour later on the wall clock) does.
        for (const instant of instantsForWall(wallMs, timeZone)) {
          if (instant > afterMs) return new Date(instant);
        }
      }
    }
    return null;
  }

  if (spec.kind === "daily") {
    const { hour, minute } = parseTimeOfDay(spec.time);
    for (let offset = 0; offset <= 2; offset += 1) {
      const wallMs = Date.UTC(local.year, local.month - 1, local.day + offset, hour, minute, 0);
      const instant = resolveWall(wallMs, timeZone);
      if (instant > afterMs) return new Date(instant);
    }
    return null;
  }

  const { hour, minute } = parseTimeOfDay(spec.time);
  const days = new Set(spec.days);
  for (let offset = 0; offset <= 8; offset += 1) {
    const year = local.year;
    const month = local.month - 1;
    const day = local.day + offset;
    if (!days.has(new Date(Date.UTC(year, month, day)).getUTCDay())) continue;

    const wallMs = Date.UTC(year, month, day, hour, minute, 0);
    const instant = resolveWall(wallMs, timeZone);
    if (instant > afterMs) return new Date(instant);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface CreateScheduleInput {
  ownerUserId: string;
  channel: string;
  threadTs?: string | null;
  prompt: string;
  spec: ScheduleSpec;
  timezone: string;
}

export interface ScheduleStoreOptions {
  /** Log sink; messages never contain prompt text. */
  log?: (message: string) => void;
  /** Injectable clock. */
  now?: () => number;
}

const WEEKDAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "unknown error";
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** The id a prompt is sealed with: purpose, owner and record, all at once. */
export function scheduleBinding(ownerUserId: string, id: string): string {
  return `schedule:user:${ownerUserId}:${id}`;
}

function checkTarget(channel: unknown, threadTs: unknown): { channel: string; threadTs: string | null } {
  if (typeof channel !== "string" || !isSafeSlackId(channel)) {
    throw new ScheduleError("invalid-target", "A schedule needs a valid Slack channel id.");
  }
  if (threadTs === undefined || threadTs === null) return { channel, threadTs: null };
  if (typeof threadTs !== "string" || !THREAD_TS.test(threadTs)) {
    throw new ScheduleError("invalid-target", "A thread timestamp must look like 1700000000.000100.");
  }
  return { channel, threadTs };
}

function toIsoOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

function countScheduleKids(
  schedules: Record<string, StoredSchedule>,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of Object.values(schedules)) {
    const kid = keyIdOf(record.sealed);
    counts[kid] = (counts[kid] ?? 0) + 1;
  }
  return counts;
}

export class ScheduleStore {
  private readonly mutex = new Mutex();
  private schedules: Record<string, StoredSchedule> = {};
  private readonly log: (message: string) => void;
  private readonly now: () => number;

  constructor(
    private readonly filePath: string,
    private readonly ring: KeyRing,
    options: ScheduleStoreOptions = {},
  ) {
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? Date.now;
  }

  async init(): Promise<void> {
    const data = loadStoreData<SchedulesFile>(
      this.filePath,
      await readJsonFile<SchedulesFile>(this.filePath),
      { required: ["schedules"] },
    );
    const schedules: Record<string, StoredSchedule> = {};

    for (const [id, raw] of Object.entries(data.schedules ?? {})) {
      const clean = this.sanitize(id, raw);
      if (clean === null) {
        this.log(`schedules: dropping malformed record ${id}`);
        continue;
      }
      schedules[id] = clean;
    }

    this.schedules = schedules;
  }

  /** Create a schedule for its owner. Throws `ScheduleError` on bad input. */
  async create(input: CreateScheduleInput): Promise<Schedule> {
    if (!isSafeSlackId(input.ownerUserId)) {
      throw new ScheduleError("invalid-target", "Invalid Slack user id.");
    }
    const { channel, threadTs } = checkTarget(input.channel, input.threadTs);

    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    if (prompt.length === 0) {
      throw new ScheduleError("invalid-spec", "A schedule needs a prompt to run.");
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw new ScheduleError(
        "invalid-spec",
        `A schedule prompt can be at most ${MAX_PROMPT_CHARS} characters (this one is ${prompt.length}).`,
      );
    }

    if (!isValidTimezone(input.timezone)) {
      throw new ScheduleError(
        "invalid-timezone",
        `"${String(input.timezone)}" is not a known IANA time zone (try Europe/London).`,
      );
    }

    const spec = parseSpec(input.spec, { now: this.now() });
    if (spec === null) {
      // Re-run the validation purely to surface its message.
      validateSpec(input.spec, { now: this.now() });
      throw new ScheduleError("invalid-spec", "A schedule needs a valid repeat rule.");
    }

    const owner = input.ownerUserId;

    return this.mutex.run(async () => {
      const owned = Object.values(this.schedules).filter(
        (record) => record.ownerUserId === owner,
      ).length;
      if (owned >= MAX_SCHEDULES_PER_USER) {
        throw new ScheduleError(
          "limit-reached",
          `You already have ${MAX_SCHEDULES_PER_USER} schedules, the maximum; delete one first.`,
        );
      }

      const first = nextRun(spec, input.timezone, new Date(this.now()));
      if (first === null) {
        throw new ScheduleError("spec-expired", "That repeat rule has no future run left.");
      }

      const id = randomUUID();
      const record: StoredSchedule = {
        id,
        ownerUserId: owner,
        channel,
        ...(threadTs === null ? {} : { threadTs }),
        sealed: sealForUser(this.ring, scheduleBinding(owner, id), prompt),
        spec,
        timezone: input.timezone,
        enabled: true,
        createdAt: new Date(this.now()).toISOString(),
        nextRunAt: first.toISOString(),
        consecutiveFailures: 0,
      };

      this.schedules = { ...this.schedules, [id]: record };
      await this.persist();
      return this.toPublic(record, prompt);
    });
  }

  /** One schedule, decrypted, or null when the id is unknown or unreadable. */
  async get(id: string): Promise<Schedule | null> {
    return this.mutex.run(async () => {
      const record = this.schedules[id];
      if (record === undefined) return null;

      const opened = this.open(record);
      if (opened === null) return null;

      if (opened.sealed !== undefined) {
        // Re-seal under the active key. The mutex is held across the whole
        // decrypt-and-write, so no other mutation can interleave.
        this.schedules = {
          ...this.schedules,
          [id]: { ...record, sealed: opened.sealed },
        };
        await this.persist();
      }

      return this.toPublic(record, opened.prompt);
    });
  }

  /** Only the owner's own schedules, oldest first. Unreadable ones are skipped. */
  async listForUser(userId: string): Promise<Schedule[]> {
    if (!isSafeSlackId(userId)) return [];

    return this.mutex.run(async () => {
      const records = Object.values(this.schedules)
        .filter((record) => record.ownerUserId === userId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

      const out: Schedule[] = [];
      const next = { ...this.schedules };
      let resealed = false;

      for (const record of records) {
        const opened = this.open(record);
        if (opened === null) continue;
        if (opened.sealed !== undefined) {
          next[record.id] = { ...record, sealed: opened.sealed };
          resealed = true;
        }
        out.push(this.toPublic(record, opened.prompt));
      }

      if (resealed) {
        this.schedules = next;
        await this.persist();
      }
      return out;
    });
  }

  /** How many schedules this user owns (App Home, limit checks). */
  countForUser(userId: string): number {
    return Object.values(this.schedules).filter((record) => record.ownerUserId === userId)
      .length;
  }

  async pause(id: string, ownerUserId: string): Promise<Schedule> {
    return this.mutex.run(async () => {
      const record = this.requireOwned(id, ownerUserId);
      const opened = this.open(record);
      if (opened === null) {
        throw new ScheduleError("not-found", "That schedule's prompt cannot be read any more.");
      }
      if (!record.enabled) throw new ScheduleError("not-found", "That schedule is already paused.");

      const updated: StoredSchedule = { ...record, enabled: false };
      this.schedules = { ...this.schedules, [id]: updated };
      await this.persist();
      return this.toPublic(updated, opened.prompt);
    });
  }

  async resume(id: string, ownerUserId: string): Promise<Schedule> {
    return this.mutex.run(async () => {
      const record = this.requireOwned(id, ownerUserId);
      const opened = this.open(record);
      if (opened === null) {
        throw new ScheduleError("not-found", "That schedule's prompt cannot be read any more.");
      }

      const next = nextRun(record.spec, record.timezone, new Date(this.now()));
      if (next === null) {
        throw new ScheduleError(
          "spec-expired",
          "That one-off time has already passed; create a new schedule instead.",
        );
      }

      const updated: StoredSchedule = {
        ...record,
        enabled: true,
        nextRunAt: next.toISOString(),
        consecutiveFailures: 0,
      };
      this.schedules = { ...this.schedules, [id]: updated };
      await this.persist();
      return this.toPublic(updated, opened.prompt);
    });
  }

  async delete(id: string, ownerUserId: string): Promise<Schedule> {
    return this.mutex.run(async () => {
      const record = this.requireOwned(id, ownerUserId);
      const opened = this.open(record);
      // An unreadable prompt is still deletable: the schedule goes, the text is
      // simply not handed back to the caller.
      const deleted = this.toPublic(record, opened === null ? "" : opened.prompt);

      const next = { ...this.schedules };
      delete next[id];
      this.schedules = next;
      await this.persist();
      return deleted;
    });
  }

  /** Account deletion: remove every schedule this user owns. */
  async deleteAllForUser(userId: string): Promise<number> {
    if (!isSafeSlackId(userId)) return 0;
    return this.mutex.run(async () => {
      const next = { ...this.schedules };
      let removed = 0;
      for (const [id, record] of Object.entries(this.schedules)) {
        if (record.ownerUserId === userId) {
          delete next[id];
          removed += 1;
        }
      }
      if (removed > 0) {
        this.schedules = next;
        await this.persist();
      }
      return removed;
    });
  }

  /**
   * Pause every enabled schedule for a user (`/claude-logout`). Returns the
   * number paused; the old nextRunAt is kept for display, and resume rebuilds
   * it from the current time.
   */
  async pauseAllForUser(userId: string): Promise<number> {
    if (!isSafeSlackId(userId)) return 0;
    return this.mutex.run(async () => {
      const next = { ...this.schedules };
      let paused = 0;
      for (const [id, record] of Object.entries(this.schedules)) {
        if (record.ownerUserId !== userId || !record.enabled) continue;
        next[id] = { ...record, enabled: false };
        paused += 1;
      }
      if (paused > 0) {
        this.schedules = next;
        await this.persist();
      }
      return paused;
    });
  }

  /**
   * Re-encrypt every readable prompt with the active key. Used by
   * `npm run rotate-keys`; unreadable records are left untouched and counted.
   */
  async rotateAll(): Promise<RotationReport> {
    return this.mutex.run(async () => {
      const report: RotationReport = {
        total: 0,
        reencrypted: 0,
        alreadyActive: 0,
        failed: 0,
        kidsBefore: countScheduleKids(this.schedules),
        kidsAfter: {},
      };
      const next = { ...this.schedules };

      for (const [id, record] of Object.entries(this.schedules)) {
        report.total += 1;
        const opened = this.open(record);
        if (opened === null) {
          report.failed += 1;
          continue;
        }
        if (opened.sealed === undefined) {
          report.alreadyActive += 1;
          continue;
        }
        next[id] = { ...record, sealed: opened.sealed };
        report.reencrypted += 1;
      }

      if (report.reencrypted > 0) {
        this.schedules = next;
        await this.persist();
      }
      report.kidsAfter = countScheduleKids(this.schedules);
      return report;
    });
  }

  // -- Scheduler support ----------------------------------------------------

  /**
   * Enabled schedules whose `nextRunAt` is at or before `now`, oldest first.
   * No decryption happens here.
   */
  due(now: number): Array<{ id: string; due: number }> {
    const out: Array<{ id: string; due: number }> = [];
    for (const record of Object.values(this.schedules)) {
      if (!record.enabled || record.nextRunAt === null || record.pending !== undefined) continue;
      const due = Date.parse(record.nextRunAt);
      if (Number.isFinite(due) && due <= now) out.push({ id: record.id, due });
    }
    out.sort((a, b) => a.due - b.due);
    return out;
  }

  /** Earliest `nextRunAt` among enabled schedules, in epoch ms, or null. */
  nextDue(): number | null {
    let earliest: number | null = null;
    for (const record of Object.values(this.schedules)) {
      if (!record.enabled || record.nextRunAt === null) continue;
      const due = Date.parse(record.nextRunAt);
      if (!Number.isFinite(due)) continue;
      if (earliest === null || due < earliest) earliest = due;
    }
    return earliest;
  }

  /**
   * Claim a due job: advance (and persist) `nextRunAt` *before* the caller runs
   * anything, so a crash cannot re-run the same slot. Returns null when the job
   * is not due, or when its prompt can no longer be decrypted (that schedule is
   * disabled instead of firing forever).
   */
  async claim(id: string, now: number): Promise<ClaimedJob | null> {
    return this.mutex.run(async () => {
      const record = this.schedules[id];
      if (
        record === undefined ||
        !record.enabled ||
        record.nextRunAt === null ||
        record.pending !== undefined
      ) {
        return null;
      }

      const due = Date.parse(record.nextRunAt);
      if (!Number.isFinite(due) || due > now) return null;

      const opened = this.open(record);
      if (opened === null) {
        this.schedules = { ...this.schedules, [id]: { ...record, enabled: false } };
        await this.persist();
        this.log(`schedules: disabled ${id} because its prompt cannot be decrypted`);
        return null;
      }

      const once = record.spec.kind === "once";
      const next = once
        ? null
        : nextRun(record.spec, record.timezone, new Date(Math.max(now, due)));

      const updated: StoredSchedule = {
        ...record,
        ...(opened.sealed === undefined ? {} : { sealed: opened.sealed }),
        enabled: once ? false : record.enabled,
        nextRunAt: next === null ? null : next.toISOString(),
        pending: {
          scheduledFor: record.nextRunAt,
          claimedAt: new Date(now).toISOString(),
        },
      };
      this.schedules = { ...this.schedules, [id]: updated };
      await this.persist();

      return {
        id,
        ownerUserId: record.ownerUserId,
        channel: record.channel,
        threadTs: record.threadTs ?? null,
        prompt: opened.prompt,
        spec: record.spec,
        timezone: record.timezone,
        scheduledFor: record.nextRunAt,
      };
    });
  }

  /**
   * Persist that a claimed job has actually started running. After this point
   * a crash must never repeat the slot.
   */
  async markStarted(id: string, scheduledFor?: string): Promise<boolean> {
    return this.mutex.run(async () => {
      const record = this.schedules[id];
      if (record === undefined || record.pending === undefined) return false;
      if (scheduledFor !== undefined && record.pending.scheduledFor !== scheduledFor) {
        return false;
      }
      if (record.pending.startedAt !== undefined) return true;
      const updated: StoredSchedule = {
        ...record,
        pending: { ...record.pending, startedAt: new Date(this.now()).toISOString() },
      };
      this.schedules = { ...this.schedules, [id]: updated };
      await this.persist();
      return true;
    });
  }

  /**
   * Startup recovery. Returns claims that never started (to be run now) and
   * claims that had started before the restart (marked interrupted, never
   * repeated). Started claims are cleared and their owners notified by the
   * Scheduler through `onInterrupted`.
   */
  async recoverPending(now: number): Promise<{
    unstarted: ClaimedJob[];
    interrupted: ClaimedJob[];
  }> {
    return this.mutex.run(async () => {
      const unstarted: ClaimedJob[] = [];
      const interrupted: ClaimedJob[] = [];
      const next = { ...this.schedules };
      let changed = false;

      for (const [id, record] of Object.entries(this.schedules)) {
        const pending = record.pending;
        if (pending === undefined) continue;
        const opened = this.open(record);
        const baseJob: ClaimedJob = {
          id,
          ownerUserId: record.ownerUserId,
          channel: record.channel,
          threadTs: record.threadTs ?? null,
          prompt: opened?.prompt ?? "",
          spec: record.spec,
          timezone: record.timezone,
          scheduledFor: pending.scheduledFor,
        };

        if (pending.startedAt === undefined) {
          if (opened === null) {
            const updated: StoredSchedule = { ...record, enabled: false };
            delete updated.pending;
            next[id] = updated;
            changed = true;
            this.log(`schedules: dropped unreadable unstarted claim ${id}`);
            continue;
          }
          unstarted.push(baseJob);
          continue;
        }

        // Started before the crash: never repeat it. Record it as interrupted,
        // not ok, and let the caller tell the owner.
        const updated: StoredSchedule = {
          ...record,
          ...(opened?.sealed === undefined ? {} : { sealed: opened.sealed }),
          lastRunAt: new Date(now).toISOString(),
          lastStatus: "interrupted",
        };
        delete updated.pending;
        next[id] = updated;
        changed = true;
        interrupted.push(baseJob);
      }

      if (changed) {
        this.schedules = next;
        await this.persist();
      }
      return { unstarted, interrupted };
    });
  }

  /**
   * Record the outcome of one run. Three consecutive failures disable the
   * schedule; a one-off is disabled as soon as it has run.
   */
  async recordResult(
    id: string,
    status: "ok" | "failed" | "interrupted",
    at: number,
  ): Promise<{ failures: number; disabled: boolean; finished: boolean }> {
    return this.mutex.run(async () => {
      const record = this.schedules[id];
      if (record === undefined) {
        return { failures: 0, disabled: false, finished: false };
      }

      const failures =
        status === "ok"
          ? 0
          : status === "interrupted"
            ? record.consecutiveFailures
            : record.consecutiveFailures + 1;
      const finished = record.spec.kind === "once" && record.nextRunAt === null;
      const disabled = finished || failures >= MAX_CONSECUTIVE_FAILURES;

      const updated: StoredSchedule = {
        ...record,
        enabled: disabled ? false : record.enabled,
        lastRunAt: new Date(at).toISOString(),
        lastStatus: status,
        consecutiveFailures: failures,
      };
      delete updated.pending;
      this.schedules = { ...this.schedules, [id]: updated };
      await this.persist();

      if (disabled && !finished) {
        this.log(`schedules: disabled ${id} after ${failures} consecutive failures`);
      }
      return { failures, disabled, finished };
    });
  }

  /** Move a job to its next slot without running it (missed by too long). */
  async advance(id: string, now: number): Promise<void> {
    await this.mutex.run(async () => {
      const record = this.schedules[id];
      if (record === undefined) return;

      if (record.spec.kind === "once") {
        const updated: StoredSchedule = {
          ...record,
          enabled: false,
          nextRunAt: null,
          // Nothing ran: the slot was too stale to replay.
          lastStatus: "skipped",
        };
        this.schedules = { ...this.schedules, [id]: updated };
        await this.persist();
        return;
      }

      const next = nextRun(record.spec, record.timezone, new Date(now));
      const updated: StoredSchedule = {
        ...record,
        lastStatus: "skipped",
        nextRunAt: next === null ? null : next.toISOString(),
        ...(next === null ? { enabled: false } : {}),
      };
      this.schedules = { ...this.schedules, [id]: updated };
      await this.persist();
    });
  }

  // -- Internals -----------------------------------------------------------

  private requireOwned(id: string, ownerUserId: string): StoredSchedule {
    const record = this.schedules[id];
    // A schedule that exists but belongs to someone else is reported as missing,
    // so ids cannot be probed.
    if (record === undefined || record.ownerUserId !== ownerUserId) {
      throw new ScheduleError("not-found", "No schedule with that id belongs to you.");
    }
    return record;
  }

  private open(
    record: StoredSchedule,
  ): { prompt: string; sealed?: string } | null {
    const binding = scheduleBinding(record.ownerUserId, record.id);

    if (keyIdOf(record.sealed) === "legacy") {
      this.log(
        `schedules: ${record.id} uses the legacy v1 envelope, which carries no scope binding; ignoring it`,
      );
      return null;
    }

    try {
      const opened = openForUser(this.ring, binding, record.sealed);
      if (!opened.needsRotation) return { prompt: opened.token };
      return { prompt: opened.token, sealed: sealForUser(this.ring, binding, opened.token) };
    } catch (err) {
      this.log(
        `schedules: ${record.id} prompt could not be decrypted (wrong key, or the record was moved or altered): ${errorMessage(err)}`,
      );
      return null;
    }
  }

  private toPublic(record: StoredSchedule, prompt: string): Schedule {
    return {
      id: record.id,
      ownerUserId: record.ownerUserId,
      channel: record.channel,
      threadTs: record.threadTs ?? null,
      prompt,
      spec: record.spec,
      timezone: record.timezone,
      enabled: record.enabled,
      createdAt: record.createdAt,
      nextRunAt: record.nextRunAt,
      lastRunAt: record.lastRunAt ?? null,
      lastStatus: record.lastStatus ?? null,
      consecutiveFailures: record.consecutiveFailures,
    };
  }

  private sanitize(id: string, raw: unknown): StoredSchedule | null {
    if (!RECORD_ID.test(id)) return null;
    if (typeof raw !== "object" || raw === null) return null;
    const record = raw as Record<string, unknown>;

    if (typeof record.ownerUserId !== "string" || !isSafeSlackId(record.ownerUserId)) {
      return null;
    }
    if (record.id !== id) return null;
    if (typeof record.sealed !== "string" || record.sealed.length === 0) return null;
    if (!isValidTimezone(record.timezone)) return null;
    if (typeof record.createdAt !== "string" || !Number.isFinite(Date.parse(record.createdAt))) {
      return null;
    }

    const spec = parseSpec(record.spec, { checkTime: false });
    if (spec === null) return null;

    let target: { channel: string; threadTs: string | null };
    try {
      target = checkTarget(record.channel, record.threadTs);
    } catch {
      return null;
    }

    const status = record.lastStatus;
    const failures =
      typeof record.consecutiveFailures === "number" &&
      Number.isInteger(record.consecutiveFailures) &&
      record.consecutiveFailures >= 0
        ? record.consecutiveFailures
        : 0;

    const clean: StoredSchedule = {
      id,
      ownerUserId: record.ownerUserId,
      channel: target.channel,
      ...(target.threadTs === null ? {} : { threadTs: target.threadTs }),
      sealed: record.sealed,
      spec,
      timezone: record.timezone,
      enabled: record.enabled === true,
      createdAt: record.createdAt,
      nextRunAt: toIsoOrNull(record.nextRunAt),
      consecutiveFailures: failures,
      ...(toIsoOrNull(record.lastRunAt) === null
        ? {}
        : { lastRunAt: toIsoOrNull(record.lastRunAt) as string }),
      ...(status === "ok" ||
      status === "failed" ||
      status === "interrupted" ||
      status === "skipped"
        ? { lastStatus: status }
        : {}),
    };

    const rawPending = record.pending;
    if (typeof rawPending === "object" && rawPending !== null) {
      const pendingRecord = rawPending as Record<string, unknown>;
      if (
        typeof pendingRecord.scheduledFor === "string" &&
        Number.isFinite(Date.parse(pendingRecord.scheduledFor)) &&
        typeof pendingRecord.claimedAt === "string" &&
        Number.isFinite(Date.parse(pendingRecord.claimedAt))
      ) {
        clean.pending = {
          scheduledFor: pendingRecord.scheduledFor,
          claimedAt: pendingRecord.claimedAt,
          ...(typeof pendingRecord.startedAt === "string" &&
          Number.isFinite(Date.parse(pendingRecord.startedAt))
            ? { startedAt: pendingRecord.startedAt }
            : {}),
        };
      }
    }

    // An enabled schedule with no next run would never fire and could never be
    // cleaned up by a run, so park it as finished instead.
    if (clean.enabled && clean.nextRunAt === null) clean.enabled = false;

    return clean;
  }

  private persist(): Promise<void> {
    const payload: SchedulesFile = { version: 1, schedules: this.schedules };
    return writeJsonAtomic(this.filePath, payload);
  }
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

export type RunnerJob = ClaimedJob;

export interface TimerApi {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemTimer: TimerApi = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface SchedulerNotice {
  id: string;
  ownerUserId: string;
  channel: string;
  threadTs: string | null;
  reason: "failures" | "completed";
  failures: number;
}

export interface SchedulerOptions {
  /** Runs one claimed job. Throwing marks the run failed. */
  runner: (job: RunnerJob, signal: AbortSignal) => Promise<void>;
  /** Injectable clock, in epoch milliseconds. */
  now?: () => number;
  /** Injectable timer, so tests can drive long waits without sleeping. */
  timer?: TimerApi;
  log?: (message: string) => void;
  /** Global cap on simultaneous runs (default 2); one per owner always applies. */
  maxConcurrent?: number;
  /** How late a missed run may be before it is skipped instead (default 1h). */
  missedToleranceMs?: number;
  /** Called when a schedule is disabled (3 failures, or a one-off finishing). */
  onDisabled?: (notice: SchedulerNotice) => void;
  /** How long stop() waits for aborted runs before giving up (bounded). */
  stopTimeoutMs?: number;
  /** Hard wall-clock limit for one scheduled run (default 30 minutes). */
  jobTimeoutMs?: number;
  /**
   * Called when a started run was interrupted (crash recovery, shutdown abort
   * or wall-clock timeout) so the owner can be told.
   */
  onInterrupted?: (
    job: ClaimedJob,
    info: { reason: "restart" | "shutdown" | "timeout" },
  ) => void | Promise<void>;
}

const DEFAULT_MAX_CONCURRENT = 2;
/** Hard wall-clock cap for one scheduled run (default 30 minutes). */
export const DEFAULT_SCHEDULED_JOB_TIMEOUT_MS = 30 * 60 * 1000;

/** Wait up to `timeoutMs` for `promise`; null means the timeout fired first. */
async function waitBounded(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<unknown | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface RunningJob {
  promise: Promise<void>;
  controller: AbortController;
  ownerUserId: string;
}

/**
 * Timer-driven executor for `ScheduleStore`.
 *
 * `nextRunAt` plus the persisted pending marker are the source of truth: a job
 * is claimed (its next slot advanced and written) before its prompt runs, and
 * `startedAt` is written immediately before the runner is invoked. All state
 * lives in the store, so a second instance would see the same claims.
 */
export class Scheduler {
  private readonly runner: (job: RunnerJob, signal: AbortSignal) => Promise<void>;
  private readonly now: () => number;
  private readonly timer: TimerApi;
  private readonly log: (message: string) => void;
  private readonly maxConcurrent: number;
  private readonly missedToleranceMs: number;
  private readonly onDisabled: ((notice: SchedulerNotice) => void) | undefined;
  private readonly stopTimeoutMs: number;
  private readonly jobTimeoutMs: number;
  private readonly onInterrupted:
    | ((job: ClaimedJob, info: { reason: "restart" | "shutdown" | "timeout" }) => void | Promise<void>)
    | undefined;

  private handle: unknown = null;
  private readonly running = new Map<string, RunningJob>();
  private readonly ticks = new Set<Promise<void>>();
  private queue: RunnerJob[] = [];
  private stopped = true;
  private started = false;

  constructor(
    private readonly store: ScheduleStore,
    options: SchedulerOptions,
  ) {
    this.runner = options.runner;
    this.now = options.now ?? Date.now;
    this.timer = options.timer ?? systemTimer;
    this.log = options.log ?? (() => undefined);
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.missedToleranceMs = options.missedToleranceMs ?? HOUR_MS;
    this.onDisabled = options.onDisabled;
    this.stopTimeoutMs = Math.max(1, options.stopTimeoutMs ?? SCHEDULER_STOP_TIMEOUT_MS);
    this.jobTimeoutMs = Math.max(1, options.jobTimeoutMs ?? DEFAULT_SCHEDULED_JOB_TIMEOUT_MS);
    this.onInterrupted = options.onInterrupted;
  }

  /**
   * Catch up, then wait for the next due time. Catch-up runs a job missed while
   * the process was down at most once, and only when it is less than the
   * tolerance (an hour) late; anything later is skipped to its next slot.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopped = false;

    // Recover persisted claims first: unstarted claims (including one-offs)
    // are run now; claims that had already started are never repeated and are
    // reported interrupted to their owners.
    const recovered = await this.store.recoverPending(this.now());
    for (const job of recovered.interrupted) {
      this.log(`schedules: run of ${job.id} was interrupted before restart; not repeating`);
      await this.notifyInterrupted(job, "restart");
    }
    for (const job of recovered.unstarted) {
      if (!this.running.has(job.id) && !this.queue.some((queued) => queued.id === job.id)) {
        this.log(`schedules: resuming claimed-but-unstarted run of ${job.id}`);
        this.queue.push(job);
      }
    }
    await this.processDue("startup");
    this.drain();
    this.arm();
  }

  /**
   * Stop arming timers, abort runs already in flight, and wait for them with a
   * bounded timeout so shutdown cannot hang on a runner that ignores abort.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.clearTimer();
    this.queue = [];

    const inflight: Promise<void>[] = [];
    for (const entry of this.running.values()) {
      entry.controller.abort();
      inflight.push(entry.promise);
    }
    inflight.push(...this.ticks);

    if (inflight.length === 0) return;
    const settled = Promise.allSettled(inflight).then(() => true);
    const timedOut = await waitBounded(settled, this.stopTimeoutMs);
    if (timedOut === null) {
      this.log(
        `schedules: stop() timed out after ${this.stopTimeoutMs}ms waiting for aborted runs`,
      );
    }
  }

  /** One scheduling pass, without waiting for the timer. Tests use this. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    await this.processDue("tick");
    this.drain();
    if (this.queue.length === 0) this.arm();
  }

  /** Re-arm after the store changed outside a run (new schedule, resume). */
  refresh(): void {
    this.arm();
  }

  runningCount(): number {
    return this.running.size;
  }

  queuedCount(): number {
    return this.queue.length;
  }

  /**
   * Wait until nothing is running, queued or ticking. Used by `stop()` and by
   * tests that want a deterministic point after a batch of runs.
   */
  async idle(): Promise<void> {
    for (;;) {
      const inflight = [
        ...[...this.running.values()].map((entry) => entry.promise),
        ...this.ticks,
      ];
      if (inflight.length === 0) return;
      await Promise.allSettled(inflight);
    }
  }

  private async processDue(reason: "startup" | "tick"): Promise<void> {
    const now = this.now();

    for (const { id, due } of this.store.due(now)) {
      const late = now - due;
      if (late > this.missedToleranceMs) {
        const minutes = Math.round(late / MINUTE_MS);
        this.log(
          `schedules: skipping ${id}, missed by ${minutes} minutes (${reason}); moving to its next slot`,
        );
        await this.store.advance(id, now);
        continue;
      }
      await this.enqueue(id, now);
    }
  }

  private async enqueue(id: string, now: number): Promise<void> {
    if (this.running.has(id)) return;
    if (this.queue.some((job) => job.id === id)) return;

    // Claiming persists the next slot before the prompt is handed to the runner.
    const job = await this.store.claim(id, now);
    if (job === null) return;
    this.queue.push(job);
  }

  private ownerIsRunning(ownerUserId: string): boolean {
    for (const entry of this.running.values()) {
      if (entry.ownerUserId === ownerUserId) return true;
    }
    return false;
  }

  private drain(): void {
    while (
      !this.stopped &&
      this.queue.length > 0 &&
      this.running.size < this.maxConcurrent
    ) {
      // At most one concurrent scheduled run per owner: skip owners already
      // running, keeping their jobs queued in order.
      const index = this.queue.findIndex(
        (job) =>
          !this.running.has(job.id) &&
          !this.ownerIsRunning(job.ownerUserId),
      );
      if (index === -1) break;
      const [job] = this.queue.splice(index, 1);
      if (job === undefined) break;

      const controller = new AbortController();
      const run = this.runJob(job, controller);
      const entry: RunningJob = {
        promise: run,
        controller,
        ownerUserId: job.ownerUserId,
      };
      this.running.set(job.id, entry);
      const settle = (): void => {
        if (this.running.get(job.id) === entry) this.running.delete(job.id);
        this.drain();
        if (this.queue.length === 0) this.arm();
      };
      void run.then(settle, settle);
    }
  }

  private async notifyInterrupted(
    job: RunnerJob,
    reason: "restart" | "shutdown" | "timeout",
  ): Promise<void> {
    if (!this.onInterrupted) return;
    try {
      await this.onInterrupted(job, { reason });
    } catch (err) {
      this.log(`schedules: could not report interruption of ${job.id}: ${errorMessage(err)}`);
    }
  }

  private async runJob(job: RunnerJob, controller: AbortController): Promise<void> {
    const signal = controller.signal;
    try {
      await this.store.markStarted(job.id, job.scheduledFor);
    } catch (err) {
      this.log(`schedules: could not mark ${job.id} started: ${errorMessage(err)}`);
    }

    let status: "ok" | "failed" | "interrupted" = "ok";
    let failure: unknown = null;
    let settled = false;
    let timedOut = false;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve();
      }, this.jobTimeoutMs);
      timer.unref?.();
    });

    const runnerPromise = Promise.resolve().then(() => this.runner(job, signal));
    const tracked = runnerPromise.then(
      () => {
        settled = true;
      },
      (err: unknown) => {
        settled = true;
        failure = err;
      },
    );
    await Promise.race([tracked, timeoutPromise]);
    if (timer !== undefined) clearTimeout(timer);

    if (timedOut) {
      // A hung run must not hold a scheduler slot forever. Abort it, stop
      // waiting on it, count a failure, and tell the owner it was interrupted.
      void runnerPromise.catch(() => undefined);
      status = "failed";
      this.log(
        `schedules: run of ${job.id} exceeded the ${Math.round(this.jobTimeoutMs / 1000)}s wall-clock limit`,
      );
      void this.notifyInterrupted(job, "timeout");
    } else if (failure !== null) {
      if (signal.aborted && this.stopped) {
        // Shutdown aborted this run: not a task failure, never recorded as ok.
        status = "interrupted";
        this.log(`schedules: run of ${job.id} aborted by shutdown`);
      } else if (signal.aborted) {
        status = "interrupted";
        this.log(`schedules: run of ${job.id} was stopped`);
      } else {
        status = "failed";
        this.log(`schedules: run of ${job.id} failed: ${errorMessage(failure)}`);
      }
    } else if (signal.aborted) {
      // The runner resolved even though its signal was aborted: still stopped,
      // never ok.
      status = "interrupted";
      this.log(`schedules: run of ${job.id} was stopped`);
    }

    if (status === "interrupted" && this.stopped) {
      void this.notifyInterrupted(job, "shutdown");
    }

    let result: { failures: number; disabled: boolean; finished: boolean };
    try {
      result = await this.store.recordResult(job.id, status, this.now());
    } catch (err) {
      this.log(`schedules: could not record the result of ${job.id}: ${errorMessage(err)}`);
      return;
    }

    if (status === "interrupted") return;
    if (!result.disabled) return;
    this.onDisabled?.({
      id: job.id,
      ownerUserId: job.ownerUserId,
      channel: job.channel,
      threadTs: job.threadTs,
      reason: result.finished ? "completed" : "failures",
      failures: result.failures,
    });
  }

  private arm(): void {
    this.clearTimer();
    if (this.stopped || this.queue.length > 0) return;

    const due = this.store.nextDue();
    if (due === null) return;

    const delay = Math.max(0, due - this.now());
    // setTimeout cannot wait longer than ~24.8 days; wake early and re-arm.
    this.handle = this.timer.setTimeout(
      () => this.wake(),
      Math.min(delay, MAX_TIMER_DELAY_MS),
    );
  }

  /** Timer callback: run one pass, tracked so stop()/idle() can wait for it. */
  private wake(): void {
    this.handle = null;
    const tick = this.tick().catch((err: unknown) => {
      this.log(`schedules: scheduling pass failed: ${errorMessage(err)}`);
    });
    this.ticks.add(tick);
    void tick.then(() => this.ticks.delete(tick));
  }

  private clearTimer(): void {
    if (this.handle === null) return;
    this.timer.clearTimeout(this.handle);
    this.handle = null;
  }
}

// ---------------------------------------------------------------------------
// Human-readable description
// ---------------------------------------------------------------------------

function joinWeekdays(days: readonly number[]): string {
  const names = [...new Set(days)]
    .sort((a, b) => a - b)
    .map((day) => WEEKDAY_NAMES[day] ?? `day ${day}`);
  if (names.length === 1) return names[0] as string;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function describeDelay(ms: number): string {
  if (ms <= 0) return "now";
  if (ms < MINUTE_MS) return "in under a minute";
  const totalMinutes = Math.round(ms / MINUTE_MS);
  const days = Math.floor(totalMinutes / (24 * 60));
  const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
  const minutes = totalMinutes % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0 && days === 0) parts.push(`${minutes}m`);
  return `in ${parts.length > 0 ? parts.join(" ") : "under a minute"}`;
}

/** An instant as the schedule's own timezone would print it. */
export function formatInTimezone(instant: Date | string, timeZone: string): string {
  const date = instant instanceof Date ? instant : new Date(instant);
  if (!Number.isFinite(date.getTime())) return String(instant);
  if (!isValidTimezone(timeZone)) return date.toISOString();

  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

/**
 * One line describing what a schedule does, e.g.
 * "Every Monday and Thursday at 09:00 (Europe/London) — next run in 2d 3h".
 *
 * `now` is only used for the "next run in ..." tail.
 */
export function describe(
  schedule: {
    spec: ScheduleSpec;
    timezone: string;
    enabled?: boolean;
    nextRunAt?: string | null;
  },
  now: Date = new Date(),
): string {
  const { spec, timezone } = schedule;

  let text: string;
  if (spec.kind === "once") {
    text = `Once, on ${formatInTimezone(spec.at, timezone)}`;
  } else if (spec.kind === "hourly") {
    text = `Every hour at :${pad(spec.minute)}`;
  } else if (spec.kind === "daily") {
    text = `Every day at ${spec.time}`;
  } else {
    text = `Every ${joinWeekdays(spec.days)} at ${spec.time}`;
  }

  const parts = [`${text} (${timezone})`];

  if (schedule.enabled === false) {
    parts.push("paused");
  } else if (schedule.nextRunAt !== undefined && schedule.nextRunAt !== null) {
    const next = Date.parse(schedule.nextRunAt);
    if (Number.isFinite(next)) {
      parts.push(`next run ${describeDelay(next - now.getTime())}`);
    }
  } else if (schedule.nextRunAt === null) {
    parts.push("finished");
  }

  return parts.join(" · ");
}
