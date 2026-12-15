import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { CorruptStoreError } from "../src/store.ts";
import {
  BudgetError,
  BudgetStore,
  channelBudgetScope,
  evaluateBudget,
  formatBudgetStatus,
  userBudgetScope,
  utcMonthBounds,
  utcMonthKey,
  type BudgetSnapshot,
} from "../src/budget.ts";

async function tempFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "scb-budget-"));
  return path.join(dir, "budget.json");
}

function snapshot(overrides: Partial<BudgetSnapshot> = {}): BudgetSnapshot {
  return {
    scope: userBudgetScope("U1"),
    month: "2026-12",
    limitUsd: 10,
    spentUsd: 0,
    billedUsd: 0,
    notionalUsd: 0,
    remainingUsd: 10,
    percentUsed: 0,
    state: "ok",
    unknownRuns: 0,
    updatedAt: null,
    ...overrides,
  };
}

test("UTC month keys and bounds roll over at 00:00:00 UTC", () => {
  const lastSecond = new Date("2026-12-31T23:59:59.999Z");
  const firstSecond = new Date("2027-01-01T00:00:00.000Z");
  assert.equal(utcMonthKey(lastSecond), "2026-12");
  assert.equal(utcMonthKey(firstSecond), "2027-01");

  assert.deepEqual(utcMonthBounds(lastSecond), {
    start: new Date("2026-12-01T00:00:00.000Z"),
    end: new Date("2027-01-01T00:00:00.000Z"),
  });
  assert.deepEqual(utcMonthBounds(firstSecond), {
    start: new Date("2027-01-01T00:00:00.000Z"),
    end: new Date("2027-02-01T00:00:00.000Z"),
  });
});

test("evaluateBudget: no limit, thresholds, blocking and $0", () => {
  assert.deepEqual(evaluateBudget({ limitUsd: null, spentUsd: 123 }), {
    state: "ok",
    allowed: true,
    percentUsed: null,
    remainingUsd: null,
  });

  assert.equal(evaluateBudget({ limitUsd: 10, spentUsd: 7.49 }).state, "ok");
  assert.equal(evaluateBudget({ limitUsd: 10, spentUsd: 7.5 }).state, "warn75");
  assert.equal(evaluateBudget({ limitUsd: 10, spentUsd: 8.99 }).state, "warn75");
  assert.equal(evaluateBudget({ limitUsd: 10, spentUsd: 9 }).state, "warn90");
  assert.equal(evaluateBudget({ limitUsd: 10, spentUsd: 9.99 }).state, "warn90");
  const blocked = evaluateBudget({ limitUsd: 10, spentUsd: 10 });
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remainingUsd, 0);
  assert.equal(evaluateBudget({ limitUsd: 10, spentUsd: 12 }).allowed, false);

  const zero = evaluateBudget({ limitUsd: 0, spentUsd: 0 });
  assert.equal(zero.state, "blocked");
  assert.equal(zero.allowed, false);
  assert.equal(zero.remainingUsd, 0);

  // Non-finite/negative spent is treated as zero, never NaN.
  const nasty = evaluateBudget({ limitUsd: 10, spentUsd: Number.NaN });
  assert.equal(nasty.state, "ok");
  assert.equal(nasty.percentUsed, 0);
});

test("formatBudgetStatus: labels notional subscription estimates and unknown cost", () => {
  const text = formatBudgetStatus(
    snapshot({
      spentUsd: 3,
      billedUsd: 1,
      notionalUsd: 2,
      remainingUsd: 7,
      percentUsed: 30,
      unknownRuns: 2,
    }),
  );
  assert.match(text, /Monthly budget/);
  assert.match(text, /\$3\.00 of \$10\.00/);
  assert.match(text, /notional estimate from subscription logins \(not billed\)/i);
  assert.match(text, /unknown cost/);
  assert.match(text, /2 runs/);

  const notionalOnly = formatBudgetStatus(
    snapshot({
      limitUsd: null,
      spentUsd: 0.5,
      notionalUsd: 0.5,
      remainingUsd: null,
      percentUsed: null,
    }),
  );
  assert.match(notionalOnly, /no limit set/);
  assert.match(notionalOnly, /notional estimate/i);
  assert.match(notionalOnly, /not billed/i);

  const blocked = formatBudgetStatus(
    snapshot({
      spentUsd: 10,
      remainingUsd: 0,
      percentUsed: 100,
      state: "blocked",
    }),
  );
  assert.match(blocked, /blocked/i);

  const billedOnly = formatBudgetStatus(
    snapshot({ spentUsd: 1, billedUsd: 1, remainingUsd: 9, percentUsed: 10 }),
  );
  assert.ok(!billedOnly.includes("notional"));
});

