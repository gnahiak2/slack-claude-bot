import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { WebClient } from "@slack/web-api";

import type { RunQueryParams, RunQueryResult } from "../src/agent.ts";
import { ApprovalRegistry } from "../src/approvals.ts";
import { parseKeysFile } from "../src/keys.ts";
import { RunRegistry, StatusSetter } from "../src/live.ts";
import { MemoryStore } from "../src/memory.ts";
import { buildModelPolicy } from "../src/models.ts";
import { PrefsStore } from "../src/prefs.ts";
import { RunService, type QueryFn } from "../src/runService.ts";
import {
  createScheduledRunner,
  notifyScheduleDisabled,
  scheduledHeaderText,
} from "../src/scheduledRunner.ts";
import { ScheduleStore, type ClaimedJob } from "../src/schedules.ts";
import { SerialQueue } from "../src/serialQueue.ts";
import { SessionStore, UserStore } from "../src/store.ts";
import { UsageStore } from "../src/usage.ts";
import { UidStore } from "../src/uids.ts";
import { hexKey } from "./helpers.ts";

const RING = parseKeysFile(`k1:${hexKey(1)}\n`);
const TOKEN = "sk-ant-api03-scheduled-runner-test-token";

interface Call {
  method: string;
  args: Record<string, any>;
}

function fakeSlack(options: { members?: string[] } = {}) {
  const calls: Call[] = [];
  let ts = 1_700_000_000;
  const record = (method: string, args: Record<string, any>) => {
    calls.push({ method, args: { ...args } });
  };
  const client = {
    chat: {
      postMessage: async (args: Record<string, any>) => {
        record("chat.postMessage", args);
        ts += 1;
        return { ok: true, ts: `${ts}.000100` };
      },
      update: async (args: Record<string, any>) => {
        record("chat.update", args);
        return { ok: true };
      },
      delete: async (args: Record<string, any>) => {
        record("chat.delete", args);
        return { ok: true };
      },
    },
    conversations: {
      open: async (args: Record<string, any>) => {
        record("conversations.open", args);
        return { ok: true, channel: { id: "D_OWNER" } };
      },
      info: async (args: Record<string, any>) => {
        record("conversations.info", args);
        return {
          ok: true,
          channel: {
            id: args.channel,
            name: "general",
            is_private: false,
            is_member: true,
          },
        };
      },
      members: async (args: Record<string, any>) => {
        record("conversations.members", args);
        return {
          ok: true,
          members: options.members ?? ["U1", "UBOT"],
          response_metadata: {},
        };
      },
      replies: async (args: Record<string, any>) => {
        record("conversations.replies", args);
        return { ok: true, messages: [], response_metadata: {} };
      },
    },
    users: {
      info: async (args: Record<string, any>) => {
        record("users.info", args);
        return {
          ok: true,
          user: { id: args.user, team_id: "T1", is_restricted: false },
        };
      },
      conversations: async (args: Record<string, any>) => {
        record("users.conversations", args);
        const members = options.members ?? ["U1", "UBOT"];
        const channels = members.includes(String(args.user))
          ? [{ id: "C1", name: "general", is_private: false, is_member: true }]
          : [];
        return { ok: true, channels, response_metadata: {} };
      },
    },
    assistant: {
      threads: {
        setStatus: async () => {
          throw new Error("method_not_supported_for_channel_type");
        },
      },
    },
  };
  return { client: client as unknown as WebClient, calls };
}

function usageSample(): NonNullable<RunQueryResult["usage"]> {
  return {
    inputTokens: 50,
    outputTokens: 10,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.001,
    turns: 1,
    apiDurationMs: 50,
    generationMs: 25,
    timedOutputTokens: 10,
    models: [],
  };
}

