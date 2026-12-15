import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { ApprovalRegistry } from "../src/approvals.ts";
import { parseKeysFile } from "../src/keys.ts";
import { RunRegistry } from "../src/live.ts";
import { logoutUser } from "../src/logout.ts";
import { ScheduleStore } from "../src/schedules.ts";
import {
  MAX_SHUTDOWN_WAIT_MS,
  parseShutdownWaitMs,
  shutdownRuntime,
  waitBoundedIdle,
} from "../src/shutdown.ts";
import { RunQueue } from "../src/runQueue.ts";
import { SessionStore, UserStore, sessionKey } from "../src/store.ts";
import { hexKey, waitFor } from "./helpers.ts";

const RING = parseKeysFile(`k1:${hexKey(1)}\n`);
const TOKEN = "sk-ant-api03-logout-test-token";

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "scb-logout-"));
}

test("logout: deletes the credential, pauses schedules, denies approvals and stops the user's runs", async () => {
  const dir = await tempDir();
  try {
    const users = new UserStore(path.join(dir, "users.json"), RING);
    const schedules = new ScheduleStore(path.join(dir, "schedules.json"), RING);
    await users.init();
    await schedules.init();
    await users.setToken("U1", TOKEN);
    await schedules.create({
      ownerUserId: "U1",
      channel: "C1",
      prompt: "daily check",
      spec: { kind: "daily", time: "09:00" },
      timezone: "UTC",
    });

    const approvals = new ApprovalRegistry({ idFactory: () => "logout-approval" });
    const runs = new RunRegistry();
    const run = runs.create({ userId: "U1", channel: "C1", threadTs: "1.0" });
    const other = runs.create({ userId: "U2", channel: "C1", threadTs: "2.0" });
    const signal = run.controller.signal;
    const pending = approvals.create({
      userId: "U1",
      channel: "C1",
      threadTs: "1.0",
      signal,
    });

    // A queued (not yet started) run for the same user is removed too.
    const queue = new RunQueue({ maxRuns: 1, maxPerUser: 10 });
    const blocker = runs.create({ userId: "U2", channel: "C1", threadTs: "3.0" });
    const queueBlocker = queue.enqueue({
      key: "C1:4.0",
      userId: "U3",
      run: () => new Promise<void>((resolve) => {
        blocker.controller.signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    });
    const queued = queue.enqueue({ key: "C1:5.0", userId: "U1", run: async () => undefined });
    await waitFor(() => queue.queuedCount === 1, "the run to be queued");

    const result = await logoutUser({
      userId: "U1",
      users,
      schedules,
      approvals,
      runs,
      queue,
    });
    assert.deepEqual(result, {
      removedCredential: true,
      pausedSchedules: 1,
      deniedApprovals: 1,
      stoppedRuns: 1,
      cancelledQueued: 1,
      slackRemoved: false,
    });
    await assert.rejects(() => queued);
    blocker.controller.abort();
    await queueBlocker;
    assert.equal(await users.getToken("U1"), null);
    assert.equal(signal.aborted, true);
    assert.equal(other.controller.signal.aborted, false, "another user's run is untouched");
    assert.deepEqual(await pending.outcome, { status: "denied", by: "abort" });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("shutdown: denies approvals, stops runs and waits only up to the bound", async () => {
  const approvals = new ApprovalRegistry({ idFactory: () => "shutdown-approval" });
  const runs = new RunRegistry();
  const run = runs.create({ userId: "U1", channel: "C1", threadTs: "1.0" });
  const pending = approvals.create({
    userId: "U1",
    channel: "C1",
    threadTs: "1.0",
    signal: run.controller.signal,
  });
  let schedulerStopped = false;
  let appStopped = false;
  const logs: string[] = [];

  const result = await shutdownRuntime({
    approvals,
    runs,
    scheduler: {
      stop: async () => {
        schedulerStopped = true;
      },
    },
    stopApp: async () => {
      appStopped = true;
    },
    waitMs: 50,
    log: (line) => logs.push(line),
  });

  assert.equal(result.deniedApprovals, 1);
  assert.equal(result.stoppedRuns, 1);
  assert.equal(schedulerStopped, true);
  assert.equal(appStopped, true);
  assert.equal(run.controller.signal.aborted, true);
  assert.deepEqual(await pending.outcome, { status: "denied", by: "abort" });
  // The run was not removed from the registry, so the bounded wait reports it.
  assert.equal(result.runsSettled, false);
  assert.ok(logs.some((line) => line.includes("still settling")));
  assert.equal(await waitBoundedIdle(() => true, 10), true);
});

test("shutdown: the wait is bounded and fits inside Docker's stop grace period", async () => {
  assert.equal(parseShutdownWaitMs(undefined), 10_000);
  assert.equal(parseShutdownWaitMs("3000"), 3_000);
  assert.equal(parseShutdownWaitMs("0"), 10_000);
  assert.equal(parseShutdownWaitMs("999999"), MAX_SHUTDOWN_WAIT_MS);

  const runs = new RunRegistry();
  // A run that ignores its abort must not make shutdown hang.
  runs.create({ userId: "U1", channel: "C1", threadTs: "1.0" });
  const startedAt = Date.now();
  const result = await shutdownRuntime({
    approvals: new ApprovalRegistry(),
    runs,
    waitMs: 60,
    log: () => undefined,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.runsSettled, false);
  assert.ok(elapsed < 1_000, `shutdown took ${elapsed}ms`);
  // 30s in docker-compose.yml, so the bot's own ceiling must be well below it.
  assert.ok(MAX_SHUTDOWN_WAIT_MS < 30_000);
});

test("sessions: entries unused for 90 days are pruned, recent ones are kept", async () => {
  const dir = await tempDir();
  try {
    const file = path.join(dir, "sessions.json");
    const store = new SessionStore(file);
    await store.init();
    const now = Date.parse("2026-12-15T00:00:00Z");
    await store.set(sessionKey("C1", "1.0", "U1"), "old", "U1");
    await store.set(sessionKey("C1", "2.0", "U2"), "new", "U2");
    // Rewrite updatedAt through the JSON file for deterministic ages.
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as {
      version: number;
      sessions: Record<string, { sessionId: string; ownerUserId: string; updatedAt: string }>;
    };
    parsed.sessions[sessionKey("C1", "1.0", "U1")]!.updatedAt =
      "2026-09-15T00:00:00.000Z";
    parsed.sessions[sessionKey("C1", "2.0", "U2")]!.updatedAt =
      "2026-12-14T00:00:00.000Z";
    await fs.writeFile(file, JSON.stringify(parsed));

    const reloaded = new SessionStore(file);
    await reloaded.init();
    assert.equal(await reloaded.pruneUnused(SessionStore.MAX_UNUSED_MS, now), 1);
    assert.equal(reloaded.get(sessionKey("C1", "1.0", "U1")), null);
    assert.ok(reloaded.get(sessionKey("C1", "2.0", "U2")));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
