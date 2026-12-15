import "./keepAlive.js";
/**
 * `!slack` parsing and the run wiring for Slack's hosted MCP server: the proxy
 * is attached to the run's MCP servers, and a run that used Slack search does
 * not keep its session (Real-time Search terms: retrieved data is not stored).
 */

import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { WebClient } from "@slack/web-api";

import type { RunQueryParams, RunQueryResult } from "../src/agent.ts";
import { ApprovalRegistry } from "../src/approvals.ts";
import { HELP_TEXT } from "../src/commandViews.ts";
import { parseBangCommand } from "../src/commands.ts";
import { parseKeysFile } from "../src/keys.ts";
import { RunRegistry, StatusSetter } from "../src/live.ts";
import { MemoryStore } from "../src/memory.ts";
import { buildModelPolicy } from "../src/models.ts";
import { PrefsStore } from "../src/prefs.ts";
import { RunService, type QueryFn } from "../src/runService.ts";
import { ScheduleStore } from "../src/schedules.ts";
import { SLACK_MCP_SERVER_NAME, type SlackMcpProxy } from "../src/slackMcpProxy.ts";
import { SessionStore, UserStore, sessionKey } from "../src/store.ts";
import { UsageStore } from "../src/usage.ts";
import { UidStore } from "../src/uids.ts";
import { hexKey } from "./helpers.ts";

const RING = parseKeysFile(`k1:${hexKey(1)}\n`);
const API = "sk-ant-api03-slackcmd-test-token";

test("commands: !slack parses with and without an argument", () => {
  assert.deepEqual(parseBangCommand("!slack"), { kind: "slack", argument: "" });
  assert.deepEqual(parseBangCommand("!slack connect"), { kind: "slack", argument: "connect" });
  assert.deepEqual(parseBangCommand("!slack disconnect"), {
    kind: "slack",
    argument: "disconnect",
  });
  assert.deepEqual(parseBangCommand("!slack status"), { kind: "slack", argument: "status" });
  assert.deepEqual(parseBangCommand("<@U1> !slack status", "U1"), {
    kind: "slack",
    argument: "status",
  });
  // Not a command: it is part of a sentence, or a different word.
  assert.equal(parseBangCommand("!slacking off"), null);
  assert.equal(parseBangCommand("please !slack connect"), null);
});

test("commands: !help lists the Slack account command", () => {
  assert.match(HELP_TEXT, /`!slack`/);
  assert.match(HELP_TEXT, /!slack connect/);
});

function fakeClient(): WebClient {
  const client = {
    chat: {
      postMessage: async () => ({ ok: true, ts: "1.000100" }),
      update: async () => ({ ok: true }),
      postEphemeral: async () => ({ ok: true }),
      delete: async () => ({ ok: true }),
    },
    conversations: {
      info: async () => ({
        ok: true,
        channel: { id: "C1", name: "general", is_private: false, is_member: true },
      }),
      replies: async () => ({ ok: true, messages: [], response_metadata: {} }),
      open: async () => ({ ok: true, channel: { id: "D1" } }),
    },
    users: {
      info: async () => ({ ok: true, user: { id: "U1", team_id: "T1", is_restricted: false } }),
      conversations: async () => ({ ok: true, channels: [], response_metadata: {} }),
    },
    assistant: {
      threads: {
        setStatus: async () => {
          throw new Error("unsupported");
        },
      },
    },
  };
  return client as unknown as WebClient;
}

function okResult(): RunQueryResult {
  return {
    ok: true,
    aborted: false,
    text: "answer",
    sessionId: "session-1",
    totalCostUsd: 0.01,
    model: "claude-opus-5-5",
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0.01,
      turns: 1,
      apiDurationMs: 1,
      generationMs: 1,
      timedOutputTokens: 1,
      models: [],
    },
    errorKind: "none",
  };
}

