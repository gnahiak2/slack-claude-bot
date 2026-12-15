import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  CoalescingThrottle,
  type Clock,
  rateLimitDelayMs,
} from "../src/throttle.ts";

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
}

class FakeClock implements Clock {
  time = 0;
  private nextId = 1;
  private timers: FakeTimer[] = [];

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.timers.push({ id, at: this.time + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle);
  }

  async advance(ms: number): Promise<void> {
    this.time += ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= this.time)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      due.fn();
      await drain();
    }
  }

  get pendingTimers(): number {
    return this.timers.length;
  }
}

async function drain(): Promise<void> {
  for (let i = 0; i < 3; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test("throttle: rapid schedules coalesce into one run with the latest state", async () => {
  const clock = new FakeClock();
  let state = "";
  const seen: string[] = [];

  const throttle = new CoalescingThrottle(
    async () => {
      seen.push(state);
    },
    { minIntervalMs: 100, clock },
  );

  throttle.schedule();
  await clock.advance(0);
  assert.deepEqual(seen, [""]);

  state = "one";
  throttle.schedule();
  state = "two";
  throttle.schedule();
  state = "three";
  throttle.schedule();

  await clock.advance(99);
  assert.deepEqual(seen, [""]);

  await clock.advance(1);
  assert.deepEqual(seen, ["", "three"]);
  assert.equal(clock.pendingTimers, 0);
});

test("throttle: respects the minimum interval between runs", async () => {
  const clock = new FakeClock();
  let runs = 0;
  const throttle = new CoalescingThrottle(
    async () => {
      runs += 1;
    },
    { minIntervalMs: 1_500, clock },
  );

  throttle.schedule();
  await clock.advance(0);
  assert.equal(runs, 1);

  throttle.schedule();
  await clock.advance(1_000);
  assert.equal(runs, 1);
  await clock.advance(500);
  assert.equal(runs, 2);
});

test("throttle: a 429 retry_after postpones the retry and then succeeds", async () => {
  const clock = new FakeClock();
  let calls = 0;

  const throttle = new CoalescingThrottle(
    async () => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("ratelimited"), {
          code: "slack_webapi_rate_limited_error",
          retryAfter: 1,
        });
      }
    },
    { minIntervalMs: 100, clock },
  );

  throttle.schedule();
  await clock.advance(0);
  assert.equal(calls, 1);

  await clock.advance(999);
  assert.equal(calls, 1);

  await clock.advance(1);
  assert.equal(calls, 2);
});

test("throttle: non-rate-limit errors go to the error handler and do not loop", async () => {
  const clock = new FakeClock();
  const errors: unknown[] = [];
  let calls = 0;

  const throttle = new CoalescingThrottle(
    async () => {
      calls += 1;
      throw new Error("boom");
    },
    { minIntervalMs: 100, clock, onError: (error) => errors.push(error) },
  );

  throttle.schedule();
  await clock.advance(5_000);

  assert.equal(calls, 1);
  assert.equal(errors.length, 1);
  assert.equal(clock.pendingTimers, 0);
});

test("throttle: flush runs pending work now", async () => {
  const clock = new FakeClock();
  let runs = 0;
  const throttle = new CoalescingThrottle(
    async () => {
      runs += 1;
    },
    { minIntervalMs: 10_000, clock },
  );

  throttle.schedule();
  await throttle.flush();

  assert.equal(runs, 1);
  assert.equal(clock.pendingTimers, 0);
});

test("throttle: rateLimitDelayMs understands SDK, platform and HTTP 429 errors", () => {
  assert.equal(
    rateLimitDelayMs({ code: "slack_webapi_rate_limited_error", retryAfter: 2 }),
    2_000,
  );
  assert.equal(rateLimitDelayMs({ data: { error: "ratelimited" }, retryAfter: 3 }), 3_000);
  assert.equal(rateLimitDelayMs({ statusCode: 429, headers: { "retry-after": "4" } }), 4_000);
  assert.equal(rateLimitDelayMs({ statusCode: 429 }), 1_000);
  assert.equal(rateLimitDelayMs(new Error("nope")), null);
  assert.equal(rateLimitDelayMs(null), null);
});
