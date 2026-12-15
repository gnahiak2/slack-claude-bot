import "./keepAlive.js";
/**
 * `!slack` through the command runtime: the connect link goes only to the
 * requester (ephemeral, or a DM when Slack refuses), disconnect revokes, and
 * status/disabled/unknown arguments behave.
 */

import test from "node:test";
import assert from "node:assert/strict";

import type { WebClient } from "@slack/web-api";

import { ApprovalRegistry } from "../src/approvals.ts";
import { CommandRuntime, type SlackAccountDeps } from "../src/commandRuntime.ts";
import { RunRegistry, StatusSetter } from "../src/live.ts";
import { buildModelPolicy } from "../src/models.ts";
import type { SlackTokenStatus } from "../src/slackUserTokens.ts";
import { validateBlocks } from "../src/blockLimits.ts";

const CONNECT_URL = "https://slack.com/oauth/v2_user/authorize?client_id=1.2&state=s";

interface Calls {
  ephemeral: Array<Record<string, unknown>>;
  posted: Array<Record<string, unknown>>;
  opened: number;
  published: number;
}

function slackClient(options: { ephemeralFails?: boolean } = {}): {
  client: WebClient;
  calls: Calls;
} {
  const calls: Calls = { ephemeral: [], posted: [], opened: 0, published: 0 };
  const client = {
    chat: {
      postEphemeral: async (args: Record<string, unknown>) => {
        if (options.ephemeralFails) throw new Error("cant_post_ephemeral");
        calls.ephemeral.push(args);
        return { ok: true };
      },
      postMessage: async (args: Record<string, unknown>) => {
        calls.posted.push(args);
        return { ok: true, ts: "1.0" };
      },
      update: async () => ({ ok: true }),
    },
    conversations: {
      open: async () => {
        calls.opened += 1;
        return { ok: true, channel: { id: "D1" } };
      },
    },
    views: {
      publish: async () => {
        calls.published += 1;
        return { ok: true };
      },
    },
  };
  return { client: client as unknown as WebClient, calls };
}

function runtime(options: {
  client: WebClient;
  slack: SlackAccountDeps;
  log?: (message: string) => void;
}): CommandRuntime {
  const emptyList = { entries: [], unreadable: 0 };
  const prefs = {
    getModel: () => null,
    getFooter: () => null,
    getEffort: () => null,
  };
  const usage = {
    totalsFor: () => ({
      runs: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      billedCostUsd: 0,
      notionalCostUsd: 0,
      generationMs: 0,
      timedOutputTokens: 0,
      failed: 0,
      stopped: 0,
      estimatedRuns: 0,
    }),
    topModel: () => null,
    dailyOutputTokens: () => [],
  };
  const users = { readCredential: async () => ({ state: "missing" as const }) };
  const memory = { list: async () => emptyList };
  const schedules = { listForUser: async () => [] };
  const sessions = { countForUser: () => 0, get: () => null, delete: async () => false };

  return new CommandRuntime({
    client: options.client,
    users: users as never,
    sessions: sessions as never,
    prefs: prefs as never,
    uids: {} as never,
    usage: usage as never,
    memory: memory as never,
    schedules: schedules as never,
    approvals: new ApprovalRegistry(),
    runs: new RunRegistry(),
    status: new StatusSetter(options.client, () => undefined),
    modelPolicy: buildModelPolicy({}),
    allowedUsers: new Set(),
    allowedCredentialTypes: new Set(["api"]),
    adminUsers: new Set(),
    statsFooterMode: "compact",
    showCostMode: "api",
    slackBotToken: "xoxb-fake-bot-token",
    workspacesDir: "/tmp",
    log: options.log ?? (() => undefined),
    botIdentity: () => ({ userId: "UBOT", teamId: "T1", enterpriseId: "" }),
    schedulerRefresh: () => undefined,
    enqueueRun: async () => ({ status: "ok", model: null }),
    slack: options.slack,
  });
}

function accountDeps(overrides: Partial<SlackAccountDeps> = {}): SlackAccountDeps {
  const status: SlackTokenStatus = {
    state: "connected",
    scopes: ["search:read.public"],
    missingScopes: [],
    teamId: "T1",
    enterpriseId: null,
    connectedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: null,
    expiring: false,
    canRefresh: false,
  };
  return {
    enabled: true,
    status: async () => status,
    createConnectUrl: async () => ({ ok: true, url: CONNECT_URL }),
    disconnect: async () => ({
      state: "revoked",
      revoked: true,
      removed: true,
      existed: true,
    }),
    ...overrides,
  };
}

