import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { parseKeysFile, type KeyRing } from "../src/keys.ts";
import {
  MAX_SCHEDULES_PER_USER,
  MAX_TIMER_DELAY_MS,
  ScheduleError,
  ScheduleStore,
  Scheduler,
  describe,
  isValidTimezone,
  nextRun,
  validateSpec,
  type CreateScheduleInput,
  type RunnerJob,
  type Schedule,
  type ScheduleSpec,
  type SchedulerNotice,
  type TimerApi,
} from "../src/schedules.ts";
import { hexKey } from "./helpers.ts";

const NY = "America/New_York";
const LONDON = "Europe/London";

function ringOf(...ids: string[]): KeyRing {
  return parseKeysFile(
    ids.map((id) => `${id}:${hexKey(Number(id.replace(/\D/g, "")))}`).join("\n"),
  );
}

async function tempFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "scb-schedules-"));
  return path.join(dir, "schedules.json");
}

interface ManualClock {
  now: () => number;
  set: (iso: string) => void;
  advance: (ms: number) => void;
}

function manualClock(start = "2026-01-01T00:00:00Z"): ManualClock {
  let current = Date.parse(start);
  return {
    now: () => current,
    set: (iso) => {
      current = Date.parse(iso);
    },
    advance: (ms) => {
      current += ms;
    },
  };
}

interface ManualTimer {
  api: TimerApi;
  count: () => number;
  /** Every delay handed to setTimeout, in order. */
  delays: number[];
  /** Invoke the single armed timer (if any) as if it had fired. */
  fire: () => void;
}

function manualTimer(now: () => number): ManualTimer {
  let nextHandle = 0;
  const timers = new Map<number, { due: number; run: () => void }>();
  const delays: number[] = [];

  return {
    api: {
      setTimeout(run: () => void, ms: number): unknown {
        nextHandle += 1;
        timers.set(nextHandle, { due: now() + ms, run });
        delays.push(ms);
        return nextHandle;
      },
      clearTimeout(handle: unknown): void {
        timers.delete(handle as number);
      },
    },
    count: () => timers.size,
    delays,
    fire: () => {
      const armed = [...timers.entries()];
      for (const [handle, timer] of armed) {
        timers.delete(handle);
        timer.run();
      }
    },
  };
}

/**
 * Wait for an observable condition, with a real (small) sleep. Used where a run
 * has to finish through real fs I/O, so the loop keeps making progress.
 */
async function waitFor(
  condition: () => boolean,
  what: string,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

interface Harness {
  file: string;
  ring: KeyRing;
  clock: ManualClock;
  timer: ManualTimer;
  store: ScheduleStore;
  logs: string[];
}

async function harness(start?: string): Promise<Harness> {
  const file = await tempFile();
  const ring = ringOf("k1");
  const clock = manualClock(start);
  const timer = manualTimer(clock.now);
  const logs: string[] = [];
  const store = new ScheduleStore(file, ring, {
    now: clock.now,
    log: (message) => logs.push(message),
  });
  await store.init();
  return { file, ring, clock, timer, store, logs };
}

async function reopen(h: Harness, ring: KeyRing = h.ring): Promise<ScheduleStore> {
  const store = new ScheduleStore(h.file, ring, {
    now: h.clock.now,
    log: (message) => h.logs.push(message),
  });
  await store.init();
  return store;
}

function input(overrides: Partial<CreateScheduleInput> = {}): CreateScheduleInput {
  return {
    ownerUserId: "U1",
    channel: "C1",
    prompt: "summarise #standup",
    spec: { kind: "daily", time: "09:00" },
    timezone: "UTC",
    ...overrides,
  };
}

function errorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return err instanceof ScheduleError ? err.code : "not-a-schedule-error";
  }
  return "no-error";
}

interface StoredShape {
  sealed: string;
  enabled: boolean;
  nextRunAt: string | null;
}

interface FileShape {
  version: number;
  schedules: Record<string, StoredShape>;
}

async function readStored(file: string): Promise<FileShape> {
  return JSON.parse(await fs.readFile(file, "utf8")) as FileShape;
}

