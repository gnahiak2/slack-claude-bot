import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { AgentUsage } from "../src/events.ts";
import { writeJsonAtomic } from "../src/store.ts";
import {
  USAGE_RETENTION_DAYS,
  UsageStore,
  addUsage,
  emptyTotals,
  mergeTotals,
  usageDayKey,
  type UsageEntry,
} from "../src/usage.ts";

async function tempFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "scb-usage-"));
  return path.join(dir, "usage.json");
}

function clock(start = new Date("2026-12-13T10:00:00Z")) {
  const state = { now: start };
  return {
    now: () => state.now,
    advanceDays(days: number): void {
      state.now = new Date(state.now.getTime() + days * 86_400_000);
    },
  };
}

function usage(overrides: Partial<AgentUsage> = {}): AgentUsage {
  return {
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 50,
    cacheWriteTokens: 10,
    costUsd: 0.05,
    turns: 2,
    apiDurationMs: 3000,
    generationMs: 2000,
    timedOutputTokens: 150,
    models: [],
    ...overrides,
  };
}

function entry(overrides: Partial<UsageEntry> = {}): UsageEntry {
  return {
    outcome: "ok",
    model: "claude-opus-5-5",
    usage: usage(),
    billed: false,
    ...overrides,
  };
}

test("usage: a run lands in today, the last 7 days and all time", async () => {
  const store = new UsageStore(await tempFile(), clock().now);
  await store.init();

  await store.record("U1", entry());

  for (const range of ["today", "week", "all"] as const) {
    const totals = store.totalsFor("U1", range);
    assert.equal(totals.runs, 1, range);
    assert.equal(totals.inputTokens, 1000, range);
    assert.equal(totals.outputTokens, 200, range);
    assert.equal(totals.cacheReadTokens, 50, range);
    assert.equal(totals.cacheWriteTokens, 10, range);
    assert.equal(totals.generationMs, 2000, range);
    assert.equal(totals.timedOutputTokens, 150, range);
  }

  // Subscription cost is notional, never billed.
  assert.equal(store.totalsFor("U1", "all").costUsd, 0);
  assert.equal(store.totalsFor("U1", "all").notionalCostUsd, 0.05);
});

test("usage: billed and notional cost are tracked separately", async () => {
  const store = new UsageStore(await tempFile(), clock().now);
  await store.init();

  await store.record("U1", entry({ billed: true }));
  await store.record("U1", entry({ model: "claude-haiku-5-5" }));

  const totals = store.totalsFor("U1", "all");
  assert.equal(totals.runs, 2);
  assert.equal(totals.costUsd, 0.05);
  assert.equal(totals.notionalCostUsd, 0.05);
});

test("usage: stopped and failed runs are counted too", async () => {
  const store = new UsageStore(await tempFile(), clock().now);
  await store.init();

  await store.record("U1", entry());
  await store.record("U1", entry({ outcome: "stopped", usage: null, model: null }));
  await store.record("U1", entry({ outcome: "failed", usage: null, model: null }));

  const totals = store.totalsFor("U1", "today");
  assert.equal(totals.runs, 3);
  assert.equal(totals.stopped, 1);
  assert.equal(totals.errors, 1);
  // A stopped run still has no usage to add.
  assert.equal(totals.outputTokens, 200);
  assert.equal(totals.costUsd, 0);
});

test("usage: daily buckets use the UTC date and the week sums the last 7", async () => {
  const at = clock();
  const store = new UsageStore(await tempFile(), at.now);
  await store.init();

  await store.record("U1", entry({ usage: usage({ outputTokens: 100 }) }));
  at.advanceDays(1);
  await store.record("U1", entry({ usage: usage({ outputTokens: 200 }) }));
  at.advanceDays(1);
  await store.record("U1", entry({ usage: usage({ outputTokens: 400 }) }));

  assert.equal(store.totalsFor("U1", "today").outputTokens, 400);
  assert.equal(store.totalsFor("U1", "week").outputTokens, 700);
  assert.equal(store.totalsFor("U1", "all").outputTokens, 700);

  // Oldest first, with the days that had no runs as zero.
  assert.deepEqual(store.dailyOutputTokens("U1", 5), [0, 0, 100, 200, 400]);

  // A run 8 days ago is outside the week but inside all time.
  at.advanceDays(7);
  await store.record("U1", entry({ usage: usage({ outputTokens: 1 }) }));
  assert.equal(store.totalsFor("U1", "week").outputTokens, 1);
  assert.equal(store.totalsFor("U1", "all").outputTokens, 701);
});

