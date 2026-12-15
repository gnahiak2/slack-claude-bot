/**
 * Capacity control for agent runs.
 *
 * Every run that calls Claude (an interactive mention, an auto-participation
 * answer, `!research`, `!fork` and a scheduled task) goes through one queue:
 *
 *  - `MAX_CONCURRENT_RUNS` (default 4) caps runs in flight for the whole bot;
 *  - `MAX_CONCURRENT_RUNS_PER_USER` (default 2) stops one person from taking
 *    every slot;
 *  - the queue is FIFO and skips a head-of-line waiter that cannot start (for
 *    example a user at their own cap) instead of blocking everyone behind it;
 *  - a run that is waiting on a human (an approval card or a clarifying
 *    question) is *paused*. If every slot is held by a paused run, the next
 *    waiter starts anyway (up to a hard ceiling of twice the global cap, and
 *    at most one slot beyond that user's own cap) so a forgotten approval card
 *    cannot deadlock the whole bot, while one person still cannot take every
 *    overflow slot;
 *  - queued work can be cancelled by user (logout) or by owner/thread (Stop),
 *    and the caller is told once that its run is queued.
 *
 * The queue knows nothing about Slack or Claude: it schedules promises.
 */

export const DEFAULT_MAX_CONCURRENT_RUNS = 4;
export const DEFAULT_MAX_CONCURRENT_RUNS_PER_USER = 2;

/** Thrown (as a rejection) when queued work is cancelled before it starts. */
export class RunQueueCancelledError extends Error {
  constructor(readonly reason: "user" | "all" | "signal") {
    super(`Queued run cancelled (${reason}).`);
    this.name = "RunQueueCancelledError";
  }
}

export interface RunQueueOptions {
  maxRuns?: number;
  maxPerUser?: number;
  log?: (message: string) => void;
}

export interface RunQueueEntry<T> {
  /** Thread key (channel:threadTs); used by cancelKey. */
  key: string;
  userId: string;
  /** The work itself. `setPaused` reports approval waits. */
  run: (hooks: { setPaused: (paused: boolean) => void }) => Promise<T>;
  /** Called once when the entry has to wait for a free slot. */
  onQueued?: () => void;
  /** Aborting this removes a queued entry (a running entry is aborted by its run). */
  signal?: AbortSignal;
}

interface Waiter<T> {
  key: string;
  userId: string;
  run: RunQueueEntry<T>["run"];
  onQueued?: () => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  notified: boolean;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

interface ActiveSlot {
  key: string;
  userId: string;
  paused: boolean;
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  return rounded >= 1 ? rounded : fallback;
}

/** Parse a concurrency setting; invalid values fall back to the default. */
export function parseConcurrency(raw: string | undefined, fallback: number): number {
  const value = Number.parseInt((raw ?? "").trim(), 10);
  if (!Number.isFinite(value) || value < 1) return fallback;
  return Math.min(value, 64);
}

export class RunQueue {
  private readonly maxRuns: number;
  private readonly maxPerUser: number;
  private readonly log: (message: string) => void;
  private readonly waiters: Waiter<unknown>[] = [];
  private readonly active: ActiveSlot[] = [];
  private admitting = false;

  constructor(options: RunQueueOptions = {}) {
    this.maxRuns = positiveInt(options.maxRuns, DEFAULT_MAX_CONCURRENT_RUNS);
    this.maxPerUser = positiveInt(
      options.maxPerUser,
      DEFAULT_MAX_CONCURRENT_RUNS_PER_USER,
    );
    this.log = options.log ?? (() => undefined);
  }

  get activeCount(): number {
    return this.active.length;
  }

  get queuedCount(): number {
    return this.waiters.length;
  }

  get pausedCount(): number {
    return this.active.filter((slot) => slot.paused).length;
  }

  /** Run `entry.run` as soon as a slot is free (immediately when one is). */
  enqueue<T>(entry: RunQueueEntry<T>): Promise<T> {
    if (entry.signal?.aborted) {
      return Promise.reject(new RunQueueCancelledError("signal"));
    }

    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });

    const waiter: Waiter<unknown> = {
      key: entry.key,
      userId: entry.userId,
      run: entry.run,
      notified: false,
      resolve,
      reject,
      ...(entry.onQueued ? { onQueued: entry.onQueued } : {}),
      ...(entry.signal ? { signal: entry.signal } : {}),
    };
    if (entry.signal) {
      waiter.onAbort = () => this.cancel(waiter, "signal");
      entry.signal.addEventListener("abort", waiter.onAbort, { once: true });
    }