async function writeStored(file: string, data: FileShape): Promise<void> {
  await fs.writeFile(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function iso(date: Date | null): string | null {
  return date === null ? null : date.toISOString();
}

// ---------------------------------------------------------------------------
// Spec validation
// ---------------------------------------------------------------------------

test("validateSpec: one-offs, hourly, daily and weekly rules", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");

  assert.equal(
    errorCode(() => validateSpec({ kind: "once", at: "2026-01-01T00:00:30Z" }, { now })),
    "spec-too-soon",
    "30 seconds is below the one minute minimum for a one-off",
  );
  assert.equal(
    errorCode(() => validateSpec({ kind: "once", at: "2025-12-31T23:00:00Z" }, { now })),
    "spec-too-soon",
  );
  // The old one-hour minimum only applies to repeating rules; a one-off ten
  // minutes ahead is fine, and exactly one minute ahead is the boundary.
  validateSpec({ kind: "once", at: "2026-01-01T00:10:00Z" }, { now });
  validateSpec({ kind: "once", at: "2026-01-01T00:01:00Z" }, { now });
  assert.equal(
    errorCode(() => validateSpec({ kind: "once", at: "tomorrow" }, { now })),
    "invalid-spec",
  );
  assert.equal(errorCode(() => validateSpec({ kind: "hourly", minute: 60 })), "invalid-spec");
  assert.equal(errorCode(() => validateSpec({ kind: "hourly", minute: 1.5 })), "invalid-spec");
  assert.equal(errorCode(() => validateSpec({ kind: "daily", time: "9:00" })), "invalid-spec");
  assert.equal(errorCode(() => validateSpec({ kind: "daily", time: "24:00" })), "invalid-spec");
  assert.equal(
    errorCode(() => validateSpec({ kind: "weekly", days: [], time: "09:00" })),
    "invalid-spec",
  );
  assert.equal(
    errorCode(() => validateSpec({ kind: "weekly", days: [1, 1], time: "09:00" })),
    "invalid-spec",
  );
  assert.equal(
    errorCode(() => validateSpec({ kind: "weekly", days: [7], time: "09:00" })),
    "invalid-spec",
  );
  assert.equal(
    errorCode(() => validateSpec({ kind: "cron", expr: "* * * * *" })),
    "invalid-spec",
    "raw cron is not a repeat rule",
  );

  validateSpec({ kind: "once", at: "2026-01-02T00:00:00Z" }, { now });
  validateSpec({ kind: "hourly", minute: 0 });
  validateSpec({ kind: "daily", time: "00:00" });
  validateSpec({ kind: "weekly", days: [0, 6], time: "23:59" });
});

test("isValidTimezone: real IANA zones only", () => {
  assert.equal(isValidTimezone("Europe/London"), true);
  assert.equal(isValidTimezone("UTC"), true);
  assert.equal(isValidTimezone("America/Argentina/Buenos_Aires"), true);
  assert.equal(isValidTimezone("Mars/Base"), false);
  assert.equal(isValidTimezone(""), false);
  assert.equal(isValidTimezone("+05:00"), false);
  assert.equal(isValidTimezone(undefined), false);
});

// ---------------------------------------------------------------------------
// nextRun across DST
// ---------------------------------------------------------------------------

test("nextRun: daily local time, and the minimum one-hour cadence", () => {
  assert.equal(
    iso(nextRun({ kind: "daily", time: "09:00" }, LONDON, new Date("2026-06-01T00:00:00Z"))),
    "2026-06-01T08:00:00.000Z",
    "09:00 BST is 08:00Z",
  );
  assert.equal(
    iso(nextRun({ kind: "daily", time: "09:00" }, LONDON, new Date("2026-12-20T00:00:00Z"))),
    "2026-12-20T09:00:00.000Z",
    "09:00 GMT is 09:00Z",
  );
  assert.equal(
    iso(nextRun({ kind: "daily", time: "00:00" }, "UTC", new Date("2026-06-01T23:59:30Z"))),
    "2026-06-02T00:00:00.000Z",
    "strictly after the starting point",
  );
  assert.equal(
    iso(nextRun({ kind: "hourly", minute: 15 }, "UTC", new Date("2026-06-01T00:20:00Z"))),
    "2026-06-01T01:15:00.000Z",
  );
});

test("nextRun: spring forward, a time in the skipped hour runs at the next valid time", () => {
  // US DST starts 2026-03-08 at 02:00 local; 02:30 never happens.
  assert.equal(
    iso(nextRun({ kind: "daily", time: "02:30" }, NY, new Date("2026-03-07T12:00:00Z"))),
    "2026-03-08T07:00:00.000Z",
    "03:00 EDT: the moment the clock jumps over 02:30",
  );
  assert.equal(
    iso(nextRun({ kind: "weekly", days: [0], time: "02:30" }, NY, new Date("2026-03-01T08:00:00Z"))),
    "2026-03-08T07:00:00.000Z",
    "same rule for a weekly schedule",
  );
  assert.equal(
    iso(nextRun({ kind: "daily", time: "02:15" }, "Australia/Lord_Howe", new Date("2026-10-03T12:00:00Z"))),
    "2026-10-03T15:30:00.000Z",
    "a 30-minute DST shift resolves to 02:30 local",
  );

  // An hourly job simply does not run the hour that does not exist.
  assert.equal(
    iso(nextRun({ kind: "hourly", minute: 30 }, NY, new Date("2026-03-08T06:31:00Z"))),
    "2026-03-08T07:30:00.000Z",
  );
});

test("nextRun: fall back, a repeated hour runs once", () => {
  // US DST ends 2026-11-01 at 02:00 local; 01:30 happens twice.
  assert.equal(
    iso(nextRun({ kind: "daily", time: "01:30" }, NY, new Date("2026-10-31T12:00:00Z"))),
    "2026-11-01T05:30:00.000Z",
    "first occurrence: 01:30 EDT",
  );
  assert.equal(
    iso(nextRun({ kind: "daily", time: "01:30" }, NY, new Date("2026-11-01T05:30:00Z"))),
    "2026-11-02T06:30:00.000Z",
    "the second 01:30 on the same date is not used again",
  );
  assert.equal(
    iso(nextRun({ kind: "weekly", days: [0], time: "01:30" }, NY, new Date("2026-11-01T05:30:01Z"))),
    "2026-11-08T06:30:00.000Z",
    "next Sunday, 01:30 EST",
  );

  // Two real hours pass, so an hourly job does run both.
  assert.equal(
    iso(nextRun({ kind: "hourly", minute: 30 }, NY, new Date("2026-11-01T05:30:01Z"))),
    "2026-11-01T06:30:00.000Z",
    "01:30 EST",
  );
});

test("nextRun: weekly day selection and one-offs", () => {
  // 2026-12-15 is a Tuesday; the next Monday is the 21st.
  assert.equal(
    iso(nextRun({ kind: "weekly", days: [1], time: "09:00" }, LONDON, new Date("2026-12-15T00:00:00Z"))),
    "2026-12-21T09:00:00.000Z",
  );
  assert.equal(
    iso(nextRun({ kind: "weekly", days: [0, 1, 2, 3, 4, 5, 6], time: "00:00" }, "UTC", new Date("2026-06-01T23:59:30Z"))),
    "2026-06-02T00:00:00.000Z",
  );
  assert.equal(
    iso(nextRun({ kind: "once", at: "2026-08-01T00:00:00Z" }, "UTC", new Date("2026-07-01T00:00:00Z"))),
    "2026-08-01T00:00:00.000Z",
  );
  assert.equal(
    nextRun({ kind: "once", at: "2026-06-01T00:00:00Z" }, "UTC", new Date("2026-07-01T00:00:00Z")),
    null,
    "a one-off that has passed has no next run",
  );
  assert.throws(
    () => nextRun({ kind: "daily", time: "09:00" }, "Nowhere/Here", new Date()),
    (err: ScheduleError) => err.code === "invalid-timezone",
  );
});

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

test("ScheduleStore: create, persist, and list only your own schedules", async () => {
  const h = await harness();
  const created = await h.store.create(
    input({ threadTs: "1700000000.000100", spec: { kind: "daily", time: "09:00" } }),
  );

  assert.equal(created.nextRunAt, "2026-01-01T09:00:00.000Z");
  assert.equal(created.enabled, true);
  assert.equal(created.consecutiveFailures, 0);
  assert.equal(created.threadTs, "1700000000.000100");
  assert.equal(created.prompt, "summarise #standup");

  await h.store.create(input({ ownerUserId: "U2", prompt: "theirs" }));
  assert.equal(h.store.countForUser("U1"), 1);
  assert.equal(h.store.countForUser("U2"), 1);
  assert.equal(h.store.countForUser("U3"), 0);

  assert.equal((await fs.stat(h.file)).mode & 0o777, 0o600);

  const reader = await reopen(h);
  const mine = await reader.listForUser("U1");
  assert.equal(mine.length, 1);
  assert.equal(mine[0]?.prompt, "summarise #standup");
  assert.deepEqual(mine[0]?.spec, { kind: "daily", time: "09:00" });
  assert.deepEqual(await reader.listForUser("U3"), []);

  // Opening a schedule does not change it.
  const again = await reader.get(created.id);
  assert.equal(again?.nextRunAt, "2026-01-01T09:00:00.000Z");
});

test("ScheduleStore: the prompt is encrypted at rest and bound to owner and id", async () => {
  const h = await harness();
  const created = await h.store.create(input({ prompt: "run the deploy checklist" }));

  const raw = await fs.readFile(h.file, "utf8");
  assert.ok(!raw.includes("deploy checklist"), "the prompt is not plaintext on disk");

  const stored = await readStored(h.file);
  const record = stored.schedules[created.id];
  assert.ok(record);
  const envelope = JSON.parse(record.sealed) as { v: number; kid: string };
  assert.equal(envelope.v, 2);
  assert.equal(envelope.kid, "k1");

  // Copy the sealed prompt onto another schedule: the AAD includes the id, so
  // it cannot be opened there.
  const other = await h.store.create(input({ prompt: "another prompt" }));
  const data = await readStored(h.file);
  const otherRecord = data.schedules[other.id];
  assert.ok(otherRecord);
  otherRecord.sealed = record.sealed;
  await writeStored(h.file, data);

  const reader = await reopen(h);
  assert.equal(await reader.get(other.id), null);
  // The untouched schedule still opens, and the broken one is still deletable.
  assert.equal((await reader.get(created.id))?.prompt, "run the deploy checklist");
  const listed = await reader.listForUser("U1");
  assert.deepEqual(listed.map((schedule) => schedule.prompt), ["run the deploy checklist"]);
  await reader.delete(other.id, "U1");
  assert.equal(reader.countForUser("U1"), 1);
});

test("ScheduleStore: ownership is enforced on pause, resume and delete", async () => {
  const h = await harness();
  const mine = await h.store.create(input());

  for (const attempt of [
    () => h.store.pause(mine.id, "U2"),
    () => h.store.resume(mine.id, "U2"),
    () => h.store.delete(mine.id, "U2"),
  ]) {
    await assert.rejects(attempt, (err: ScheduleError) => {
      assert.ok(err instanceof ScheduleError);
      assert.equal(err.code, "not-found", "a foreign id looks missing, it is not disclosed");
      return true;
    });
  }

  // Still there, untouched.
  const after = await h.store.get(mine.id);
  assert.equal(after?.enabled, true);
  assert.equal(h.store.countForUser("U1"), 1);
});

test("ScheduleStore: pause stops it, resume rebuilds the next run", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "daily", time: "09:00" } }));

  const paused = await h.store.pause(created.id, "U1");
  assert.equal(paused.enabled, false);
  assert.equal(paused.nextRunAt, "2026-01-01T09:00:00.000Z", "the old slot is kept for display");
  await assert.rejects(
    () => h.store.pause(created.id, "U1"),
    (err: ScheduleError) => err.code === "not-found",
  );

  h.clock.advance(10 * 60 * 60 * 1000); // 10:00, the 09:00 slot went by while paused
  const resumed = await h.store.resume(created.id, "U1");
  assert.equal(resumed.enabled, true);
  assert.equal(resumed.nextRunAt, "2026-01-02T09:00:00.000Z", "moved on, not fired late");

  // A one-off whose moment passed while paused cannot be resumed.
  const once = await h.store.create(
    input({ spec: { kind: "once", at: "2026-01-01T12:00:00Z" }, prompt: "one shot" }),
  );
  await h.store.pause(once.id, "U1");
  h.clock.set("2026-01-01T13:00:00Z");
  await assert.rejects(
    () => h.store.resume(once.id, "U1"),
    (err: ScheduleError) => err.code === "spec-expired",
  );
});

