import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import type { WebClient } from "@slack/web-api";

import { LiveRun, RunRegistry, StatusSetter, statusText } from "../src/live.ts";
import type { Clock } from "../src/throttle.ts";

/**
 * The plan message is posted lazily: a run that only chats must leave nothing
 * behind, and the plan must never be posted before the first real tool call.
 * These tests drive LiveRun against a recording fake client.
 */

interface Recorded {
  text?: string;
  ts?: string;
  blocks?: unknown;
  thread_ts?: string;
}

function fakeClient(): {
  client: WebClient;
  posted: Recorded[];
  updated: Recorded[];
  deleted: Recorded[];
  logs: string[];
} {
  const posted: Recorded[] = [];
  const updated: Recorded[] = [];
  const deleted: Recorded[] = [];
  const logs: string[] = [];

  const client = {
    chat: {
      postMessage: async (args: Recorded): Promise<{ ts: string }> => {
        posted.push(args);
        return { ts: `1.${posted.length}` };
      },
      update: async (args: Recorded): Promise<unknown> => {
        updated.push(args);
        return { ok: true };
      },
      delete: async (args: Recorded): Promise<unknown> => {
        deleted.push(args);
        return { ok: true };
      },
      startStream: async (): Promise<never> => {
        // A non-agent app has no agent sessions; the bot must fall back.
        throw new Error("not supported");
      },
      appendStream: async (): Promise<unknown> => ({ ok: true }),
      stopStream: async (): Promise<unknown> => ({ ok: true }),
    },
    assistant: {
      threads: {
        setStatus: async (): Promise<never> => {
          throw { data: { error: "method_not_supported_for_channel_type" } };
        },
      },
    },
  };

  return { client: client as unknown as WebClient, posted, updated, deleted, logs };
}

function liveRun(
  client: WebClient,
  logs: string[],
  streamResponses = false,
  clock?: Clock,
): { live: LiveRun; registry: RunRegistry } {
  const registry = new RunRegistry();
  const live = new LiveRun({
    client,
    channel: "D1",
    threadTs: "1.0",
    userId: "U1",
    teamId: "T1",
    isDm: true,
    model: "claude-opus-5-5",
    workspaceDir: "/w/U1",
    activitySteps: 8,
    streamResponses,
    nativeStreaming: false,
    registry,
    status: new StatusSetter(client, (message) => logs.push(message), clock),
    log: (message) => logs.push(message),
  });
  return { live, registry };
}