test("BudgetStore: records billed and notional spend, persists 0600, survives reload", async () => {
  const file = await tempFile();
  const now = () => new Date("2026-12-15T12:00:00.000Z");
  const store = new BudgetStore(file, { now });
  await store.init();

  const scope = userBudgetScope("U1");
  assert.deepEqual(await store.snapshot(scope), {
    scope,
    month: "2026-12",
    limitUsd: null,
    spentUsd: 0,
    billedUsd: 0,
    notionalUsd: 0,
    remainingUsd: null,
    percentUsed: null,
    state: "ok",
    unknownRuns: 0,
    estimatedRuns: 0,
    updatedAt: "2026-12-15T12:00:00.000Z",
  });

  await store.setLimit(scope, 20);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);

  const first = await store.record(scope, { costUsd: 1.25, billed: true });
  assert.equal(first.unknownCost, false);
  assert.equal(first.spentUsd, 1.25);
  assert.equal(first.billedUsd, 1.25);
  assert.equal(first.notionalUsd, 0);
  assert.deepEqual(first.warnings, []);

  const second = await store.record(scope, { costUsd: 2.5, billed: false });
  assert.equal(second.spentUsd, 3.75);
  assert.equal(second.billedUsd, 1.25);
  assert.equal(second.notionalUsd, 2.5);
  assert.equal(second.remainingUsd, 16.25);
  assert.equal(second.percentUsed, 18.75);
  assert.equal(second.allowed, true);

  const reloaded = new BudgetStore(file, { now });
  await reloaded.init();
  const snap = await reloaded.snapshot(scope);
  assert.equal(snap.limitUsd, 20);
  assert.equal(snap.spentUsd, 3.75);
  assert.equal(snap.billedUsd, 1.25);
  assert.equal(snap.notionalUsd, 2.5);
  assert.equal(await reloaded.remaining(scope), 16.25);
});

test("BudgetStore: warns once at 75% and once at 90%, blocks at 100%", async () => {
  const file = await tempFile();
  const store = new BudgetStore(file, { now: () => new Date("2026-12-15T12:00:00Z") });
  await store.init();
  const scope = channelBudgetScope("C1");
  await store.setLimit(scope, 10);

  const to75 = await store.record(scope, { costUsd: 7.5, billed: false });
  assert.deepEqual(to75.warnings, [75]);
  assert.equal(to75.state, "warn75");
  assert.equal(to75.allowed, true);

  // A repeated check does not warn again.
  const checkAgain = await store.check(scope);
  assert.deepEqual(checkAgain.warnings, []);
  assert.equal(checkAgain.allowed, true);
  assert.equal(checkAgain.remainingUsd, 2.5);

  const to90 = await store.record(scope, { costUsd: 1.5, billed: true });
  assert.deepEqual(to90.warnings, [90]);
  assert.equal(to90.state, "warn90");
  assert.equal(to90.remainingUsd, 1);

  assert.deepEqual((await store.check(scope)).warnings, []);

  const to100 = await store.record(scope, { costUsd: 999, billed: true });
  assert.equal(to100.allowed, false);
  assert.equal(to100.state, "blocked");
  assert.equal(to100.remainingUsd, 0);
  assert.deepEqual(to100.warnings, []);
  const blockedCheck = await store.check(scope);
  assert.equal(blockedCheck.allowed, false);
  assert.equal(blockedCheck.state, "blocked");
  assert.equal(blockedCheck.remainingUsd, 0);
});

test("BudgetStore: jumping across both thresholds emits both warnings once; check can claim too", async () => {
  const file = await tempFile();
  const store = new BudgetStore(file, { now: () => new Date("2026-12-15T12:00:00Z") });
  await store.init();
  const scope = userBudgetScope("U1");
  await store.setLimit(scope, 10);

  const jumped = await store.record(scope, { costUsd: 9.5, billed: true });
  assert.deepEqual(jumped.warnings, [75, 90]);
  assert.equal(jumped.allowed, true);
  assert.deepEqual((await store.check(scope)).warnings, []);

  // Seed a record that reached 80% without warnings recorded (e.g. written by
  // an older version): check claims the 75% warning once.
  const seededFile = await tempFile();
  const seeded = new BudgetStore(seededFile, { now: () => new Date("2026-12-15T12:00:00Z") });
  await seeded.init();
  await fs.writeFile(
    seededFile,
    JSON.stringify({
      version: 1,
      users: {
        U1: {
          month: "2026-12",
          limitUsd: 10,
          billedUsd: 8,
          notionalUsd: 0,
          warned75: false,
          warned90: false,
          unknownRuns: 0,
          updatedAt: "2026-12-15T00:00:00.000Z",
        },
      },
      channels: {},
    }),
    { mode: 0o600 },
  );
  const seededReader = new BudgetStore(seededFile, {
    now: () => new Date("2026-12-15T12:00:00Z"),
  });
  await seededReader.init();
  assert.deepEqual((await seededReader.check(userBudgetScope("U1"))).warnings, [75]);
  assert.deepEqual((await seededReader.check(userBudgetScope("U1"))).warnings, []);
});