test("ScheduleStore: ten schedules per user, clear limits on bad input", async () => {
  const h = await harness();

  for (let i = 0; i < MAX_SCHEDULES_PER_USER; i += 1) {
    await h.store.create(input({ prompt: `schedule ${i}` }));
  }
  await assert.rejects(
    () => h.store.create(input({ prompt: "one too many" })),
    (err: ScheduleError) => err.code === "limit-reached",
  );

  // Somebody else is unaffected.
  const other = await h.store.create(input({ ownerUserId: "U2" }));
  assert.equal(other.enabled, true);

  await assert.rejects(
    () => h.store.create(input({ timezone: "Nowhere/Here" })),
    (err: ScheduleError) => err.code === "invalid-timezone",
  );
  await assert.rejects(
    () => h.store.create(input({ channel: "not a channel" })),
    (err: ScheduleError) => err.code === "invalid-target",
  );
  await assert.rejects(
    () => h.store.create(input({ prompt: "   " })),
    (err: ScheduleError) => err.code === "invalid-spec",
  );
  await assert.rejects(
    () => h.store.create(input({ prompt: "x".repeat(5000) })),
    (err: ScheduleError) => err.code === "invalid-spec",
  );
  await assert.rejects(
    () => h.store.create(input({ spec: { kind: "once", at: "2026-01-01T00:00:30Z" } })),
    (err: ScheduleError) => err.code === "spec-too-soon",
  );
});

