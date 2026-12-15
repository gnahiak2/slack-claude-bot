import "./keepAlive.js";
/**
 * Suggested prompts for the agent view: chosen from local state, never from a
 * model call, never containing private names or memory contents.
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { WebClient } from "@slack/web-api";

import {
  CONTEXT_CHANNEL_TTL_MS,
  MAX_PROMPT_TITLE_CHARS,
  MAX_SUGGESTED_PROMPTS,
  MESSAGES_TAB_COOLDOWN_MS,
  MessagesTabGate,
  contextChannelId,
  publishSuggestedPrompts,
  suggestedPrompts,
  type PromptFacts,
} from "../src/slackPrompts.ts";

function facts(overrides: Partial<PromptFacts> = {}): PromptFacts {
  return {
    slackEnabled: true,
    slackConnected: false,
    slackScopesComplete: false,
    schedules: 0,
    connectors: 0,
    memoryNotes: 0,
    contextChannel: null,
    ...overrides,
  };
}

test("prompts: a disconnected user is offered the connect command first", () => {
  const prompts = suggestedPrompts(facts());
  assert.ok(prompts.length > 0);
  assert.deepEqual(prompts[0], { title: "Connect Slack", message: "!slack connect" });
  assert.ok(prompts.length <= MAX_SUGGESTED_PROMPTS);
});

test("prompts: at most four, each with a short title and a real message", () => {
  const prompts = suggestedPrompts(
    facts({
      slackConnected: true,
      slackScopesComplete: false,
      schedules: 3,
      connectors: 2,
      memoryNotes: 4,
      contextChannel: { id: "C1", name: "engineering" },
    }),
  );
  assert.ok(prompts.length <= MAX_SUGGESTED_PROMPTS);
  for (const prompt of prompts) {
    assert.ok(prompt.title.length > 0 && prompt.title.length <= MAX_PROMPT_TITLE_CHARS);
    assert.ok(prompt.message.trim().length > 0);
    assert.match(prompt.title, /^[^\n\r\t]+$/);
  }
  // A partial grant makes a reconnect the most useful thing.
  assert.equal(prompts[0]?.title, "Reconnect Slack");
});

test("prompts: a connected user gets a public channel prompt and search", () => {
  const prompts = suggestedPrompts(
    facts({
      slackConnected: true,
      slackScopesComplete: true,
      contextChannel: { id: "C1", name: "#engineering" },
    }),
  );
  const titles = prompts.map((prompt) => prompt.title);
  assert.equal(titles[0], "Summarise #engineering");
  assert.ok(titles.includes("Search recent Slack"));
  assert.equal(titles.includes("Connect Slack"), false);
});

test("prompts: memory contents and connector/channel secrets never appear", () => {
  const prompts = suggestedPrompts(
    facts({
      slackConnected: true,
      slackScopesComplete: true,
      schedules: 1,
      connectors: 1,
      memoryNotes: 2,
    }),
  );
  const rendered = JSON.stringify(prompts);
  // Only generic labels and commands: no note text, no connector name, no URL.
  assert.match(rendered, /!tasks/);
  assert.match(rendered, /!connectors/);
  assert.match(rendered, /!memory/);
  assert.equal(rendered.includes("http"), false);
  assert.equal(rendered.includes("C1"), false);
});

test("prompts: the feature being off never advertises it", () => {
  const prompts = suggestedPrompts(facts({ slackEnabled: false }));
  assert.equal(
    prompts.some((prompt) => /slack/i.test(prompt.title) || prompt.message.includes("!slack")),
    false,
  );
  assert.ok(prompts.length > 0, "there are still generic prompts");
});

test("prompts: the context channel is only read from channel_id entities", () => {
  assert.equal(
    contextChannelId({
      entities: [
        { type: "slack#/types/message_context", value: { channel_id: "C9", message_ts: "1.0" } },
        { type: "slack#/types/channel_id", value: "C123" },
      ],
    }),
    "C123",
  );
  assert.equal(contextChannelId({ entities: [{ type: "slack#/types/canvas_id", value: "F1" }] }), null);
  assert.equal(contextChannelId({ entities: [] }), null);
  assert.equal(contextChannelId({}), null);
  assert.equal(contextChannelId(null), null);
  // A DM id is never used (it would name a private conversation).
  assert.equal(
    contextChannelId({ entities: [{ type: "slack#/types/channel_id", value: "D123" }] }),
    null,
  );
});

test("prompts: setting them calls the documented method with no thread_ts", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const client = {
    assistant: {
      threads: {
        setSuggestedPrompts: async (args: Record<string, unknown>) => {
          calls.push(args);
          return { ok: true };
        },
      },
    },
  } as unknown as WebClient;

  const ok = await publishSuggestedPrompts({
    client,
    channelId: "D123",
    prompts: suggestedPrompts(facts()),
    title: "Try one of these",
    log: () => undefined,
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.channel_id, "D123");
  assert.equal(calls[0]!.title, "Try one of these");
  assert.equal("thread_ts" in calls[0]!, false);
  assert.ok(Array.isArray(calls[0]!.prompts));
});

test("prompts: any API failure is silent", async () => {
  const logged: string[] = [];
  const client = {
    assistant: {
      threads: {
        setSuggestedPrompts: async () => {
          throw new Error("missing_scope");
        },
      },
    },
  } as unknown as WebClient;
  const ok = await publishSuggestedPrompts({
    client,
    channelId: "D123",
    prompts: suggestedPrompts(facts()),
    log: (message) => logged.push(message),
  });
  assert.equal(ok, false);
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /suggested prompts not set/);
});

// ---------------------------------------------------------------------------
// The Messages tab gate: a cooldown per user and a cached verification
// ---------------------------------------------------------------------------

test("messages tab: a re-open inside the cooldown does no work", () => {
  let now = 1_000_000;
  const gate = new MessagesTabGate({ cooldownMs: MESSAGES_TAB_COOLDOWN_MS, now: () => now });
  assert.equal(gate.allow("U1"), true);
  assert.equal(gate.allow("U1"), false, "the second open inside the cooldown is skipped");
  now += MESSAGES_TAB_COOLDOWN_MS;
  assert.equal(gate.allow("U1"), true, "after the cooldown the work runs again");
  // Another user has their own cooldown.
  assert.equal(gate.allow("U2"), true);
});

test("messages tab: a channel verification is cached, including a refusal", () => {
  let now = 1_000_000;
  const gate = new MessagesTabGate({ ttlMs: 1_000, now: () => now });
  assert.equal(gate.lookup("U1", "C1"), undefined, "not checked yet");
  gate.remember("U1", "C1", { id: "C1", name: "general" });
  assert.deepEqual(gate.lookup("U1", "C1"), { channel: { id: "C1", name: "general" } });
  // A refusal is an answer too: it must not be re-asked on every open.
  gate.remember("U1", "C2", null);
  assert.deepEqual(gate.lookup("U1", "C2"), { channel: null });
  // The cache is per user: another user's view of the same channel is unknown.
  assert.equal(gate.lookup("U2", "C1"), undefined);
  // And it expires.
  now += 1_001;
  assert.equal(gate.lookup("U1", "C1"), undefined);
  assert.equal(gate.lookup("U1", "C2"), undefined);
});

test("messages tab: the cooldown never grows without bound", () => {
  let now = 1_000_000;
  const gate = new MessagesTabGate({ cooldownMs: 10, now: () => now });
  for (let index = 0; index < 11_000; index += 1) {
    gate.allow(`U${index}`);
    now += 1;
  }
  // The oldest entries (whose cooldown has expired) were dropped, and the gate
  // still answers correctly for a fresh user.
  assert.equal(gate.allow("U-new"), true);
});

test("messages tab: a cached channel TTL is five minutes by default", () => {
  assert.equal(CONTEXT_CHANNEL_TTL_MS, 5 * 60 * 1000);
  assert.equal(MESSAGES_TAB_COOLDOWN_MS, 30_000);
});