async function setup(
  query: QueryFn,
  options: { token?: string | null; members?: string[] } = {},
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-sched-run-"));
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
  if (options.token !== null) await users.setToken("U1", options.token ?? TOKEN);

  const { client, calls } = fakeSlack(options);
  const modelPolicy = buildModelPolicy({});
  const runService = new RunService({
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
    allowedCredentialTypes: new Set(["oauth", "api"]),
    modelPolicy,
    statsFooterMode: "compact",
    showCostMode: "api",
    activitySteps: 8,
    streamResponses: false,
    nativeStreaming: false,
    schedulesEnabled: true,
    slackBotToken: "xoxb-test",
    workspacesDir,
    log: () => undefined,
    botIdentity: () => ({ userId: "UBOT", teamId: "T1", enterpriseId: "" }),
  });
  const queue = new SerialQueue();
  const runner = createScheduledRunner({
    client,
    users,
    prefs,
    runService,
    queue,
    allowedCredentialTypes: new Set(["oauth", "api"]),
    modelPolicy,
    log: () => undefined,
    botIdentity: () => ({ userId: "UBOT", teamId: "T1", enterpriseId: "" }),
  });

  const job: ClaimedJob = {
    id: "schedule-1",
    ownerUserId: "U1",
    channel: "C1",
    threadTs: null,
    prompt: "daily deploy check",
    spec: { kind: "daily", time: "09:00" },
    timezone: "UTC",
    scheduledFor: "2026-01-01T09:00:00.000Z",
  };

  return {
    runner,
    job,
    client,
    calls,
    users,
    usage,
    schedules,
    cleanup: async () => {
      if (previousState === undefined) delete process.env.AGENT_STATE_DIR;
      else process.env.AGENT_STATE_DIR = previousState;
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test("scheduled runner: uses the owner's credential and posts a new named message with the answer in its thread", async () => {
  let seen: RunQueryParams | null = null;
  const query: QueryFn = async (params) => {
    seen = params;
    return {
      ok: true,
      aborted: false,
      text: "scheduled answer",
      sessionId: "sess-1",
      totalCostUsd: 0.001,
      model: "claude-actual-model",
      usage: usageSample(),
      errorKind: "none",
    };
  };
  const h = await setup(query);
  try {
    await h.runner(h.job, new AbortController().signal);

    const header = h.calls.find(
      (call) =>
        call.method === "chat.postMessage" &&
        call.args.channel === "C1" &&
        call.args.thread_ts === undefined,
    );
    assert.ok(header, "a new top-level message was posted");
    assert.equal(String(header.args.text), scheduledHeaderText(h.job));
    assert.match(String(header.args.text), /Scheduled task for <@U1>/);
    assert.match(String(header.args.text), /daily deploy check/);

    const answer = h.calls.find(
      (call) =>
        call.method === "chat.postMessage" &&
        call.args.channel === "C1" &&
        typeof call.args.thread_ts === "string",
    );
    assert.ok(answer, "the answer is posted in the new message's thread");
    assert.match(String(answer.args.text), /scheduled answer/);

    assert.ok(seen);
    assert.match(seen!.prompt, /daily deploy check/);
    assert.equal(h.usage.topModel("U1"), "claude-actual-model");
    assert.equal(h.usage.totalsFor("U1", "all").runs, 1);
  } finally {
    await h.cleanup();
  }
});

test("scheduled runner: a missing credential fails and DMs the owner clearly", async () => {
  const query: QueryFn = async () => {
    throw new Error("should not query");
  };
  const h = await setup(query, { token: null });
  try {
    await assert.rejects(() => h.runner(h.job, new AbortController().signal));
    const dm = h.calls.find(
      (call) => call.method === "chat.postMessage" && call.args.channel === "D_OWNER",
    );
    assert.ok(dm, "owner is DMed");
    assert.match(String(dm.args.text), /scheduled task "daily deploy check"/);
    assert.match(String(dm.args.text), /not connected/);
    assert.equal(
      h.calls.filter(
        (call) => call.method === "chat.postMessage" && call.args.channel === "C1",
      ).length,
      0,
      "nothing posted in the channel",
    );
  } finally {
    await h.cleanup();
  }
});

test("scheduled runner: owner no longer in the channel fails and DMs the owner", async () => {
  const query: QueryFn = async () => {
    throw new Error("should not query");
  };
  const h = await setup(query, { members: ["U2", "UBOT"] });
  try {
    await assert.rejects(() => h.runner(h.job, new AbortController().signal));
    const dm = h.calls.find(
      (call) => call.method === "chat.postMessage" && call.args.channel === "D_OWNER",
    );
    assert.ok(dm);
    assert.match(String(dm.args.text), /no longer a member/);
    assert.equal(
      h.calls.filter(
        (call) => call.method === "chat.postMessage" && call.args.channel === "C1",
      ).length,
      0,
    );
  } finally {
    await h.cleanup();
  }
});

test("scheduled runner: a failed agent run rejects so the scheduler counts the failure", async () => {
  const query: QueryFn = async () => ({
    ok: false,
    aborted: false,
    text: "model unavailable",
    sessionId: null,
    totalCostUsd: null,
    model: "claude-actual-model",
    usage: null,
    errorKind: "model",
  });
  const h = await setup(query);
  try {
    await assert.rejects(() => h.runner(h.job, new AbortController().signal));
    assert.equal(h.usage.totalsFor("U1", "all").errors, 1);
  } finally {
    await h.cleanup();
  }
});

test("scheduled runner: a stopped run rejects instead of being counted as ok", async () => {
  const query: QueryFn = async () => ({
    ok: false,
    aborted: true,
    text: "Stopped.",
    sessionId: null,
    totalCostUsd: null,
    model: "claude-actual-model",
    usage: null,
    errorKind: "none",
  });
  const h = await setup(query);
  try {
    await assert.rejects(
      () => h.runner(h.job, new AbortController().signal),
      /stopped/,
    );
  } finally {
    await h.cleanup();
  }
});

test("scheduled runner: an already-aborted signal does not post anything", async () => {
  const query: QueryFn = async () => {
    throw new Error("should not query");
  };
  const h = await setup(query);
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => h.runner(h.job, controller.signal));
    assert.equal(h.calls.length, 0);
  } finally {
    await h.cleanup();
  }
});

test("scheduled disabled notifier: DMs the owner when a task fails three times, not when a one-off completes", async () => {
  const query: QueryFn = async () => {
    throw new Error("unused");
  };
  const h = await setup(query);
  try {
    const created = await h.schedules.create({
      ownerUserId: "U1",
      channel: "C1",
      prompt: "nightly check",
      spec: { kind: "daily", time: "09:00" },
      timezone: "UTC",
    });

    await notifyScheduleDisabled({
      client: h.client,
      schedules: h.schedules,
      notice: {
        id: created.id,
        ownerUserId: "U1",
        channel: "C1",
        threadTs: null,
        reason: "failures",
        failures: 3,
      },
      log: () => undefined,
    });
    const dm = h.calls.find(
      (call) => call.method === "chat.postMessage" && call.args.channel === "D_OWNER",
    );
    assert.ok(dm, "owner is DMed when a task is disabled after failures");
    assert.match(String(dm.args.text), /was paused after 3 failed runs/);
    assert.match(String(dm.args.text), /nightly check/);
    assert.match(String(dm.args.text), /!tasks resume/);

    const before = h.calls.length;
    await notifyScheduleDisabled({
      client: h.client,
      schedules: h.schedules,
      notice: {
        id: created.id,
        ownerUserId: "U1",
        channel: "C1",
        threadTs: null,
        reason: "completed",
        failures: 0,
      },
      log: () => undefined,
    });
    assert.equal(h.calls.length, before, "one-off completion sends no DM");
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// A rate-limited or temporary membership check is retried or skipped, never
// counted as a failed run.
// ---------------------------------------------------------------------------

test("scheduled runner: a rate-limited channel check is retried, then skipped without a failure", async () => {
  let queried = 0;
  const query: QueryFn = async () => {
    queried += 1;
    return {
      ok: true,
      aborted: false,
      text: "answer",
      sessionId: "s",
      totalCostUsd: 0.001,
      model: "claude-opus-5-5",
      usage: usageSample(),
      errorKind: "none",
    };
  };
  const h = await setup(query);
  try {
    const original = h.client.conversations.info.bind(h.client.conversations);
    let calls = 0;
    h.client.conversations.info = (async (args: Record<string, any>) => {
      calls += 1;
      if (calls <= 6) {
        throw Object.assign(new Error("An API error occurred: ratelimited"), {
          code: "slack_webapi_rate_limited_error",
          retryAfter: 0,
        });
      }
      return original(args as never);
    }) as never;

    // Treated as a skipped slot: the scheduler does not see a failure.
    await h.runner(h.job);
    assert.ok(calls >= 3, "the check was retried");
    assert.equal(queried, 0, "no run started");
    assert.ok(
      !h.calls.some((call) => call.method === "chat.postMessage"),
      "nothing was posted for a skipped slot",
    );
  } finally {
    await h.cleanup();
  }
});

test("scheduled runner: an unverifiable membership check skips instead of failing", async () => {
  let queried = 0;
  const query: QueryFn = async () => {
    queried += 1;
    return {
      ok: true,
      aborted: false,
      text: "answer",
      sessionId: "s",
      totalCostUsd: 0.001,
      model: "claude-opus-5-5",
      usage: usageSample(),
      errorKind: "none",
    };
  };
  const h = await setup(query);
  try {
    // users.conversations failing makes the membership answer null ("unknown").
    h.client.users.conversations = (async () => {
      throw new Error("socket hang up");
    }) as never;

    await h.runner(h.job);
    assert.equal(queried, 0);
    assert.ok(!h.calls.some((call) => call.method === "chat.postMessage"));
  } finally {
    await h.cleanup();
  }
});

test("scheduled runner: a definitive non-membership is still a failure", async () => {
  const query: QueryFn = async () => {
    throw new Error("must not run");
  };
  const h = await setup(query, { members: ["UBOT"] });
  try {
    await assert.rejects(() => h.runner(h.job), /no longer in channel/);
  } finally {
    await h.cleanup();
  }
});