test("ScheduleStore: deleteAllForUser removes only that owner's schedules", async () => {
  const h = await harness();
  let last: Schedule | null = null;
  for (let i = 0; i < 3; i += 1) {
    last = await h.store.create(input({ ownerUserId: "U2", prompt: `theirs ${i}` }));
  }
  await h.store.create(input());

  assert.equal(await h.store.deleteAllForUser("U2"), 3);
  assert.equal(h.store.countForUser("U2"), 0);
  assert.equal(h.store.countForUser("U1"), 1);
  assert.equal(await h.store.deleteAllForUser("U2"), 0);

  const stored = await readStored(h.file);
  assert.equal(Object.keys(stored.schedules).length, 1);
  assert.ok(last !== null);
});

test("ScheduleStore: a new key re-seals the prompt when the job is claimed", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  const before = await readStored(h.file);
  assert.equal((JSON.parse(before.schedules[created.id]?.sealed ?? "{}") as { kid?: string }).kid, "k1");

  const rotated = await reopen(h, ringOf("k1", "k2"));
  h.clock.set("2026-01-01T01:00:00Z");
  const claimed = await rotated.claim(created.id, h.clock.now());
  assert.equal(claimed?.prompt, "summarise #standup");

  const after = await readStored(h.file);
  assert.equal((JSON.parse(after.schedules[created.id]?.sealed ?? "{}") as { kid?: string }).kid, "k2");

  // And the prompt is still readable with the new key alone.
  const k2Only = await reopen(h, ringOf("k2"));
  assert.equal((await k2Only.get(created.id))?.prompt, "summarise #standup");
});

test("ScheduleStore: an unreadable prompt disables the schedule instead of firing forever", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  const data = await readStored(h.file);
  const record = data.schedules[created.id];
  assert.ok(record);
  record.sealed = "{}";
  await writeStored(h.file, data);

  const reader = await reopen(h);
  h.clock.set("2026-01-01T01:00:00Z");
  assert.equal(await reader.claim(created.id, h.clock.now()), null);

  const after = await readStored(h.file);
  assert.equal(after.schedules[created.id]?.enabled, false);
  assert.ok(h.logs.some((line) => line.includes("disabled")));
});

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

test("Scheduler: a due job runs once, and its next slot is claimed first", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  const runs: string[] = [];
  const nextSeenInsideRun: Array<string | null> = [];
  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async (job: RunnerJob) => {
      runs.push(job.prompt);
      // The claim is already persisted: a crash here could not repeat this run.
      nextSeenInsideRun.push((await h.store.get(job.id))?.nextRunAt ?? null);
    },
  });

  h.clock.set("2026-01-01T01:00:05Z");
  await scheduler.start();
  await scheduler.idle();

  assert.deepEqual(runs, ["summarise #standup"]);
  assert.deepEqual(nextSeenInsideRun, ["2026-01-01T02:00:00.000Z"]);

  const after = await h.store.get(created.id);
  assert.equal(after?.lastStatus, "ok");
  assert.equal(after?.consecutiveFailures, 0);
  assert.equal(after?.lastRunAt, "2026-01-01T01:00:05.000Z");

  await scheduler.stop();
});

test("Scheduler: the armed timer leads to a run", async () => {
  const h = await harness();
  await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  const runs: string[] = [];
  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async () => {
      runs.push("ran");
    },
  });

  await scheduler.start();
  assert.equal(h.timer.count(), 1, "one timer armed for the next due time");

  h.clock.set("2026-01-01T01:00:00Z");
  h.timer.fire();
  await waitFor(() => runs.length === 1, "the timer-driven run");
  await scheduler.idle();

  assert.deepEqual(runs, ["ran"]);
  await scheduler.stop();
});

test("Scheduler: a run missed while down happens once if under an hour late", async () => {
  const h = await harness();
  await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  // Restart 20 minutes after the 01:00 slot.
  h.clock.set("2026-01-01T01:20:00Z");
  const store = await reopen(h);
  const runs: string[] = [];
  const scheduler = new Scheduler(store, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async () => {
      runs.push("caught up");
    },
  });

  await scheduler.start();
  await scheduler.idle();

  assert.equal(runs.length, 1, "at most once");
  const [schedule] = await store.listForUser("U1");
  assert.equal(schedule?.nextRunAt, "2026-01-01T02:00:00.000Z");
  await scheduler.stop();
});