test("usage: daily buckets are pruned to 90 days, all time is not", async () => {
  const at = clock(new Date("2026-12-13T10:00:00Z"));
  const file = await tempFile();

  // Seed an old bucket by hand, as an upgrading install would carry.
  const oldKey = usageDayKey(new Date(at.now().getTime() - 100 * 86_400_000));
  const keptKey = usageDayKey(new Date(at.now().getTime() - 10 * 86_400_000));
  await writeJsonAtomic(file, {
    version: 1,
    users: {
      U1: {
        days: {
          [oldKey]: { ...emptyTotals(), runs: 5, outputTokens: 500 },
          [keptKey]: { ...emptyTotals(), runs: 2, outputTokens: 20 },
        },
        models: {},
        allTime: { ...emptyTotals(), runs: 7, outputTokens: 520 },
      },
    },
  });

  const store = new UsageStore(file, at.now);
  await store.init();
  assert.equal(store.totalsFor("U1", "all").runs, 7);

  // The next write prunes anything outside the retention window.
  await store.record("U1", entry());

  const parsed = JSON.parse(await fs.readFile(file, "utf8")) as {
    users: Record<string, { days: Record<string, unknown> }>;
  };
  const days = Object.keys(parsed.users.U1?.days ?? {});
  assert.ok(!days.includes(oldKey), "a bucket older than the window is gone");
  assert.ok(days.includes(keptKey), "a bucket inside the window is kept");
  assert.ok(days.includes(usageDayKey(at.now())), "today is kept");
  assert.equal(days.length, 2);

  assert.equal(store.totalsFor("U1", "all").runs, 8, "all time is never pruned");
  void USAGE_RETENTION_DAYS;
});

test("usage: the store survives a reload and keeps every bucket", async () => {
  const file = await tempFile();
  const at = clock();

  const writer = new UsageStore(file, at.now);
  await writer.init();
  await writer.record("U1", entry());
  await writer.record("U1", entry({ model: "claude-haiku-5-5" }));
  await writer.record("U2", entry({ outcome: "failed", usage: null }));

  const reader = new UsageStore(file, at.now);
  await reader.init();

  assert.equal(reader.totalsFor("U1", "all").runs, 2);
  assert.equal(reader.totalsFor("U1", "all").inputTokens, 2000);
  assert.equal(reader.totalsFor("U2", "all").runs, 1);
  assert.equal(reader.totalsFor("U2", "all").errors, 1);
  assert.equal(reader.topModel("U1"), "claude-opus-5-5");
});

test("usage: per-model buckets pick the most used model", async () => {
  const store = new UsageStore(await tempFile(), clock().now);
  await store.init();

  await store.record("U1", entry({ model: "claude-opus-5-5", usage: usage({ outputTokens: 900 }) }));
  await store.record("U1", entry({ model: "claude-sonnet-5-5", usage: usage({ outputTokens: 5000 }) }));
  await store.record("U1", entry({ model: "claude-sonnet-5-5", usage: usage({ outputTokens: 100 }) }));

  assert.equal(store.topModel("U1"), "claude-sonnet-5-5");
  assert.equal(store.topModel("U404"), null);
});

test("usage: workspace totals and the top users are aggregated per user", async () => {
  const store = new UsageStore(await tempFile(), clock().now);
  await store.init();

  await store.record("U1", entry({ usage: usage({ inputTokens: 100, outputTokens: 50 }) }));
  await store.record("U2", entry({ usage: usage({ inputTokens: 5000, outputTokens: 5000 }) }));
  await store.record("U3", entry({ usage: usage({ inputTokens: 900, outputTokens: 100 }) }));

  const workspace = store.workspaceTotals("all");
  assert.equal(workspace.runs, 3);
  assert.equal(workspace.inputTokens, 6000);

  assert.deepEqual(store.topUsers(2), [
    { userId: "U2", tokens: 10_000 },
    { userId: "U3", tokens: 1000 },
  ]);
  assert.equal(store.userCount, 3);
  assert.equal(store.totalsFor("U404", "all").runs, 0);
});

test("usage: a corrupt file starts empty instead of failing startup", async () => {
  const file = await tempFile();
  await fs.writeFile(file, "{ not json", { mode: 0o600 });

  const store = new UsageStore(file);
  await store.init();
  assert.equal(store.totalsFor("U1", "all").runs, 0);

  await store.record("U1", entry());
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal(store.totalsFor("U1", "all").runs, 1);
});

test("usage: unsafe user ids are refused and unknown days read as zero", async () => {
  const store = new UsageStore(await tempFile());
  await store.init();
  await assert.rejects(() => store.record("../etc", entry()), /Invalid Slack user id/);
  assert.deepEqual(store.dailyOutputTokens("U1", 3), [0, 0, 0]);
});

test("usage: bucket helpers are pure", () => {
  const base = emptyTotals();
  const once = addUsage(base, entry());
  assert.equal(base.runs, 0, "addUsage never mutates its input");
  assert.equal(once.runs, 1);

  const merged = mergeTotals(once, once);
  assert.equal(merged.runs, 2);
  assert.equal(merged.outputTokens, 400);
  assert.equal(merged.notionalCostUsd, 0.1);
});