async function harness(
  options: {
    usedSearch: boolean;
    queryResult?: RunQueryResult;
  },
): Promise<{
  service: RunService;
  sessions: SessionStore;
  seen: RunQueryParams[];
  cleanup(): Promise<void>;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-slackcmd-"));
  const dataDir = path.join(root, "data");
  const workspacesDir = path.join(root, "workspaces");
  const stateDir = path.join(root, "agent-state");
  await fs.mkdir(dataDir, { recursive: true });
  const previousState = process.env.AGENT_STATE_DIR;
  process.env.AGENT_STATE_DIR = stateDir;

  const users = new UserStore(path.join(dataDir, "users.json"), RING);
  const sessions = new SessionStore(path.join(dataDir, "sessions.json"));
  const prefs = new PrefsStore(path.join(dataDir, "prefs.json"));
  const uids = new UidStore(path.join(dataDir, "uids.json"));
  const usage = new UsageStore(path.join(dataDir, "usage.json"));
  const memory = new MemoryStore(path.join(dataDir, "memory.json"), RING);
  const schedules = new ScheduleStore(path.join(dataDir, "schedules.json"), RING);
  await Promise.all([
    users.init(),
    sessions.init(),
    prefs.init(),
    uids.init(),
    usage.init(),
    memory.init(),
    schedules.init(),
  ]);
  await users.setToken("U1", API);

  const seen: RunQueryParams[] = [];
  const query: QueryFn = async (params) => {
    seen.push(params);
    return options.queryResult ?? okResult();
  };

  const client = fakeClient();
  const proxy = {
    server: { type: "sdk", name: SLACK_MCP_SERVER_NAME, instance: {} },
    toolNames: [`mcp__${SLACK_MCP_SERVER_NAME}__slack_search_public`],
    usedSearch: () => options.usedSearch,
    close: async () => undefined,
  } as unknown as SlackMcpProxy;

  const service = new RunService({
    client,
    query,
    users,
    sessions,
    prefs,
    uids,
    usage,
    memory,
    schedules,
    approvals: new ApprovalRegistry(),
    runs: new RunRegistry(),
    status: new StatusSetter(client, () => undefined),
    allowedUsers: new Set(),
    allowedCredentialTypes: new Set(["api"]),
    modelPolicy: buildModelPolicy({}),
    statsFooterMode: "compact",
    showCostMode: "api",
    activitySteps: 8,
    streamResponses: false,
    nativeStreaming: false,
    schedulesEnabled: false,
    slackBotToken: "xoxb-fake-bot-token",
    workspacesDir,
    log: () => undefined,
    botIdentity: () => ({ userId: "UBOT", teamId: "T1", enterpriseId: "" }),
    slackMcp: async () => proxy,
  });

  return {
    service,
    sessions,
    seen,
    cleanup: async () => {
      if (previousState === undefined) delete process.env.AGENT_STATE_DIR;
      else process.env.AGENT_STATE_DIR = previousState;
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

function args() {
  return {
    userId: "U1",
    channel: "D1",
    threadTs: "1.0",
    triggerTs: "1.0",
    teamId: "T1",
    isDm: true,
    channelType: "im",
    text: "search my slack for the launch plan",
    files: [],
  };
}

test("run: the Slack MCP proxy is attached to the run's servers and allowed tools", async () => {
  const test1 = await harness({ usedSearch: false });
  try {
    const result = await test1.service.runPrompt(args());
    assert.equal(result.status, "ok");
    const params = test1.seen[0]!;
    assert.ok(params.mcpServers);
    assert.ok(SLACK_MCP_SERVER_NAME in params.mcpServers!);
    assert.ok(
      params.extraTools?.includes(`mcp__${SLACK_MCP_SERVER_NAME}__slack_search_public`),
    );
    // The session is kept when no Slack search ran.
    assert.notEqual(test1.sessions.get(sessionKey("D1", "1.0", "U1")), null);
  } finally {
    await test1.cleanup();
  }
});

test("run: a run that used Slack search does not keep its session", async () => {
  const test2 = await harness({ usedSearch: true });
  try {
    const result = await test2.service.runPrompt(args());
    assert.equal(result.status, "ok");
    assert.equal(
      test2.sessions.get(sessionKey("D1", "1.0", "U1")),
      null,
      "retrieved Slack data is not carried into a later turn",
    );
  } finally {
    await test2.cleanup();
  }
});

test("run: a proxy that fails to build means no Slack tools, not a failed run", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-slackcmd-fail-"));
  const dataDir = path.join(root, "data");
  const workspacesDir = path.join(root, "workspaces");
  const stateDir = path.join(root, "agent-state");
  await fs.mkdir(dataDir, { recursive: true });
  const previousState = process.env.AGENT_STATE_DIR;
  process.env.AGENT_STATE_DIR = stateDir;
  try {
    const users = new UserStore(path.join(dataDir, "users.json"), RING);
    const sessions = new SessionStore(path.join(dataDir, "sessions.json"));
    await users.init();
    await sessions.init();
    await users.setToken("U1", API);
    const client = fakeClient();
    const seen: RunQueryParams[] = [];
    const service = new RunService({
      client,
      query: async (params) => {
        seen.push(params);
        return okResult();
      },
      users,
      sessions,
      prefs: new PrefsStore(path.join(dataDir, "prefs.json")),
      uids: new UidStore(path.join(dataDir, "uids.json")),
      usage: new UsageStore(path.join(dataDir, "usage.json")),
      memory: new MemoryStore(path.join(dataDir, "memory.json"), RING),
      schedules: new ScheduleStore(path.join(dataDir, "schedules.json"), RING),
      approvals: new ApprovalRegistry(),
      runs: new RunRegistry(),
      status: new StatusSetter(client, () => undefined),
      allowedUsers: new Set(),
      allowedCredentialTypes: new Set(["api"]),
      modelPolicy: buildModelPolicy({}),
      statsFooterMode: "compact",
      showCostMode: "api",
      activitySteps: 8,
      streamResponses: false,
      nativeStreaming: false,
      schedulesEnabled: false,
      slackBotToken: "xoxb-fake-bot-token",
      workspacesDir,
      log: () => undefined,
      botIdentity: () => ({ userId: "UBOT", teamId: "T1", enterpriseId: "" }),
      slackMcp: async () => {
        throw new Error("Slack is down");
      },
    });
    await service.runPrompt(args());
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.mcpServers ? SLACK_MCP_SERVER_NAME in seen[0]!.mcpServers! : false, false);
    assert.equal(
      seen[0]!.extraTools?.some((name) => name.startsWith(`mcp__${SLACK_MCP_SERVER_NAME}__`)),
      false,
    );
  } finally {
    if (previousState === undefined) delete process.env.AGENT_STATE_DIR;
    else process.env.AGENT_STATE_DIR = previousState;
    await fs.rm(root, { recursive: true, force: true });
  }
});