test("Scheduler: a run missed by more than an hour is skipped, not replayed", async () => {
  const h = await harness();
  await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  h.clock.set("2026-01-01T03:30:00Z"); // 2.5 hours late
  const store = await reopen(h);
  const runs: string[] = [];
  const scheduler = new Scheduler(store, {
    now: h.clock.now,
    timer: h.timer.api,
    log: (message) => h.logs.push(message),
    runner: async () => {
      runs.push("should not happen");
    },
  });

  await scheduler.start();
  await scheduler.idle();

  assert.deepEqual(runs, []);
  const [schedule] = await store.listForUser("U1");
  assert.equal(schedule?.nextRunAt, "2026-01-01T04:00:00.000Z", "moved on to the next slot");
  assert.equal(schedule?.lastStatus, "skipped");
  assert.equal(schedule?.lastRunAt, null, "nothing ran, so nothing is recorded as a run");
  assert.ok(h.logs.some((line) => line.includes("skipping")));
  await scheduler.stop();
});

test("Scheduler: a claim that never started survives a restart and runs once", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  h.clock.set("2026-01-01T01:00:00Z");
  const claimed = await h.store.claim(created.id, h.clock.now());
  assert.equal(claimed?.prompt, "summarise #standup");

  // ... and the process dies before the prompt starts.
  const restarted = await reopen(h);
  const runs: string[] = [];
  const scheduler = new Scheduler(restarted, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async () => {
      runs.push("resumed");
    },
  });

  await scheduler.start();
  await scheduler.idle();

  assert.deepEqual(runs, ["resumed"], "an unstarted claim is not lost");
  const after = await restarted.get(created.id);
  assert.equal(after?.nextRunAt, "2026-01-01T02:00:00.000Z");
  assert.equal(after?.lastStatus, "ok");
  await scheduler.stop();
});

test("Scheduler: a one-off claimed but not started survives a restart", async () => {
  const h = await harness();
  const created = await h.store.create(
    input({ spec: { kind: "once", at: "2026-01-01T02:00:00Z" }, prompt: "one shot" }),
  );

  h.clock.set("2026-01-01T02:00:01Z");
  assert.ok(await h.store.claim(created.id, h.clock.now()));
  const restarted = await reopen(h);
  let runs = 0;
  const scheduler = new Scheduler(restarted, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async () => {
      runs += 1;
    },
  });

  await scheduler.start();
  await scheduler.idle();
  assert.equal(runs, 1, "the claimed one-off is not lost");
  const after = await restarted.get(created.id);
  assert.equal(after?.lastStatus, "ok");
  assert.equal(after?.enabled, false);
  await scheduler.stop();
});

test("Scheduler: a started run is never repeated and its owner is told it was interrupted", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  h.clock.set("2026-01-01T01:00:00Z");
  assert.ok(await h.store.claim(created.id, h.clock.now()));
  assert.equal(await h.store.markStarted(created.id), true);

  const restarted = await reopen(h);
  const runs: string[] = [];
  const interrupted: Array<{ id: string; reason: string }> = [];
  const scheduler = new Scheduler(restarted, {
    now: h.clock.now,
    timer: h.timer.api,
    onInterrupted: (job, info) => {
      interrupted.push({ id: job.id, reason: info.reason });
    },
    runner: async () => {
      runs.push("must not replay");
    },
  });

  await scheduler.start();
  await scheduler.idle();

  assert.deepEqual(runs, [], "a started run is not repeated after a crash");
  assert.deepEqual(interrupted, [{ id: created.id, reason: "restart" }]);
  const after = await restarted.get(created.id);
  assert.equal(after?.lastStatus, "interrupted");
  assert.notEqual(after?.lastStatus, "ok");
  assert.equal(after?.consecutiveFailures, 0, "an interruption is not a task failure");
  await scheduler.stop();
});

test("Scheduler: never overlaps runs of the same job", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let active = 0;
  let peak = 0;
  let runs = 0;

  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async () => {
      runs += 1;
      active += 1;
      peak = Math.max(peak, active);
      await gate;
      active -= 1;
    },
  });

  h.clock.set("2026-01-01T01:30:00Z");
  await scheduler.start();
  await waitFor(() => runs === 1, "the first run to start");
  assert.equal(runs, 1);

  // Three more hours go by while the first run is still in flight.
  h.clock.set("2026-01-01T04:30:00Z");
  await scheduler.tick();
  await scheduler.tick();
  assert.equal(runs, 1, "the same job is not started twice");
  assert.equal(scheduler.runningCount(), 1);

  release();
  await scheduler.idle();
  assert.equal(peak, 1);
  // The next slot was claimed before the run. It was missed while the run was
  // busy, so the next pass skips it and moves on.
  let after = await h.store.get(created.id);
  assert.equal(after?.nextRunAt, "2026-01-01T02:00:00.000Z");
  await scheduler.tick();
  await scheduler.idle();
  after = await h.store.get(created.id);
  assert.equal(after?.nextRunAt, "2026-01-01T05:00:00.000Z");
  await scheduler.stop();
});

