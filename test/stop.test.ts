import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import { ActivityTracker } from "../src/activity.ts";
import {
  RunRegistry,
  STATUS_LIMIT,
  parseActivitySteps,
  parseBooleanFlag,
  statusText,
} from "../src/live.ts";

test("stop: only the user who started the run may stop it from the button", () => {
  const registry = new RunRegistry();
  const run = registry.create({ userId: "U1", channel: "C1", threadTs: "1.2" });

  assert.equal(registry.stopById(run.id, "U2"), "not-owner");
  assert.equal(run.controller.signal.aborted, false);
  assert.equal(run.stopped, false);

  assert.equal(registry.stopById(run.id, "U1"), "stopped");
  assert.equal(run.controller.signal.aborted, true);
  assert.equal(run.stopped, true);

  assert.equal(registry.stopById(run.id, "U1"), "already-stopped");
});

test("stop: !stop uses the same owner check and thread lookup", () => {
  const registry = new RunRegistry();
  registry.create({ userId: "U1", channel: "C1", threadTs: "1.2" });

  assert.equal(registry.stopByThread("C1", "1.2", "U2"), "not-owner");
  assert.equal(registry.stopByThread("C1", "1.2", "U1"), "stopped");
  assert.equal(registry.stopByThread("C1", "1.2", "U1"), "already-stopped");
  assert.equal(registry.stopByThread("C1", "9.9", "U1"), "not-running");
  assert.equal(registry.stopById("unknown", "U1"), "not-running");
});

test("stop: the registry drops a finished run", () => {
  const registry = new RunRegistry();
  const run = registry.create({ userId: "U1", channel: "C1", threadTs: "1.2" });

  registry.remove(run);
  assert.equal(registry.size, 0);
  assert.equal(registry.getByThread("C1", "1.2"), undefined);
});

test("stop: a new run replaces the thread entry", () => {
  const registry = new RunRegistry();
  const first = registry.create({ userId: "U1", channel: "C1", threadTs: "1.2" });
  const second = registry.create({ userId: "U2", channel: "C1", threadTs: "1.2" });

  assert.equal(registry.getByThread("C1", "1.2")?.id, second.id);
  assert.equal(registry.stopById(first.id, "U1"), "not-running");
});

test("stop: the abort callback runs once, when the owner stops", () => {
  const registry = new RunRegistry();
  const run = registry.create({ userId: "U1", channel: "C1", threadTs: "1.2" });
  let stops = 0;
  run.onStop = () => {
    stops += 1;
  };

  registry.stopById(run.id, "U2");
  assert.equal(stops, 0);
  registry.stopById(run.id, "U1");
  registry.stopById(run.id, "U1");
  assert.equal(stops, 1);
});

test("status: text is derived from the current action and never exceeds 50 chars", () => {
  assert.equal(statusText(undefined), "is thinking…");

  const log = new ActivityTracker({ workspaceDir: "/w/U1", maxActions: 6 });
  // A run that is only thinking has no action line and no status of its own.
  log.apply({ type: "text_delta", text: "thinking about it" });
  assert.equal(statusText(log.currentAction), "is thinking…");

  log.apply({ type: "tool_start", id: "t1", name: "Bash", input: { command: "npm test" } });
  const status = statusText(log.currentAction);
  assert.equal(status, "is running npm test…");
  assert.ok(status.length <= STATUS_LIMIT);

  log.apply({
    type: "tool_start",
    id: "t2",
    name: "Bash",
    input: { command: "echo " + "x".repeat(200) },
  });
  const long = statusText(log.currentAction);
  assert.ok(long.length <= STATUS_LIMIT, `status is ${long.length} chars`);
  assert.ok(long.endsWith("…"));
});

test("config: ACTIVITY_STEPS is clamped to 1..20", () => {
  assert.equal(parseActivitySteps(undefined), 8);
  assert.equal(parseActivitySteps(""), 8);
  assert.equal(parseActivitySteps("abc"), 8);
  assert.equal(parseActivitySteps("0"), 1);
  assert.equal(parseActivitySteps("3"), 3);
  assert.equal(parseActivitySteps("999"), 20);
});

test("config: boolean flags accept the usual spellings", () => {
  assert.equal(parseBooleanFlag(undefined, true), true);
  assert.equal(parseBooleanFlag("false", true), false);
  assert.equal(parseBooleanFlag("0", true), false);
  assert.equal(parseBooleanFlag("no", true), false);
  assert.equal(parseBooleanFlag("yes", false), true);
  assert.equal(parseBooleanFlag("1", false), true);
  assert.equal(parseBooleanFlag("maybe", true), true);
});