test("BudgetStore: remaining budget is usable as maxBudgetUsd and scopes are independent", async () => {
  const file = await tempFile();
  const store = new BudgetStore(file, { now: () => new Date("2026-12-15T12:00:00Z") });
  await store.init();

  // Same id as a user and a channel: independent buckets.
  const user = userBudgetScope("C1");
  const channel = channelBudgetScope("C1");
  await store.setLimit(user, 5);
  await store.setLimit(channel, 3);
  await store.record(user, { costUsd: 2, billed: false });

  const userCheck = await store.check(user);
  assert.equal(userCheck.remainingUsd, 3);
  assert.equal(userCheck.month, "2026-12");
  const channelCheck = await store.check(channel);
  assert.equal(channelCheck.spentUsd, 0);
  assert.equal(channelCheck.remainingUsd, 3);

  // Explicit limit override (channelConfig's monthly budget) without persisting it.
  const override = await store.check(channel, { limitUsd: 10 });
  assert.equal(override.limitUsd, 10);
  assert.equal(override.remainingUsd, 10);
  assert.equal((await store.snapshot(channel)).limitUsd, 3);

  // A run that records cost against the override gives warnings for that limit.
  const recorded = await store.record(channel, { costUsd: 8, billed: true }, { limitUsd: 10 });
  assert.deepEqual(recorded.warnings, [75]);
  assert.equal(recorded.limitUsd, 10);
  assert.equal((await store.snapshot(channel)).limitUsd, 3);
});

test("BudgetStore: unknown cost never corrupts totals", async () => {
  const file = await tempFile();
  const store = new BudgetStore(file, { now: () => new Date("2026-12-15T12:00:00Z") });
  await store.init();
  const scope = userBudgetScope("U1");
  await store.setLimit(scope, 5);
  await store.record(scope, { costUsd: 1, billed: true });

  const badCosts: Array<number | null | undefined> = [
    null,
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -3,
  ];
  for (const costUsd of badCosts) {
    const result = await store.record(scope, { costUsd, billed: true });
    assert.equal(result.unknownCost, true);
    assert.equal(result.spentUsd, 1);
    assert.equal(result.billedUsd, 1);
  }
  const snap = await store.snapshot(scope);
  assert.equal(snap.spentUsd, 1);
  assert.equal(snap.unknownRuns, badCosts.length);
  assert.equal(snap.remainingUsd, 4);
  assert.match(formatBudgetStatus(snap), /6 runs had unknown cost/);

  // Zero is a known cost, not unknown.
  const zero = await store.record(scope, { costUsd: 0, billed: true });
  assert.equal(zero.unknownCost, false);
  assert.equal(zero.unknownRuns, badCosts.length);
});

test("BudgetStore: month rollover resets spend/warnings but keeps limit and unknown count resets", async () => {
  const file = await tempFile();
  let now = new Date("2026-12-31T23:59:59.999Z");
  const store = new BudgetStore(file, { now: () => now });
  await store.init();
  const scope = userBudgetScope("U1");
  await store.setLimit(scope, 5);
  await store.record(scope, { costUsd: 4.5, billed: false });
  await store.record(scope, { costUsd: null, billed: false });
  assert.equal((await store.snapshot(scope)).unknownRuns, 1);

  // One millisecond later it is a new UTC month.
  now = new Date("2027-01-01T00:00:00.000Z");
  const fresh = await store.snapshot(scope);
  assert.equal(fresh.month, "2027-01");
  assert.equal(fresh.spentUsd, 0);
  assert.equal(fresh.notionalUsd, 0);
  assert.equal(fresh.limitUsd, 5, "limit is recurring across months");
  assert.equal(fresh.remainingUsd, 5);
  assert.equal(fresh.unknownRuns, 0);
  assert.equal(fresh.state, "ok");

  // Warning flags reset, so 75% warns again in the new month.
  const warned = await store.record(scope, { costUsd: 3.75, billed: false });
  assert.deepEqual(warned.warnings, [75]);

  // The rollover was persisted for a new process.
  const reloaded = new BudgetStore(file, { now: () => now });
  await reloaded.init();
  const persisted = await reloaded.snapshot(scope);
  assert.equal(persisted.month, "2027-01");
  assert.equal(persisted.spentUsd, 3.75);
  assert.equal(persisted.limitUsd, 5);
});