test("Scheduler: at most two runs at a time by default", async () => {
  const h = await harness();
  for (const [index, prompt] of ["a", "b", "c"].entries()) {
    await h.store.create(
      input({
        ownerUserId: `U${index + 1}`,
        prompt,
        spec: { kind: "hourly", minute: 0 },
      }),
    );
  }

  const gates: Array<() => void> = [];
  let active = 0;
  let peak = 0;
  let started = 0;

  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async () => {
      started += 1;
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => {
        gates.push(() => {
          active -= 1;
          resolve();
        });
      });
    },
  });

  h.clock.set("2026-01-01T01:00:00Z");
  await scheduler.start();
  await waitFor(() => started === 2, "two runs to start");
  assert.equal(scheduler.runningCount(), 2);
  assert.equal(scheduler.queuedCount(), 1, "the global cap holds the third back");

  // Let the first pair finish; the queued job starts as soon as a slot frees.
  for (const open of gates.splice(0)) open();
  await waitFor(() => started === 3, "the queued run to start");
  for (const open of gates.splice(0)) open();
  await scheduler.idle();

  assert.equal(started, 3);
  assert.equal(peak, 2, "never more than two at once");
  await scheduler.stop();
});

test("Scheduler: at most one concurrent run per owner even when the global cap allows more", async () => {
  const h = await harness();
  await h.store.create(input({ ownerUserId: "U1", prompt: "a", spec: { kind: "hourly", minute: 0 } }));
  await h.store.create(input({ ownerUserId: "U1", prompt: "b", spec: { kind: "hourly", minute: 0 } }));
  await h.store.create(input({ ownerUserId: "U2", prompt: "c", spec: { kind: "hourly", minute: 0 } }));

  const started: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async (job) => {
      started.push(job.ownerUserId);
      await gate;
    },
  });

  h.clock.set("2026-01-01T01:00:00Z");
  await scheduler.start();
  await waitFor(() => started.length === 2, "two different owners to start");
  assert.deepEqual(started, ["U1", "U2"], "one run for U1, one for U2");
  assert.equal(scheduler.queuedCount(), 1, "U1's second run waits for U1");
  release();
  await scheduler.idle();
  assert.deepEqual(started, ["U1", "U2", "U1"]);
  await scheduler.stop();
});

test("Scheduler: a configured cap of one serialises everything", async () => {
  const h = await harness();
  for (const prompt of ["a", "b"]) {
    await h.store.create(input({ prompt, spec: { kind: "hourly", minute: 0 } }));
  }

  const gates: Array<() => void> = [];
  let peak = 0;
  let active = 0;
  const order: string[] = [];

  const scheduler = new Scheduler(h.store, {
    maxConcurrent: 1,
    now: h.clock.now,
    timer: h.timer.api,
    runner: async (job: RunnerJob) => {
      active += 1;
      peak = Math.max(peak, active);
      order.push(job.prompt);
      await new Promise<void>((resolve) => {
        gates.push(() => {
          active -= 1;
          resolve();
        });
      });
    },
  });

  h.clock.set("2026-01-01T01:00:00Z");
  await scheduler.start();
  await waitFor(() => order.length === 1, "the first run to start");
  assert.equal(scheduler.runningCount(), 1);
  assert.equal(scheduler.queuedCount(), 1);

  for (const open of gates.splice(0)) open();
  await waitFor(() => order.length === 2, "the second run to start");
  for (const open of gates.splice(0)) open();
  await scheduler.idle();

  assert.equal(peak, 1);
  assert.equal(order.length, 2);
  await scheduler.stop();
});

test("Scheduler: three consecutive failures disable the schedule and report it", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  const notices: SchedulerNotice[] = [];
  let runs = 0;
  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    onDisabled: (notice) => notices.push(notice),
    runner: async () => {
      runs += 1;
      throw new Error("agent exploded");
    },
  });

  await scheduler.start();

  for (const at of ["2026-01-01T01:00:00Z", "2026-01-01T02:00:00Z", "2026-01-01T03:00:00Z"]) {
    h.clock.set(at);
    await scheduler.tick();
    await scheduler.idle();
  }

  assert.equal(runs, 3);
  const after = await h.store.get(created.id);
  assert.equal(after?.consecutiveFailures, 3);
  assert.equal(after?.enabled, false);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.reason, "failures");
  assert.equal(notices[0]?.channel, "C1");
  assert.equal(notices[0]?.ownerUserId, "U1");

  // It never runs again.
  h.clock.set("2026-01-01T06:00:00Z");
  await scheduler.tick();
  await scheduler.idle();
  assert.equal(runs, 3);
  await scheduler.stop();
});

test("Scheduler: a successful run resets the failure streak", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  let attempts = 0;
  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async () => {
      attempts += 1;
      if (attempts <= 2) throw new Error("flaky");
    },
  });

  await scheduler.start();
  for (const at of ["2026-01-01T01:00:00Z", "2026-01-01T02:00:00Z", "2026-01-01T03:00:00Z"]) {
    h.clock.set(at);
    await scheduler.tick();
    await scheduler.idle();
  }

  const after = await h.store.get(created.id);
  assert.equal(attempts, 3);
  assert.equal(after?.consecutiveFailures, 0);
  assert.equal(after?.enabled, true);
  assert.equal(after?.lastStatus, "ok");
  await scheduler.stop();
});

test("Scheduler: a one-off disables itself after it runs", async () => {
  const h = await harness();
  const created = await h.store.create(
    input({ spec: { kind: "once", at: "2026-01-01T02:00:00Z" }, prompt: "one shot" }),
  );

  const notices: SchedulerNotice[] = [];
  let runs = 0;
  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    onDisabled: (notice) => notices.push(notice),
    runner: async () => {
      runs += 1;
    },
  });

  h.clock.set("2026-01-01T02:00:01Z");
  await scheduler.start();
  await scheduler.idle();

  assert.equal(runs, 1);
  const after = await h.store.get(created.id);
  assert.equal(after?.enabled, false);
  assert.equal(after?.nextRunAt, null);
  assert.equal(after?.lastStatus, "ok");
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.reason, "completed");
  assert.equal(h.store.nextDue(), null, "nothing left to wait for");
  await scheduler.stop();
});