    this.waiters.push(waiter);
    this.admit();
    if (this.waiters.includes(waiter)) this.notifyQueued(waiter);
    return promise as Promise<T>;
  }

  private notifyQueued(waiter: Waiter<unknown>): void {
    if (waiter.notified) return;
    waiter.notified = true;
    try {
      waiter.onQueued?.();
    } catch (err) {
      this.log(
        `queued notice failed for ${waiter.key}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Remove queued work for one user (logout). Returns how many were removed. */
  cancelUser(userId: string): number {
    let cancelled = 0;
    for (const waiter of [...this.waiters]) {
      if (waiter.userId !== userId) continue;
      if (this.cancel(waiter, "user")) cancelled += 1;
    }
    return cancelled;
  }

  /** Remove every queued entry (shutdown). Returns how many were removed. */
  cancelAll(): number {
    let cancelled = 0;
    for (const waiter of [...this.waiters]) {
      if (this.cancel(waiter, "all")) cancelled += 1;
    }
    return cancelled;
  }

  /** Remove queued work for one thread key. Returns how many were removed. */
  cancelKey(key: string): number {
    let cancelled = 0;
    for (const waiter of [...this.waiters]) {
      if (waiter.key !== key) continue;
      if (this.cancel(waiter, "user")) cancelled += 1;
    }
    return cancelled;
  }

  private cancel(waiter: Waiter<unknown>, reason: "user" | "all" | "signal"): boolean {
    const index = this.waiters.indexOf(waiter);
    if (index === -1) return false;
    this.waiters.splice(index, 1);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.onAbort = undefined;
    }
    waiter.reject(new RunQueueCancelledError(reason));
    this.admit();
    return true;
  }

  /** True when this waiter may start now (global + per-user capacity). */
  private canStart(userId: string): boolean {
    const mine = this.active.filter((slot) => slot.userId === userId).length;

    if (this.active.length < this.maxRuns) {
      return mine < this.maxPerUser;
    }

    // Deadlock guard: every slot is held by a run parked on a human. Admit the
    // next waiter anyway, up to a hard global ceiling. A per-user bound still
    // applies, or one person could park their way into every overflow slot;
    // when *all* of that user's own runs are paused they may take exactly one
    // slot beyond their normal cap, so their queued work is not blocked behind
    // their own unanswered cards.
    const allPaused = this.active.every((slot) => slot.paused);
    if (!allPaused || this.active.length >= this.maxRuns * 2) return false;

    const ownSlots = this.active.filter((slot) => slot.userId === userId);
    const ownAllPaused =
      ownSlots.length > 0 && ownSlots.every((slot) => slot.paused);
    const perUserCeiling = ownAllPaused ? this.maxPerUser + 1 : this.maxPerUser;
    return mine < perUserCeiling;
  }

  private admit(): void {
    if (this.admitting) return;
    this.admitting = true;
    try {
      for (;;) {
        const index = this.waiters.findIndex((waiter) =>
          this.canStart(waiter.userId),
        );
        if (index === -1) return;
        const waiter = this.waiters.splice(index, 1)[0] as Waiter<unknown>;
        this.start(waiter);
      }
    } finally {
      this.admitting = false;
    }
  }

  private start(waiter: Waiter<unknown>): void {
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.onAbort = undefined;
    }
    const slot: ActiveSlot = {
      key: waiter.key,
      userId: waiter.userId,
      paused: false,
    };
    this.active.push(slot);

    const hooks = {
      setPaused: (paused: boolean): void => {
        if (slot.paused === paused) return;
        slot.paused = paused;
        // Both transitions change whether the deadlock guard may admit work:
        // pausing can open overflow capacity, and resuming can close it. The
        // first paused run used to leave queued work stuck until something
        // else happened to call admit().
        this.admit();
      },
    };

    void Promise.resolve()
      .then(() => waiter.run(hooks))
      .then(
        (value) => {
          waiter.resolve(value);
        },
        (error: unknown) => {
          waiter.reject(error);
        },
      )
      .finally(() => {
        const at = this.active.indexOf(slot);
        if (at !== -1) this.active.splice(at, 1);
        this.admit();
      });
  }

}