test("BudgetStore: setLimit validates, clears warnings when changed, and persists", async () => {
  const file = await tempFile();
  const now = () => new Date("2026-12-15T12:00:00Z");
  const store = new BudgetStore(file, { now });
  await store.init();
  const scope = userBudgetScope("U1");

  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(
      () => store.setLimit(scope, bad),
      (err: unknown) => err instanceof BudgetError && err.code === "invalid-limit",
    );
  }
  await assert.rejects(() => store.setLimit(userBudgetScope("../etc"), 1), /Invalid budget scope/);

  await store.setLimit(scope, 10);
  await store.record(scope, { costUsd: 7.5, billed: true });
  assert.equal((await store.snapshot(scope)).state, "warn75");

  // Raising the limit clears the month's warning flags for the new limit.
  await store.setLimit(scope, 100);
  const raised = await store.snapshot(scope);
  assert.equal(raised.state, "ok");
  assert.equal(raised.limitUsd, 100);
  const warningAgain = await store.record(scope, { costUsd: 70, billed: true });
  assert.deepEqual(warningAgain.warnings, [75]);

  // Clearing the limit.
  const cleared = await store.setLimit(scope, null);
  assert.equal(cleared.limitUsd, null);
  assert.equal(cleared.remainingUsd, null);
  assert.equal(cleared.state, "ok");
  assert.equal((await store.check(scope)).allowed, true);
});

test("BudgetStore: concurrent records are serialized (no lost updates)", async () => {
  const file = await tempFile();
  const store = new BudgetStore(file, { now: () => new Date("2026-12-15T12:00:00Z") });
  await store.init();
  const scope = userBudgetScope("U1");
  await store.setLimit(scope, 100);

  await Promise.all(
    Array.from({ length: 20 }, () => store.record(scope, { costUsd: 0.1, billed: true })),
  );

  const reloaded = new BudgetStore(file, { now: () => new Date("2026-12-15T12:00:00Z") });
  await reloaded.init();
  const snap = await reloaded.snapshot(scope);
  assert.equal(snap.spentUsd, 2);
  assert.equal(snap.state, "ok");
});

test("BudgetStore: reserve-free checks can both pass before either run records (overshoot)", async () => {
  const file = await tempFile();
  const store = new BudgetStore(file, { now: () => new Date("2026-12-15T12:00:00Z") });
  await store.init();
  const scope = userBudgetScope("U1");
  await store.setLimit(scope, 1);

  // Both concurrent runs check before either records; both are allowed and see
  // the same remaining budget. This is the documented reserve-free overshoot.
  const [a, b] = await Promise.all([store.check(scope), store.check(scope)]);
  assert.equal(a.allowed, true);
  assert.equal(b.allowed, true);
  assert.equal(a.remainingUsd, 1);
  assert.equal(b.remainingUsd, 1);

  await Promise.all([
    store.record(scope, { costUsd: 0.8, billed: true }),
    store.record(scope, { costUsd: 0.8, billed: true }),
  ]);
  const after = await store.snapshot(scope);
  assert.equal(after.spentUsd, 1.6, "combined in-flight spend can exceed the limit");
  assert.equal(after.state, "blocked");
  assert.equal((await store.check(scope)).allowed, false);
});

test("BudgetStore: corrupt file starts empty; malformed records are isolated", async () => {
  const file = await tempFile();
  await fs.writeFile(file, "{ nope", { mode: 0o600 });
  const store = new BudgetStore(file, { now: () => new Date("2026-12-15T12:00:00Z") });
  await assert.rejects(store.init(), CorruptStoreError);
  assert.equal(await fs.readFile(file, "utf8"), "{ nope");

  const seededFile = await tempFile();
  await fs.writeFile(
    seededFile,
    JSON.stringify({
      version: 1,
      users: {
        U1: {
          month: "2026-12",
          limitUsd: 10,
          billedUsd: 2,
          notionalUsd: 0,
          warned75: false,
          warned90: false,
          unknownRuns: 0,
          updatedAt: "2026-12-15T00:00:00.000Z",
        },
        "../bad": {
          month: "2026-12",
          limitUsd: 1,
          billedUsd: 1,
          notionalUsd: 0,
          warned75: false,
          warned90: false,
          unknownRuns: 0,
          updatedAt: "2026-12-15T00:00:00.000Z",
        },
        U2: {
          month: "2026-12",
          limitUsd: "lots",
          billedUsd: 1,
          notionalUsd: 0,
          warned75: false,
          warned90: false,
          unknownRuns: 0,
          updatedAt: "2026-12-15T00:00:00.000Z",
        },
      },
      channels: {},
    }),
    { mode: 0o600 },
  );
  const reader = new BudgetStore(seededFile, { now: () => new Date("2026-12-15T12:00:00Z") });
  await reader.init();
  assert.equal((await reader.snapshot(userBudgetScope("U1"))).spentUsd, 2);
  assert.equal((await reader.snapshot(userBudgetScope("U2"))).spentUsd, 0);
});