test("Scheduler: a one-off missed by more than an hour is dropped", async () => {
  const h = await harness();
  const created = await h.store.create(
    input({ spec: { kind: "once", at: "2026-01-01T02:00:00Z" } }),
  );

  h.clock.set("2026-01-01T05:00:00Z");
  const store = await reopen(h);
  let runs = 0;
  const scheduler = new Scheduler(store, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async () => {
      runs += 1;
    },
  });

  await scheduler.start();
  await scheduler.idle();

  assert.equal(runs, 0);
  const after = await store.get(created.id);
  assert.equal(after?.enabled, false);
  assert.equal(after?.nextRunAt, null);
  assert.equal(after?.lastStatus, "skipped");
  await scheduler.stop();
});

test("Scheduler: a wait longer than setTimeout's maximum is armed in chunks", async () => {
  const h = await harness();
  await h.store.create(
    input({ spec: { kind: "once", at: "2026-02-10T00:00:00Z" }, prompt: "far away" }),
  );

  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async () => undefined,
  });

  await scheduler.start();
  assert.deepEqual(h.timer.delays, [MAX_TIMER_DELAY_MS]);

  // Waking early just re-arms with the remaining time.
  h.clock.advance(MAX_TIMER_DELAY_MS);
  await scheduler.tick();
  assert.equal(h.timer.delays.length, 2);
  const second = h.timer.delays[1] as number;
  assert.ok(second < MAX_TIMER_DELAY_MS);
  assert.ok(second > 0);

  await scheduler.stop();
});

test("Scheduler: stop() clears the timer and starts nothing new", async () => {
  const h = await harness();
  await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  let runs = 0;
  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async () => {
      runs += 1;
    },
  });

  await scheduler.start();
  assert.equal(h.timer.count(), 1);

  await scheduler.stop();
  assert.equal(h.timer.count(), 0);

  h.clock.set("2026-01-01T03:00:00Z");
  await scheduler.tick();
  await scheduler.idle();
  assert.equal(runs, 0);
});

test("Scheduler: stop() aborts a queued job rather than running it late", async () => {
  const h = await harness();
  for (const [index, prompt] of ["a", "b", "c"].entries()) {
    await h.store.create(
      input({
        ownerUserId: `U${index + 1}`,
        prompt,
        spec: { kind: "hourly", minute: 0 },
      }),
    );
  }

  const gates: Array<() => void> = [];
  let started = 0;
  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    runner: async () => {
      started += 1;
      await new Promise<void>((resolve) => {
        gates.push(resolve);
      });
    },
  });

  h.clock.set("2026-01-01T01:00:00Z");
  await scheduler.start();
  await waitFor(() => started === 2, "two runs to start");
  assert.equal(scheduler.queuedCount(), 1);

  const stopping = scheduler.stop();
  for (const open of gates) open();
  await stopping;

  assert.equal(started, 2, "the queued job was dropped");
  assert.equal(scheduler.runningCount(), 0);
  assert.equal(scheduler.queuedCount(), 0);
  assert.equal(h.timer.count(), 0);
});

// ---------------------------------------------------------------------------
// describe
// ---------------------------------------------------------------------------

test("describe: human-readable repeat rules", () => {
  const now = new Date("2026-12-15T00:00:00Z");

  assert.equal(
    describe({ spec: { kind: "daily", time: "09:00" }, timezone: LONDON }),
    "Every day at 09:00 (Europe/London)",
  );
  assert.equal(
    describe({ spec: { kind: "hourly", minute: 5 }, timezone: "UTC" }),
    "Every hour at :05 (UTC)",
  );
  assert.equal(
    describe({ spec: { kind: "weekly", days: [1, 4], time: "09:00" }, timezone: LONDON }),
    "Every Monday and Thursday at 09:00 (Europe/London)",
  );
  assert.equal(
    describe({ spec: { kind: "weekly", days: [0, 2, 5], time: "18:30" }, timezone: "UTC" }),
    "Every Sunday, Tuesday and Friday at 18:30 (UTC)",
  );
  assert.match(
    describe({ spec: { kind: "once", at: "2026-12-16T09:00:00Z" }, timezone: LONDON }),
    /^Once, on .*09:00 \(Europe\/London\)$/,
  );

  assert.equal(
    describe(
      {
        spec: { kind: "daily", time: "09:00" },
        timezone: LONDON,
        nextRunAt: "2026-12-16T09:00:00.000Z",
      },
      now,
    ),
    "Every day at 09:00 (Europe/London) · next run in 1d 9h",
  );
  assert.equal(
    describe({ spec: { kind: "daily", time: "09:00" }, timezone: LONDON, enabled: false }),
    "Every day at 09:00 (Europe/London) · paused",
  );
  assert.equal(
    describe({ spec: { kind: "daily", time: "09:00" }, timezone: LONDON, nextRunAt: null }),
    "Every day at 09:00 (Europe/London) · finished",
  );
});

test("describe: a stored schedule describes itself after a reload", async () => {
  const h = await harness();
  const created = await h.store.create(
    input({ spec: { kind: "weekly", days: [2], time: "14:45" }, timezone: LONDON }),
  );
  const reader = await reopen(h);
  const [loaded] = await reader.listForUser("U1");
  assert.ok(loaded);
  assert.equal(describe(loaded), describe(created));
  assert.match(describe(loaded, new Date("2026-01-01T00:00:00Z")), /^Every Tuesday at 14:45 \(Europe\/London\)/);
  assert.equal(loaded.spec.kind, "weekly");
});

