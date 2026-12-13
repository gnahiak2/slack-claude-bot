import test from "node:test";
import assert from "node:assert/strict";

import type { WebClient } from "@slack/web-api";

import { LiveRun, RunRegistry, StatusSetter } from "../src/live.ts";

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
    status: new StatusSetter(client, (message) => logs.push(message)),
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
  assert.ok(body.includes("*Let me look at the test first*"));
  assert.ok(body.includes("reading `app.ts`"));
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
  assert.ok(body.includes("*Completed*"));
  assert.ok(body.includes("running `npm test`"));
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
  assert.ok(body.includes("*Stopped*"));
  assert.ok(body.includes("✗"), "unfinished work is marked as an error");
});
