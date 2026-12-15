/**
 * A wall-clock limit that can be paused while a run waits for a human.
 *
 * Interactive runs are limited to a configurable wall-clock duration (default
 * 60 minutes), but time spent waiting on an approval or clarifying-question
 * card is not counted. A scheduled run's hard wall-clock limit (default 30
 * minutes) is enforced by the scheduler; this helper is used for both limits
 * where a run-level abort is appropriate.
 */

export const DEFAULT_INTERACTIVE_TIMEOUT_MS = 60 * 60 * 1000;
export const DEFAULT_SCHEDULED_TIMEOUT_MS = 30 * 60 * 1000;
/**
 * Total time one run may spend paused for human approvals and clarifying
 * questions. Pausing keeps a stuck approval from consuming the wall-clock
 * budget, but an unattended run must not stay parked forever: after 30 minutes
 * of accumulated pause the run is aborted.
 */
export const DEFAULT_MAX_PAUSED_MS = 30 * 60 * 1000;

export interface DeadlineTimer {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemTimer: DeadlineTimer = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export class Deadline {
  private remainingMs: number;
  private activeSince: number | null = null;
  private handle: unknown = null;
  private pausedFlag = false;
  private firedFlag = false;
  private cancelledFlag = false;
  private readonly limitMs: number;
  private readonly maxPausedMs: number;
  private readonly onTimeout: () => void;
  private readonly now: () => number;
  private readonly timer: DeadlineTimer;
  private pausedSince: number | null = null;
  private pausedMs = 0;
  private pauseHandle: unknown = null;

  constructor(
    limitMs: number,
    onTimeout: () => void,
    options: {
      now?: () => number;
      timer?: DeadlineTimer;
      /** Cap on accumulated paused time (default 30 minutes). */
      maxPausedMs?: number;
    } = {},
  ) {
    this.limitMs = Math.max(1, Math.floor(limitMs));
    this.remainingMs = this.limitMs;
    this.onTimeout = onTimeout;
    this.now = options.now ?? Date.now;
    this.timer = options.timer ?? systemTimer;
    this.maxPausedMs = Math.max(1, Math.floor(options.maxPausedMs ?? DEFAULT_MAX_PAUSED_MS));
  }

  get paused(): boolean {
    return this.pausedFlag;
  }

  get fired(): boolean {
    return this.firedFlag;
  }

  /** Accumulated paused time (including the current pause). */
  get pausedTotalMs(): number {
    const current =
      this.pausedSince === null ? 0 : Math.max(0, this.now() - this.pausedSince);
    return this.pausedMs + current;
  }

  /** Start counting active time. Calling twice is harmless. */
  start(): void {
    if (this.cancelledFlag || this.firedFlag) return;
    this.pausedFlag = false;
    if (this.activeSince === null) this.activeSince = this.now();
    this.arm();
  }

  /** Pause/resume counting (e.g. while an approval card is pending). */
  setPaused(paused: boolean): void {
    if (this.cancelledFlag || this.firedFlag || this.pausedFlag === paused) return;
    const now = this.now();
    if (paused) {
      if (this.activeSince !== null) {
        this.remainingMs = Math.max(0, this.remainingMs - (now - this.activeSince));
        this.activeSince = null;
      }
      this.disarm();
      this.pausedFlag = true;
      this.pausedSince = now;
      this.armPauseCap();
    } else {
      // Only resume if the deadline had started; approval waits before start
      // simply leave the budget untouched.
      if (this.activeSince === null && this.handle === null && this.remainingMs < this.limitMs) {
        this.activeSince = now;
      } else if (this.activeSince === null) {
        this.activeSince = now;
      }
      if (this.pausedSince !== null) {
        this.pausedMs += Math.max(0, now - this.pausedSince);
        this.pausedSince = null;
      }
      this.disarmPauseCap();
      this.pausedFlag = false;
      this.arm();
    }
  }

  cancel(): void {
    this.cancelledFlag = true;
    this.disarm();
    this.disarmPauseCap();
  }

  /**
   * A run must not stay parked for an approval forever: when the accumulated
   * paused time reaches the cap, the run is aborted exactly like a wall-clock
   * timeout.
   */
  private armPauseCap(): void {
    this.disarmPauseCap();
    if (this.cancelledFlag || this.firedFlag) return;
    const remaining = this.maxPausedMs - this.pausedMs;
    if (remaining <= 0) {
      this.fire();
      return;
    }
    this.pauseHandle = this.timer.setTimeout(() => {
      this.pauseHandle = null;
      if (this.cancelledFlag || this.firedFlag || !this.pausedFlag) return;
      this.fire();
    }, remaining);
    (this.pauseHandle as { unref?: () => void } | null)?.unref?.();
  }

  private disarmPauseCap(): void {
    if (this.pauseHandle === null) return;
    this.timer.clearTimeout(this.pauseHandle);
    this.pauseHandle = null;
  }

  private arm(): void {
    if (this.cancelledFlag || this.firedFlag || this.pausedFlag) return;
    if (this.activeSince === null) this.activeSince = this.now();
    this.disarm();
    if (this.remainingMs <= 0) {
      this.fire();
      return;
    }
    this.handle = this.timer.setTimeout(() => {
      this.handle = null;
      if (this.cancelledFlag || this.firedFlag || this.pausedFlag) return;
      if (this.activeSince !== null) {
        this.remainingMs = Math.max(0, this.remainingMs - (this.now() - this.activeSince));
        this.activeSince = null;
      }
      this.fire();
    }, this.remainingMs);
    (this.handle as { unref?: () => void } | null)?.unref?.();
  }

  private fire(): void {
    if (this.firedFlag || this.cancelledFlag) return;
    this.firedFlag = true;
    this.disarm();
    this.disarmPauseCap();
    this.onTimeout();
  }

  private disarm(): void {
    if (this.handle === null) return;
    this.timer.clearTimeout(this.handle);
    this.handle = null;
  }
}

/** Parse a positive minutes setting, falling back when unset/invalid. */
export function parseTimeoutMinutes(
  raw: string | undefined,
  fallbackMs: number,
): number {
  const value = Number.parseFloat((raw ?? "").trim());
  if (!Number.isFinite(value) || value <= 0) return fallbackMs;
  return Math.max(1, Math.round(value * 60_000));
}