// ---------------------------------------------------------------------------
// Rotation, logout pause, shutdown abort
// ---------------------------------------------------------------------------

test("ScheduleStore: rotateAll re-seals every readable prompt to the active key", async () => {
  const h = await harness();
  const created = await h.store.create(input({ prompt: "rotate me" }));

  const rotated = await reopen(h, ringOf("k1", "k2"));
  const report = await rotated.rotateAll();
  assert.equal(report.total, 1);
  assert.equal(report.reencrypted, 1);
  assert.equal(report.failed, 0);
  assert.equal(report.kidsBefore.k1, 1);
  assert.equal(report.kidsAfter.k2, 1);

  const stored = await readStored(h.file);
  assert.equal(
    (JSON.parse(stored.schedules[created.id]?.sealed ?? "{}") as { kid?: string }).kid,
    "k2",
  );
  const k2Only = await reopen(h, ringOf("k2"));
  assert.equal((await k2Only.get(created.id))?.prompt, "rotate me");

  const again = await k2Only.rotateAll();
  assert.equal(again.alreadyActive, 1);
  assert.equal(again.reencrypted, 0);
});

test("ScheduleStore: pauseAllForUser pauses only that user's enabled schedules", async () => {
  const h = await harness();
  const a = await h.store.create(input({ ownerUserId: "U1", prompt: "a" }));
  const b = await h.store.create(input({ ownerUserId: "U1", prompt: "b" }));
  const theirs = await h.store.create(input({ ownerUserId: "U2", prompt: "c" }));

  assert.equal(await h.store.pauseAllForUser("U1"), 2);
  assert.equal((await h.store.get(a.id))?.enabled, false);
  assert.equal((await h.store.get(b.id))?.enabled, false);
  assert.equal((await h.store.get(theirs.id))?.enabled, true);
  assert.equal(await h.store.pauseAllForUser("U1"), 0);
});

test("ScheduleStore: resume resets the consecutive failure counter", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));
  await h.store.claim(created.id, h.clock.now());
  await h.store.markStarted(created.id);
  await h.store.recordResult(created.id, "failed", h.clock.now());
  await h.store.recordResult(created.id, "failed", h.clock.now());
  assert.equal((await h.store.get(created.id))?.consecutiveFailures, 2);
  await h.store.pause(created.id, "U1");
  const resumed = await h.store.resume(created.id, "U1");
  assert.equal(resumed.consecutiveFailures, 0);
});

test("Scheduler: a run that exceeds the wall-clock limit frees its slot and is not ok", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));
  const interrupted: string[] = [];
  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    jobTimeoutMs: 20,
    onInterrupted: (job, info) => {
      interrupted.push(`${job.id}:${info.reason}`);
    },
    runner: async () => {
      await new Promise<void>(() => undefined);
    },
  });

  h.clock.set("2026-01-01T01:00:00Z");
  await scheduler.start();
  await waitFor(() => scheduler.runningCount() === 0, "the timed-out run to settle");
  await scheduler.idle();

  assert.deepEqual(interrupted, [`${created.id}:timeout`]);
  const after = await h.store.get(created.id);
  assert.equal(after?.lastStatus, "failed");
  assert.notEqual(after?.lastStatus, "ok");
  assert.equal(after?.consecutiveFailures, 1);
  await scheduler.stop();
});

test("Scheduler: stop() aborts running jobs via the signal and waits", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  let seen: AbortSignal | null = null;
  let aborted = false;
  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    stopTimeoutMs: 500,
    runner: async (_job, signal) => {
      seen = signal;
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        });
      });
    },
  });

  h.clock.set("2026-01-01T01:00:00Z");
  await scheduler.start();
  await waitFor(() => seen !== null, "the runner to start");
  assert.equal(scheduler.runningCount(), 1);
  assert.ok(seen !== null, "runner received an AbortSignal");

  const started = Date.now();
  await scheduler.stop();
  assert.equal(aborted, true);
  assert.equal(seen?.aborted, true);
  assert.ok(Date.now() - started < 400, "stop waits for the aborted run to settle");
  assert.equal(scheduler.runningCount(), 0);
  const after = await h.store.get(created.id);
  assert.equal(after?.lastStatus, "interrupted");
  assert.notEqual(after?.lastStatus, "ok");
});

test("Scheduler: an aborted shutdown is not counted as a task failure", async () => {
  const h = await harness();
  const created = await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    stopTimeoutMs: 500,
    runner: async (_job, signal) => {
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    },
  });

  h.clock.set("2026-01-01T01:00:00Z");
  await scheduler.start();
  await waitFor(() => scheduler.runningCount() === 1, "the run to start");
  await scheduler.stop();

  const after = await h.store.get(created.id);
  assert.equal(after?.consecutiveFailures, 0);
  assert.equal(after?.enabled, true);
});

test("Scheduler: stop() waits only up to its bounded timeout for a stuck runner", async () => {
  const h = await harness();
  await h.store.create(input({ spec: { kind: "hourly", minute: 0 } }));

  const scheduler = new Scheduler(h.store, {
    now: h.clock.now,
    timer: h.timer.api,
    stopTimeoutMs: 30,
    log: (message) => h.logs.push(message),
    runner: async () => {
      await new Promise<void>(() => undefined);
    },
  });

  h.clock.set("2026-01-01T01:00:00Z");
  await scheduler.start();
  await waitFor(() => scheduler.runningCount() === 1, "the run to start");

  const started = Date.now();
  await scheduler.stop();
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 20 && elapsed < 500, `stop took ${elapsed}ms`);
  assert.ok(h.logs.some((line) => line.includes("timed out")));
});
