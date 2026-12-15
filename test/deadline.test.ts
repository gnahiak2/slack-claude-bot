import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  Deadline,
  DEFAULT_INTERACTIVE_TIMEOUT_MS,
  DEFAULT_SCHEDULED_TIMEOUT_MS,
  parseTimeoutMinutes,
  type DeadlineTimer,
} from "../src/deadline.ts";
import { ApprovalRegistry } from "../src/approvals.ts";

class FakeTimer implements DeadlineTimer {
  private next = 0;
  private readonly timers = new Map<number, () => void>();
  setTimeout(callback: () => void): unknown {
    this.next += 1;
    this.timers.set(this.next, callback);
    return this.next;
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(Number(handle));
  }
  count(): number {
    return this.timers.size;
  }
  fire(): void {
    const callbacks = [...this.timers.values()];
    this.timers.clear();
    for (const callback of callbacks) callback();
  }
}

test("deadline: fires after the active time, and paused time does not count", () => {
  let now = 0;
  let fired = 0;
  const timer = new FakeTimer();
  const deadline = new Deadline(1_000, () => {
    fired += 1;
  }, { now: () => now, timer });

  deadline.start();
  assert.equal(timer.count(), 1);

  // Waiting on an approval clears the wall-clock timer and does not consume
  // the budget. Only the pause cap stays armed (it bounds how long a run may
  // stay parked on a human).
  deadline.setPaused(true);
  now += 20_000;
  assert.equal(timer.count(), 1);
  assert.equal(fired, 0);
  assert.equal(deadline.pausedTotalMs, 20_000);

  deadline.setPaused(false);
  assert.equal(timer.count(), 1);
  now += 1_000;
  timer.fire();
  assert.equal(fired, 1);
  assert.equal(deadline.fired, true);
});

test("deadline: total paused time is capped per run so an approval cannot park it forever", () => {
  let now = 0;
  let fired = 0;
  const timer = new FakeTimer();
  const deadline = new Deadline(60_000, () => {
    fired += 1;
  }, { now: () => now, timer, maxPausedMs: 30 * 60_000 });

  deadline.start();
  // Two approval waits that add up past the cap: the second pause arms a timer
  // for the remaining pause budget, and firing it aborts the run.
  deadline.setPaused(true);
  now += 20 * 60_000;
  deadline.setPaused(false);
  assert.equal(fired, 0);
  assert.equal(deadline.pausedTotalMs, 20 * 60_000);

  deadline.setPaused(true);
  assert.equal(fired, 0);
  now += 10 * 60_000;
  timer.fire();
  assert.equal(fired, 1);
  assert.equal(deadline.fired, true);
});

test("deadline: parseTimeoutMinutes accepts positive minutes and falls back otherwise", () => {
  assert.equal(parseTimeoutMinutes("30", 1), 30 * 60_000);
  assert.equal(parseTimeoutMinutes("0.5", 1), 30_000);
  assert.equal(parseTimeoutMinutes("nope", 1234), 1234);
  assert.equal(parseTimeoutMinutes("-3", 1234), 1234);
  assert.equal(DEFAULT_INTERACTIVE_TIMEOUT_MS, 60 * 60 * 1000);
  assert.equal(DEFAULT_SCHEDULED_TIMEOUT_MS, 30 * 60 * 1000);
});

test("approval watches pause and resume a deadline for exactly the pending window", async () => {
  const approvals = new ApprovalRegistry({ idFactory: () => "wait" });
  const signal = new AbortController().signal;
  let paused = false;
  const unsubscribe = approvals.watch(signal, (count) => {
    paused = count > 0;
  });
  const request = approvals.create({ userId: "U1", channel: "C1", threadTs: "1.0", signal });
  assert.equal(paused, true);
  assert.equal(approvals.decide("wait", "U1", "approve"), "approved");
  await request.outcome;
  assert.equal(paused, false);
  unsubscribe();
});