function context() {
  return {
    channel: "C1",
    threadTs: "1.0",
    triggerTs: "1.0",
    userId: "U1",
    channelType: "channel",
    isDm: false,
    teamId: "T1",
    files: [],
  };
}

test("!slack connect: the link is ephemeral to the requester, never posted", async () => {
  const { client, calls } = slackClient();
  const service = runtime({ client, slack: accountDeps() });
  const result = await service.runBangCommand({ kind: "slack", argument: "connect" }, context());
  assert.equal(result.status, "done");
  assert.equal(calls.ephemeral.length, 1);
  const ephemeral = calls.ephemeral[0]!;
  assert.equal(ephemeral.user, "U1");
  assert.equal(ephemeral.channel, "C1");
  assert.deepEqual(validateBlocks(ephemeral.blocks), []);
  assert.match(JSON.stringify(ephemeral.blocks), /slack\.com\/oauth\/v2_user\/authorize/);
  // Nothing was posted where anyone else could see it.
  assert.equal(calls.posted.length, 0);
});

test("!slack connect: falls back to a DM when an ephemeral message is refused", async () => {
  const { client, calls } = slackClient({ ephemeralFails: true });
  const service = runtime({ client, slack: accountDeps() });
  await service.runBangCommand({ kind: "slack", argument: "connect" }, context());
  assert.equal(calls.opened, 1);
  assert.equal(calls.posted.length, 1);
  assert.equal(calls.posted[0]!.channel, "D1");
  assert.match(JSON.stringify(calls.posted[0]!.blocks), /slack\.com\/oauth\/v2_user\/authorize/);
});

test("!slack connect: no URL means no link button, and nothing leaks", async () => {
  const { client, calls } = slackClient();
  const service = runtime({
    client,
    slack: accountDeps({ createConnectUrl: async () => ({ ok: false, reason: "disabled" }) }),
  });
  await service.runBangCommand({ kind: "slack", argument: "connect" }, context());
  assert.equal(calls.ephemeral.length, 1);
  assert.equal(JSON.stringify(calls.ephemeral[0]!.blocks).includes("oauth/v2_user"), false);
});

test("!slack disconnect: revokes, replies and republishes Home", async () => {
  const { client, calls } = slackClient();
  let disconnected = 0;
  const service = runtime({
    client,
    slack: accountDeps({
      disconnect: async () => {
        disconnected += 1;
        return { state: "revoked", revoked: true, removed: true, existed: true };
      },
    }),
  });
  await service.runBangCommand({ kind: "slack", argument: "disconnect" }, context());
  assert.equal(disconnected, 1);
  assert.match(String(calls.ephemeral[0]!.text), /revoked in Slack and deleted here/);
  assert.equal(calls.published, 1);
});

test("!slack disconnect: an unconfirmed revocation is reported honestly, with how to remove access", async () => {
  const { client, calls } = slackClient();
  const service = runtime({
    client,
    slack: accountDeps({
      disconnect: async () => ({ state: "pending", revoked: false, removed: true, existed: true }),
    }),
  });
  await service.runBangCommand({ kind: "slack", argument: "disconnect" }, context());
  const text = String(calls.ephemeral[0]!.text);
  // It must not claim a revocation Slack never confirmed…
  assert.equal(/revoked and deleted/.test(text), false, text);
  assert.match(text, /did not confirm/);
  // …and it must say how to remove the app's access, and that retries continue.
  assert.match(text, /Manage apps/);
  assert.match(text, /keep retrying/);
});

test("!slack status (and bare !slack) show the status", async () => {
  const { client, calls } = slackClient();
  const service = runtime({ client, slack: accountDeps() });
  await service.runBangCommand({ kind: "slack", argument: "status" }, context());
  await service.runBangCommand({ kind: "slack", argument: "" }, context());
  assert.equal(calls.ephemeral.length, 2);
  for (const call of calls.ephemeral) {
    assert.match(JSON.stringify(call.blocks), /connected as you/i);
    assert.deepEqual(validateBlocks(call.blocks), []);
  }
});

test("!slack: a disabled feature says so and an unknown verb shows usage", async () => {
  const { client, calls } = slackClient();
  const service = runtime({ client, slack: accountDeps({ enabled: false }) });
  await service.runBangCommand({ kind: "slack", argument: "" }, context());
  assert.match(String(calls.ephemeral[0]!.text), /not configured/);

  const second = runtime({ client, slack: accountDeps() });
  await second.runBangCommand({ kind: "slack", argument: "please" }, context());
  assert.match(String(calls.ephemeral[1]!.text), /!slack connect/);
});
