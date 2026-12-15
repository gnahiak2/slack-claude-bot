import "./keepAlive.js";
/**
 * The agent view does not change the Home tab or the message handling: opening
 * the Messages tab sets suggested prompts and does not republish Home, and a
 * DM/thread surface behaves as before.
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { App } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";

import { ApprovalRegistry } from "../src/approvals.ts";
import type { CommandRuntime } from "../src/commandRuntime.ts";
import { registerHomeActions } from "../src/homeActions.ts";
import { RunRegistry } from "../src/live.ts";

interface Handlers {
  events: Map<string, (args: { event: unknown }) => Promise<void>>;
  actions: Set<string>;
  views: Set<string>;
}

function fakeApp(): { app: App; handlers: Handlers } {
  const handlers: Handlers = { events: new Map(), actions: new Set(), views: new Set() };
  const app = {
    event: (name: string, fn: (args: { event: unknown }) => Promise<void>) => {
      handlers.events.set(name, fn);
    },
    action: (name: string) => {
      handlers.actions.add(name);
    },
    view: (name: string) => {
      handlers.views.add(name);
    },
  };
  return { app: app as unknown as App, handlers };
}

function deps(options: {
  published: string[];
  prompts: Array<{ userId: string; channelId: string; contextChannelId: string | null }>;
}) {
  const client = {} as WebClient;
  const runtime = {
    publishHome: async (userId: string) => {
      options.published.push(userId);
    },
  } as unknown as CommandRuntime;
  return {
    app: fakeApp().app,
    client,
    runtime,
    users: {} as never,
    sessions: {} as never,
    schedules: {} as never,
    approvals: new ApprovalRegistry(),
    runs: new RunRegistry(),
    memory: {} as never,
    allowedCredentialTypes: new Set(["api"] as const),
    schedulerRefresh: () => undefined,
    botIdentity: () => ({ userId: "UBOT", teamId: "T1", enterpriseId: "" }),
    onMessagesTabOpened: (args: {
      userId: string;
      channelId: string;
      contextChannelId: string | null;
    }) => {
      options.prompts.push(args);
    },
    log: () => undefined,
  };
}

function register(
  options: {
    published: string[];
    prompts: Array<{ userId: string; channelId: string; contextChannelId: string | null }>;
  },
): Handlers {
  const { app, handlers } = fakeApp();
  registerHomeActions({ ...deps(options), app });
  return handlers;
}

test("agent view: the Messages tab sets prompts and does not republish Home", async () => {
  const published: string[] = [];
  const prompts: Array<{ userId: string; channelId: string; contextChannelId: string | null }> = [];
  const handlers = register({ published, prompts });
  const handler = handlers.events.get("app_home_opened")!;

  await handler({
    event: {
      type: "app_home_opened",
      user: "U1",
      channel: "D1",
      tab: "messages",
      context: { entities: [{ type: "slack#/types/channel_id", value: "C9" }] },
    },
  });

  assert.deepEqual(prompts, [{ userId: "U1", channelId: "D1", contextChannelId: "C9" }]);
  assert.deepEqual(published, [], "the Home tab is not rebuilt for the Messages tab");
});

test("agent view: opening the Home tab publishes it and sets no prompts", async () => {
  const published: string[] = [];
  const prompts: Array<{ userId: string; channelId: string; contextChannelId: string | null }> = [];
  const handlers = register({ published, prompts });
  const handler = handlers.events.get("app_home_opened")!;

  await handler({ event: { type: "app_home_opened", user: "U1", tab: "home" } });
  assert.deepEqual(published, ["U1"]);
  assert.deepEqual(prompts, []);
});

test("agent view: a Messages tab without a channel or context is still silent", async () => {
  const published: string[] = [];
  const prompts: Array<{ userId: string; channelId: string; contextChannelId: string | null }> = [];
  const handlers = register({ published, prompts });
  const handler = handlers.events.get("app_home_opened")!;

  await handler({ event: { type: "app_home_opened", user: "U1", tab: "messages" } });
  assert.deepEqual(prompts, []);
  assert.deepEqual(published, []);
});

test("agent view: the event handlers are registered once and do not change actions", () => {
  const handlers = register({ published: [], prompts: [] });
  assert.deepEqual([...handlers.events.keys()], ["app_home_opened"]);
  // The Home actions still exist (the Slack account buttons are additive).
  assert.ok(handlers.actions.has("claude_home_connect"));
  assert.ok(handlers.actions.has("claude_home_slack_connect"));
  assert.ok(handlers.actions.has("claude_home_slack_disconnect"));
});
