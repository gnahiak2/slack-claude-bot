/**
 * A coalescing throttle for Slack edits.
 *
 * Slack rate-limits chat.update / chat.appendStream. Events arrive faster than
 * Slack should be edited, so callers `schedule()` on every change and the
 * throttle runs the task at most once per interval, always with the latest
 * state (the task reads current state; it is not queued per event).
 *
 * 429s (`retry_after`) are honoured by postponing the next run; the task is
 * idempotent, so retrying it just re-renders the current state.
 */

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Extract Slack's retry delay from an error, in milliseconds.
 *
 * @slack/web-api throws WebAPIRateLimitedError with `code` and `retryAfter`
 * (seconds). HTTP 429s carry a `retry-after` header instead.
 */
export function rateLimitDelayMs(error: unknown): number | null {
  if (error === null || typeof error !== "object") return null;
  const candidate = error as {
    code?: unknown;
    retryAfter?: unknown;
    statusCode?: unknown;
    headers?: Record<string, unknown>;
    data?: { error?: unknown };
  };

  if (
    candidate.code === "slack_webapi_rate_limited_error" &&
    typeof candidate.retryAfter === "number"
  ) {
    return Math.max(0, candidate.retryAfter * 1000);
  }

  if (candidate.data?.error === "ratelimited" && typeof candidate.retryAfter === "number") {
    return Math.max(0, candidate.retryAfter * 1000);
  }

  if (candidate.statusCode === 429 || candidate.data?.error === "ratelimited") {
    const header = candidate.headers?.["retry-after"];
    const seconds = typeof header === "string" ? Number(header) : typeof header === "number" ? header : NaN;
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    // No usable header: a short fixed backoff still beats dropping the edit.
    return 1000;
  }

  return null;
}

export interface ThrottleOptions {
  minIntervalMs: number;
  clock?: Clock;
  onError?: (error: unknown) => void;
}

export class CoalescingThrottle {
  private readonly clock: Clock;
  private pending = false;
  private timer: unknown = null;
  private lastStart = Number.NEGATIVE_INFINITY;
  private blockedUntil = Number.NEGATIVE_INFINITY;
  private runningPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(
    private readonly task: () => Promise<void>,
    private readonly options: ThrottleOptions,
  ) {
    this.clock = options.clock ?? systemClock;
  }

  /** Request a run with the current state. Coalesces with anything pending. */
  schedule(): void {
    if (this.disposed) return;
    this.pending = true;
    this.arm();
  }

  /** Run any pending update now and wait for it. Used before finalizing. */
  async flush(): Promise<void> {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }

    // At most a few passes: the second pass catches a rate-limit requeue. A
    // permanently failing task must not spin here forever.
    for (let pass = 0; pass < 3; pass += 1) {
      while (this.runningPromise) {
        await this.runningPromise;
      }
      if (!this.pending) break;
      await this.run();
    }

    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending = false;
  }

  dispose(): void {
    this.disposed = true;
    this.pending = false;
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private arm(): void {
    if (this.disposed || this.runningPromise || this.timer !== null || !this.pending) {
      return;
    }
    const due = Math.max(
      this.lastStart + this.options.minIntervalMs,
      this.blockedUntil,
    );
    const delay = Math.max(0, due - this.clock.now());
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      void this.run();
    }, delay);
  }

  private run(): Promise<void> {
    if (this.runningPromise) return this.runningPromise;
    if (!this.pending) return Promise.resolve();

    this.pending = false;
    this.lastStart = this.clock.now();

    this.runningPromise = (async () => {
      try {
        await this.task();
      } catch (error) {
        const delay = rateLimitDelayMs(error);
        if (delay !== null) {
          this.blockedUntil = Math.max(this.blockedUntil, this.clock.now() + delay);
          this.pending = true;
        } else {
          this.options.onError?.(error);
        }
      } finally {
        this.runningPromise = null;
        this.arm();
      }
    })();

    return this.runningPromise;
  }
}
