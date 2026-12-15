import "./keepAlive.js";
/**
 * Concurrency limits for agent runs: a global cap, a per-user cap, a fair
 * queue, a queued notice, and cancellation for Stop/logout/shutdown. A run
 * parked on an approval must never be able to deadlock everyone else.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_MAX_CONCURRENT_RUNS,
  DEFAULT_MAX_CONCURRENT_RUNS_PER_USER,
  RunQueue,
  RunQueueCancelledError,
  parseConcurrency,
} from "../src/runQueue.ts";
import { waitFor } from "./helpers.ts";

interface Gate {
  promise: Promise<void>;
  open: () => void;
}

function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

test("runQueue: the global cap admits work in order and queues the rest", async () => {
  const queue = new RunQueue({ maxRuns: 2, maxPerUser: 10 });
  const started: string[] = [];
  const gates = [gate(), gate(), gate()];
  const queued: string[] = [];

  const runs = ["a", "b", "c"].map((name, index) =>
    queue.enqueue({
      key: name,
      userId: `U${index + 1}`,
      onQueued: () => queued.push(name),
      run: async () => {
        started.push(name);
        await gates[index]!.promise;
      },
    }),
  );

  await waitFor(() => started.length === 2, "two runs to start");
  assert.deepEqual(started, ["a", "b"]);
  assert.equal(queue.queuedCount, 1);
  assert.deepEqual(queued, ["c"], "the queued run is told once");

  gates[0]!.open();
  await waitFor(() => started.length === 3, "the queued run to start");
  assert.deepEqual(started, ["a", "b", "c"]);
  gates[1]!.open();
  gates[2]!.open();
  await Promise.all(runs);
  assert.equal(queue.activeCount, 0);
});

test("runQueue: the per-user cap applies without blocking other users", async () => {
  const queue = new RunQueue({ maxRuns: 4, maxPerUser: 2 });
  const started: string[] = [];
  const gates = new Map<string, Gate>();
  const hold = (name: string): Promise<void> => {
    const g = gate();
    gates.set(name, g);
    started.push(name);
    return g.promise;
  };

  const a1 = queue.enqueue({ key: "a1", userId: "U1", run: () => hold("a1") });
  const a2 = queue.enqueue({ key: "a2", userId: "U1", run: () => hold("a2") });
  // U1 is at their cap, but U2 must not wait behind U1's queued work.
  const b1 = queue.enqueue({ key: "b1", userId: "U2", run: () => hold("b1") });
  const a3 = queue.enqueue({ key: "a3", userId: "U1", run: () => hold("a3") });

  await waitFor(() => started.length === 3, "three runs to start");
  assert.deepEqual(started, ["a1", "a2", "b1"]);
  assert.equal(queue.queuedCount, 1);

  gates.get("a1")!.open();
  await waitFor(() => started.length === 4, "the third U1 run to start");
  assert.deepEqual(started, ["a1", "a2", "b1", "a3"]);
  for (const name of ["a2", "b1", "a3"]) gates.get(name)!.open();
  await Promise.all([a1, a2, b1, a3]);
});

test("runQueue: a paused run (waiting for approval) cannot deadlock the queue", async () => {
  const queue = new RunQueue({ maxRuns: 2, maxPerUser: 2 });
  const order: string[] = [];
  const gates = [gate(), gate(), gate()];

  const first = queue.enqueue({
    key: "a",
    userId: "U1",
    run: async (hooks) => {
      order.push("a");
      hooks.setPaused(true);
      await gates[0]!.promise;
    },
  });
  const second = queue.enqueue({
    key: "b",
    userId: "U2",
    run: async (hooks) => {
      order.push("b");
      hooks.setPaused(true);
      await gates[1]!.promise;
    },
  });
  await waitFor(() => order.length === 2, "both slots to be parked");

  // Both slots are held by runs waiting on a human: a new user starts anyway.
  const third = queue.enqueue({
    key: "c",
    userId: "U3",
    run: async () => {
      order.push("c");
      await gates[2]!.promise;
    },
  });
  await waitFor(() => order.includes("c"), "the third run to start despite the cap");

  for (const g of gates) g.open();
  await Promise.all([first, second, third]);
});

test("runQueue: pausing the last active run admits queued work immediately", async () => {
  const queue = new RunQueue({ maxRuns: 1, maxPerUser: 1 });
  const started: string[] = [];
  const gates = [gate(), gate()];
  let pauseFirst!: (paused: boolean) => void;

  const first = queue.enqueue({
    key: "a",
    userId: "U1",
    run: async (hooks) => {
      pauseFirst = hooks.setPaused;
      started.push("a");
      await gates[0]!.promise;
    },
  });
  await waitFor(() => started.includes("a"), "the first run to start");

  // This waiter is queued while the only slot is active but not yet paused.
  const second = queue.enqueue({
    key: "b",
    userId: "U2",
    run: async () => {
      started.push("b");
      await gates[1]!.promise;
    },
  });
  await waitFor(() => queue.queuedCount === 1, "the second run to be queued");

  pauseFirst(true);
  await waitFor(
    () => started.includes("b"),
    "the queued run to start when the only slot became paused",
    { timeoutMs: 2_000 },
  );

  gates[0]!.open();
  gates[1]!.open();
  await Promise.all([first, second]);
});

test("runQueue: overflow keeps a per-user bound, with one extra slot when that user's runs are all paused", async () => {
  const queue = new RunQueue({ maxRuns: 2, maxPerUser: 2 });
  const started: string[] = [];
  const gates = new Map<string, Gate>();
  const hooksByName = new Map<string, { setPaused: (paused: boolean) => void }>();

  const hold = (name: string) => async (hooks: {
    setPaused: (paused: boolean) => void;
  }): Promise<void> => {
    const g = gate();
    gates.set(name, g);
    hooksByName.set(name, hooks);
    started.push(name);
    await g.promise;
  };

  const a = queue.enqueue({ key: "a", userId: "U1", run: hold("a") });
  const b = queue.enqueue({ key: "b", userId: "U1", run: hold("b") });
  await waitFor(() => started.length === 2, "two U1 runs to start");
  hooksByName.get("a")!.setPaused(true);
  hooksByName.get("b")!.setPaused(true);
  await waitFor(() => queue.pausedCount === 2, "both U1 runs to pause");

  // U1 is at its cap with every own run paused: exactly one extra slot starts.
  const c = queue.enqueue({ key: "c", userId: "U1", run: hold("c") });
  await waitFor(() => started.includes("c"), "one extra U1 run to start in overflow");
  hooksByName.get("c")!.setPaused(true);
  await waitFor(() => queue.pausedCount === 3, "the extra run to pause");

  // A fourth U1 run must not take the remaining overflow slot: that is how one
  // person used to occupy every extra slot.
  const d = queue.enqueue({ key: "d", userId: "U1", run: hold("d") });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(started.includes("d"), false, "the per-user overflow bound holds");
  assert.equal(queue.queuedCount, 1);

  // Releasing one paused run lets the queued one proceed: not stuck forever.
  gates.get("a")!.open();
  await waitFor(() => started.includes("d"), "the queued run to start after a slot frees");

  for (const name of ["b", "c", "d"]) gates.get(name)!.open();
  await Promise.all([a, b, c, d]);
});

test("runQueue: queued work can be cancelled by user, key or all", async () => {
  const queue = new RunQueue({ maxRuns: 1, maxPerUser: 10 });
  const blocker = gate();
  const running = queue.enqueue({ key: "a", userId: "U1", run: () => blocker.promise });

  const byUser = queue.enqueue({ key: "b", userId: "U2", run: async () => undefined });
  const byUserOther = queue.enqueue({ key: "c", userId: "U2", run: async () => undefined });
  const byKey = queue.enqueue({ key: "d", userId: "U3", run: async () => undefined });
  const byAll = queue.enqueue({ key: "e", userId: "U4", run: async () => undefined });

  assert.equal(queue.cancelUser("U2"), 2);
  await assert.rejects(() => byUser, (err: unknown) => err instanceof RunQueueCancelledError);
  await assert.rejects(
    () => byUserOther,
    (err: unknown) => err instanceof RunQueueCancelledError && err.reason === "user",
  );

  assert.equal(queue.cancelKey("d"), 1);
  await assert.rejects(() => byKey, RunQueueCancelledError);

  assert.equal(queue.cancelAll(), 1);
  await assert.rejects(() => byAll, RunQueueCancelledError);

  blocker.open();
  await running;
  assert.equal(queue.queuedCount, 0);
});

test("runQueue: an already-aborted signal never starts work", async () => {
  const queue = new RunQueue({ maxRuns: 1, maxPerUser: 1 });
  const controller = new AbortController();
  controller.abort();
  let ran = false;
  await assert.rejects(
    () =>
      queue.enqueue({
        key: "a",
        userId: "U1",
        signal: controller.signal,
        run: async () => {
          ran = true;
        },
      }),
    RunQueueCancelledError,
  );
  assert.equal(ran, false);
});

test("runQueue: defaults and parsing", () => {
  assert.equal(DEFAULT_MAX_CONCURRENT_RUNS, 4);
  assert.equal(DEFAULT_MAX_CONCURRENT_RUNS_PER_USER, 2);
  assert.equal(parseConcurrency(undefined, 4), 4);
  assert.equal(parseConcurrency("8", 4), 8);
  assert.equal(parseConcurrency("0", 4), 4);
  assert.equal(parseConcurrency("-2", 4), 4);
  assert.equal(parseConcurrency("nope", 2), 2);
  assert.equal(parseConcurrency("1000", 4), 64, "a silly value is capped");
});