/** Let a scheduled throttle fire. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

test("live: no plan message before the first tool, and a plan on the first tool", async () => {
  const { client, posted } = fakeClient();
  const { live, registry } = liveRun(client, []);

  await live.start();
  live.onEvent({ type: "text_delta", text: "Let me look at the test first." });
  await settle();
  assert.equal(posted.filter((message) => message.blocks).length, 0);

  live.onEvent({ type: "tool_start", id: "t1", name: "Read", input: { file_path: "app.ts" } });
  await settle();

  const plans = posted.filter((message) => message.blocks);
  assert.equal(plans.length, 1);
  const body = JSON.stringify(plans[0]?.blocks);
  assert.ok(body.includes('"title":"Let me look at the test first"'));
  assert.ok(body.includes('"text":"app.ts","style":{"code":true}'));
  assert.equal(plans[0]?.thread_ts, "1.0");

  live.onEvent({ type: "tool_end", id: "t1", ok: true });
  await live.finish({ state: "ok", chunks: ["the answer"] });

  assert.equal(registry.size, 0, "a finished run is removed from the registry");
});

test("live: a chat-only run never posts a plan, and gets no activity at all", async () => {
  const { client, posted, updated, deleted } = fakeClient();
  const { live } = liveRun(client, []);

  await live.start();
  live.onEvent({ type: "text_delta", text: "Just an answer." });
  await settle();
  await live.finish({ state: "ok", chunks: ["Just an answer."] });

  assert.equal(posted.filter((message) => message.blocks).length, 0);
  assert.equal(updated.filter((message) => message.blocks).length, 0);
  assert.equal(deleted.length, 0);

  // The answer itself is still posted as a plain message.
  assert.ok(
    posted.some((message) => message.text === "Just an answer." && !message.blocks),
  );
});

test("live: a finished plan is updated in place with the outcome and no Stop button", async () => {
  const { client, posted, updated } = fakeClient();
  const { live } = liveRun(client, []);

  await live.start();
  live.onEvent({ type: "tool_start", id: "t1", name: "Bash", input: { command: "npm test" } });
  await settle();
  assert.equal(posted.filter((message) => message.blocks).length, 1);

  live.onEvent({ type: "tool_end", id: "t1", ok: true });
  await live.finish({ state: "ok", chunks: ["done"] });

  const final = updated.filter((message) => message.blocks).at(-1);
  assert.ok(final, "expected a final plan update");
  const body = JSON.stringify(final.blocks);
  assert.ok(body.includes('"title":"Completed · 0s"'));
  assert.ok(body.includes("Running npm test"));
  assert.ok(!body.includes("claude_stop"), "the Stop button must be gone");
  // One plan message for the whole run, not one per edit.
  assert.equal(posted.filter((message) => message.blocks).length, 1);
});

test("live: a stopped run's final plan says Stopped and its phase is an error", async () => {
  const { client, updated } = fakeClient();
  const { live } = liveRun(client, []);

  await live.start();
  live.onEvent({ type: "tool_start", id: "t1", name: "Bash", input: { command: "npm test" } });
  await settle();
  await live.finish({ state: "stopped", chunks: ["_stopped._"] });

  const final = updated.filter((message) => message.blocks).at(-1);
  const body = JSON.stringify(final?.blocks);
  assert.ok(body.includes('"title":"Stopped · 0s"'));
  assert.ok(body.includes('"status":"error"'), "unfinished work is marked as an error");
});

for (const method of ["postMessage", "update"] as const) {
  test(`live: a plan block rejected by chat.${method} is resent as text`, async () => {
    const { client, posted, updated, logs } = fakeClient();
    const chat = client.chat as unknown as Record<
      string,
      (args: Recorded) => Promise<unknown>
    >;
    const send = chat[method]!;
    let rejected = 0;
    chat[method] = async (args) => {
      if (JSON.stringify(args.blocks ?? []).includes('"type":"plan"')) {
        rejected += 1;
        throw Object.assign(new Error("invalid_blocks"), { data: { error: "invalid_blocks" } });
      }
      return send(args);
    };

    const { live } = liveRun(client, logs);
    await live.start();
    live.onEvent({ type: "tool_start", id: "t1", name: "Bash", input: { command: "npm test" } });
    await settle();
    live.onEvent({ type: "tool_end", id: "t1", ok: true });
    await live.finish({ state: "ok", chunks: ["done"] });

    assert.equal(rejected, 1, "the plan block is not tried again in this run");
    assert.equal(posted.filter((message) => message.blocks).length, 1);
    const final = updated.filter((message) => message.blocks).at(-1);
    assert.ok(JSON.stringify(final?.blocks).includes("*Completed*"));
    assert.equal(logs.filter((line) => line.includes("plan block rejected")).length, 1);
  });
}

// ---------------------------------------------------------------------------
// Tokens per second
// ---------------------------------------------------------------------------

test("live: the status line shows the rate only while answer text streams", () => {
  const thinking = statusText(undefined);
  assert.equal(thinking, "is thinking…");
  assert.equal(statusText(undefined, 84.4), "is writing… 84 tok/s");
  assert.equal(statusText(undefined, null), "is thinking…");

  const action = {
    id: "t1",
    label: "running `npm test`",
    status: "running" as const,
    repeat: 1,
  };
  assert.equal(statusText(action), "is running npm test…");
  // A rate wins over the action (the tool is not what is running any more).
  assert.equal(statusText(action, 84), "is writing… 84 tok/s");
  // The status field is capped at 50 characters.
  assert.ok(statusText(undefined, 12345.6).length <= 50);
});

test("live: a measured call puts its rate on the status line", async () => {
  const { client, posted, statuses } = recordingClient();
  const state = { now: 0 };
  const clock: Clock = {
    now: () => state.now,
    setTimeout: (fn) => setTimeout(fn, 0),
    clearTimeout: () => undefined,
  };

  const { live } = liveRun(client, [], false, clock);
  await live.start();

  // The status is throttled to one update per 2s: move the clock past it.
  state.now = 2_100;
  live.onEvent({ type: "text_delta", text: "Here is the answer." });
  live.onEvent({ type: "api_call", outputTokens: 168, generationMs: 2_000 });
  await settle();

  assert.ok(
    statuses.includes("is writing… 84 tok/s"),
    `statuses: ${statuses.join(" | ")}`,
  );
  // The counter never adds an edit of its own: the plan was never posted.
  assert.equal(posted.filter((message) => message.blocks).length, 0);

  await live.finish({ state: "ok", chunks: ["Here is the answer."] });
  assert.equal(statuses.at(-1), "", "the status is cleared at the end");
});

/** The fake client plus a recording `assistant.threads.setStatus`. */
function recordingClient(): {
  client: WebClient;
  posted: Recorded[];
  statuses: string[];
} {
  const base = fakeClient();
  const statuses: string[] = [];
  const holder = base.client as unknown as {
    assistant: {
      threads: { setStatus: (args: { status: string }) => Promise<unknown> };
    };
  };
  holder.assistant.threads.setStatus = async (args) => {
    statuses.push(args.status);
    return { ok: true };
  };
  return { client: base.client, posted: base.posted, statuses };
}
