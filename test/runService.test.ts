import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { WebClient } from "@slack/web-api";

import { ApprovalRegistry } from "../src/approvals.ts";
import { parseKeysFile } from "../src/keys.ts";
import { RunRegistry, StatusSetter } from "../src/live.ts";
import {
  MemoryStore,
  channelScope,
  personalScope,
} from "../src/memory.ts";
import { buildModelPolicy } from "../src/models.ts";
import { PrefsStore } from "../src/prefs.ts";
import {
  RunService,
  SEARCH_SESSION_NOTE,
  SHARED_PRIVACY_NOTE,
  type QueryFn,
  type RunServiceDeps,
} from "../src/runService.ts";
import {
  ScheduleStore,
} from "../src/schedules.ts";
import { SerialQueue } from "../src/serialQueue.ts";
import {
  SessionStore,
  UserStore,
  sessionKey,
} from "../src/store.ts";
import { UsageStore } from "../src/usage.ts";
import { UidStore } from "../src/uids.ts";
import type { RunQueryParams, RunQueryResult } from "../src/agent.ts";
import { hexKey } from "./helpers.ts";

const RING = parseKeysFile(`k1:${hexKey(1)}\n`);
const TOKEN = "sk-ant-api03-run-service-test-token";

interface RecordedCall {
  method: string;
  args: Record<string, any>;
}

function fakeSlack(
  replies: unknown[] = [],
  options: { missingScopes?: boolean } = {},
): { client: WebClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  let counter = 1_700_000_000;
  const scopeError = (scope: string): Error =>
    Object.assign(new Error("An API error occurred: missing_scope"), {
      code: "slack_webapi_platform_error",
      data: { ok: false, error: "missing_scope", needed: scope },
    });
  const record = (method: string, args: Record<string, any>) => {
    calls.push({ method, args: args as Record<string, any> });
  };
  const client = {
    chat: {
      postMessage: async (args: Record<string, any>) => {
        record("chat.postMessage", args);
        counter += 1;
        return { ok: true, ts: `${counter}.000100` };
      },
      update: async (args: Record<string, any>) => {
        record("chat.update", args);
        return { ok: true };
      },
      delete: async (args: Record<string, any>) => {
        record("chat.delete", args);
        return { ok: true };
      },
      postEphemeral: async (args: Record<string, any>) => {
        record("chat.postEphemeral", args);
        return { ok: true };
      },
    },
    conversations: {
      open: async (args: Record<string, any>) => {
        record("conversations.open", args);
        return { ok: true, channel: { id: "D99" } };
      },
      replies: async (args: Record<string, any>) => {
        record("conversations.replies", args);
        return { ok: true, messages: replies, response_metadata: {} };
      },
      info: async (args: Record<string, any>) => {
        record("conversations.info", args);
        if (options.missingScopes) throw scopeError("channels:read");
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
        return { ok: true, members: ["U1", "UBOT"], response_metadata: {} };
      },
    },
    users: {
      info: async (args: Record<string, any>) => {
        record("users.info", args);
        return {
          ok: true,
          user: {
            id: args.user,
            team_id: "T1",
            is_restricted: false,
          },
        };
      },
    },
    users: {
      info: async (args: Record<string, any>) => {
        record("users.info", args);
        if (options.missingScopes) throw scopeError("users:read");
        return {
          ok: true,
          user: { id: args.user, team_id: "T1", is_restricted: false },
        };
      },
      conversations: async (args: Record<string, any>) => {
        record("users.conversations", args);
        if (options.missingScopes) throw scopeError("channels:read");
        return {
          ok: true,
          channels: [
            { id: "C1", name: "general", is_private: false, is_member: true },
            { id: "D1", name: "dm", is_im: true, is_member: true },
          ],
          response_metadata: {},
        };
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
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.01,
    turns: 1,
    apiDurationMs: 100,
    generationMs: 50,
    timedOutputTokens: 20,
    models: [],
  };
}

async function makeService(
  query: QueryFn,
  options: {
    userId?: string;
    token?: string | null;
    interactiveTimeoutMs?: number;
    replies?: unknown[];
    missingScopes?: boolean;
    slackMcp?: RunServiceDeps["slackMcp"];
  } = {},
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-run-"));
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
  const userId = options.userId ?? "U1";
  if (options.token !== null) await users.setToken(userId, options.token ?? TOKEN);

  const { client, calls } = fakeSlack(options.replies, {
    ...(options.missingScopes ? { missingScopes: true } : {}),
  });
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
    allowedCredentialTypes: new Set(["oauth", "api"]),
    modelPolicy: buildModelPolicy({}),
    statsFooterMode: "compact",
    showCostMode: "api",
    activitySteps: 8,
    streamResponses: false,
    nativeStreaming: false,
    schedulesEnabled: true,
    slackBotToken: "xoxb-test-token",
    workspacesDir,
    log: () => undefined,
    botIdentity: () => ({ userId: "UBOT", teamId: "T1", enterpriseId: "" }),
    ...(options.interactiveTimeoutMs !== undefined
      ? { interactiveTimeoutMs: options.interactiveTimeoutMs }
      : {}),
    ...(options.slackMcp ? { slackMcp: options.slackMcp } : {}),
  });

  return {
    service,
    client,
    calls,
    users,
    sessions,
    prefs,
    usage,
    memory,
    schedules,
    usageFile: path.join(dataDir, "usage.json"),
    cleanup: async () => {
      if (previousState === undefined) delete process.env.AGENT_STATE_DIR;
      else process.env.AGENT_STATE_DIR = previousState;
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

function promptArgs(overrides: Record<string, unknown> = {}) {
  return {
    userId: "U1",
    channel: "D1",
    threadTs: "1.0",
    triggerTs: "1.0",
    teamId: "T1",
    isDm: true,
    channelType: "im",
    text: "hello",
    files: [],
    ...overrides,
  };
}

test("RunService: a normal run answers, accounts usage under the actual model, and injects memory", async () => {
  let seen: RunQueryParams | null = null;
  const query: QueryFn = async (params) => {
    seen = params;
    return {
      ok: true,
      aborted: false,
      text: "hello back",
      sessionId: "sess-1",
      totalCostUsd: 0.01,
      model: "claude-actual-model",
      usage: usageSample(),
      errorKind: "none",
    };
  };
  const h = await makeService(query);
  try {
    await h.memory.add(personalScope("U1"), "likes tea", "U1");
    await h.memory.add(channelScope("D1"), "should not be used in a 1:1 DM", "U1");

    const result = await h.service.runPrompt(promptArgs());
    assert.equal(result.status, "ok");
    assert.equal(result.model, "claude-actual-model");
    assert.ok(seen);
    assert.match(seen!.prompt, /likes tea/);
    assert.ok(!seen!.prompt.includes("should not be used in a 1:1 DM"));

    const answer = h.calls.find(
      (call) => call.method === "chat.postMessage" && call.args.channel === "D1",
    );
    assert.ok(answer);
    assert.match(String(answer.args.text), /hello back/);
    assert.equal(answer.args.thread_ts, "1.0");

    assert.equal(h.usage.topModel("U1"), "claude-actual-model");
    assert.equal(h.usage.totalsFor("U1", "all").runs, 1);
    assert.equal(h.sessions.get(sessionKey("D1", "1.0", "U1"))?.sessionId, "sess-1");
  } finally {
    await h.cleanup();
  }
});

test("RunService: mentions, DMs and replies still answer when the new scopes are missing", async () => {
  const seen: RunQueryParams[] = [];
  const query: QueryFn = async (params) => {
    seen.push(params);
    return {
      ok: true,
      aborted: false,
      text: "hello back",
      sessionId: `sess-${seen.length}`,
      totalCostUsd: null,
      model: "claude-opus-5-5",
      usage: usageSample(),
      errorKind: "none",
    };
  };
  const h = await makeService(query, { missingScopes: true });
  try {
    // A DM, a shared-channel mention, and a reply in an existing thread.
    assert.equal((await h.service.runPrompt(promptArgs())).status, "ok");
    assert.equal(
      (
        await h.service.runPrompt(
          promptArgs({
            channel: "C1",
            threadTs: "2.0",
            triggerTs: "2.0",
            isDm: false,
            channelType: "channel",
          }),
        )
      ).status,
      "ok",
    );
    assert.equal(
      (
        await h.service.runPrompt(
          promptArgs({
            channel: "C1",
            threadTs: "2.0",
            triggerTs: "2.1",
            isDm: false,
            channelType: "channel",
          }),
        )
      ).status,
      "ok",
    );
    assert.equal(seen.length, 3);

    const posts = h.calls.filter((call) => call.method === "chat.postMessage");
    const answers = posts.filter((call) => String(call.args.text).includes("hello back"));
    assert.equal(answers.length, 3, "each run posts its answer");
    const publicProblem = posts.find((call) =>
      /approved list|Slack app needs updating|couldn't verify|not connected/i.test(
        String(call.args.text),
      ),
    );
    assert.equal(publicProblem, undefined, "no noisy or refusal message");
  } finally {
    await h.cleanup();
  }
});

test("RunService: resumed sessions get updated notes, and shared channels get the privacy note", async () => {
  let seen: RunQueryParams | null = null;
  const query: QueryFn = async (params) => {
    seen = params;
    return {
      ok: true,
      aborted: false,
      text: "ok",
      sessionId: "sess-resumed",
      totalCostUsd: null,
      model: "claude-opus-5-5",
      usage: usageSample(),
      errorKind: "none",
    };
  };
  const h = await makeService(query);
  try {
    await h.sessions.set(sessionKey("C1", "2.0", "U1"), "sess-old", "U1");
    await h.memory.add(personalScope("U1"), "private note", "U1");
    await h.memory.add(channelScope("C1"), "channel note", "U1");

    const result = await h.service.runPrompt(
      promptArgs({
        channel: "C1",
        threadTs: "2.0",
        triggerTs: "2.0",
        isDm: false,
        channelType: "channel",
      }),
    );
    assert.equal(result.status, "ok");
    assert.ok(seen);
    assert.equal(seen!.resumeSessionId, "sess-old");
    assert.match(seen!.prompt, /private note/, "updated personal notes reach a resumed session");
    assert.match(seen!.prompt, /channel note/);
    assert.ok(seen!.prompt.includes(SHARED_PRIVACY_NOTE));
  } finally {
    await h.cleanup();
  }
});

test("RunService: a resumed session gets messages posted since the last turn", async () => {
  let seen: RunQueryParams | null = null;
  const query: QueryFn = async (params) => {
    seen = params;
    return {
      ok: true,
      aborted: false,
      text: "ok",
      sessionId: "sess-resumed",
      totalCostUsd: null,
      model: "claude-opus-5-5",
      usage: usageSample(),
      errorKind: "none",
    };
  };
  const h = await makeService(query, {
    replies: [
      { ts: "1.000", user: "U1", text: "before the last turn" },
      { ts: "1.002", user: "U2", text: "posted while the session was idle" },
      { ts: "2.000", user: "U1", text: "the new trigger" },
    ],
  });
  try {
    await h.sessions.set(sessionKey("C1", "2.0", "U1"), "sess-old", "U1", "1.001");
    const result = await h.service.runPrompt(
      promptArgs({
        channel: "C1",
        threadTs: "2.0",
        triggerTs: "2.000",
        isDm: false,
        channelType: "channel",
      }),
    );
    assert.equal(result.status, "ok");
    assert.ok(seen);
    assert.match(seen!.prompt, /posted while the session was idle/);
    assert.doesNotMatch(seen!.prompt, /before the last turn/);
    assert.doesNotMatch(seen!.prompt, /the new trigger/);
    assert.match(seen!.prompt, /speaker=user:U2/);
  } finally {
    await h.cleanup();
  }
});

test("RunService: the catch-all failure path records the actual model when known", async () => {
  const query: QueryFn = async (params) => {
    params.onModel?.("claude-actual-after-init");
    throw new Error("the SDK stream exploded");
  };
  const h = await makeService(query);
  try {
    const result = await h.service.runPrompt(promptArgs());
    assert.equal(result.status, "failed");
    assert.equal(result.model, "claude-actual-after-init");
    const storedUsage = JSON.parse(await fs.readFile(h.usageFile, "utf8")) as {
      users: Record<string, { models: Record<string, unknown> }>;
    };
    assert.deepEqual(Object.keys(storedUsage.users.U1?.models ?? {}), [
      "claude-actual-after-init",
    ]);
    const totals = h.usage.totalsFor("U1", "all");
    assert.equal(totals.runs, 1);
    assert.equal(totals.errors, 1);

    const failure = h.calls.find(
      (call) => call.method === "chat.postMessage" && call.args.channel === "D1",
    );
    assert.ok(failure);
    assert.match(String(failure.args.text), /exploded/);
  } finally {
    await h.cleanup();
  }
});

test("RunService: a scheduled run uses the saved model and ignores --model in the prompt", async () => {
  let seen: RunQueryParams | null = null;
  const query: QueryFn = async (params) => {
    seen = params;
    return {
      ok: true,
      aborted: false,
      text: "scheduled answer",
      sessionId: "sess-sched",
      totalCostUsd: null,
      model: "claude-haiku-5-5",
      usage: usageSample(),
      errorKind: "none",
    };
  };
  const h = await makeService(query);
  try {
    await h.prefs.setModel("U1", "claude-haiku-5-5");
    const result = await h.service.runPrompt(
      promptArgs({
        channel: "C1",
        threadTs: "9.0",
        triggerTs: "9.0",
        isDm: false,
        channelType: "channel",
        text: "--model claude-opus-5-5 do the task",
        scheduled: true,
      }),
    );
    assert.equal(result.status, "ok");
    assert.ok(seen);
    assert.equal(seen!.model, "claude-haiku-5-5");
    assert.match(seen!.prompt, /--model claude-opus-5-5 do the task/);
  } finally {
    await h.cleanup();
  }
});

test("RunService: the interactive wall-clock limit aborts a hung run", async () => {
  let sawAbort = false;
  const query: QueryFn = async (params) =>
    new Promise<RunQueryResult>((resolve) => {
      params.abortController?.signal.addEventListener(
        "abort",
        () => {
          sawAbort = true;
          resolve({
            ok: false,
            aborted: true,
            text: "Stopped.",
            sessionId: null,
            totalCostUsd: null,
            model: "claude-opus-5-5",
            usage: null,
            errorKind: "none",
          });
        },
        { once: true },
      );
    });
  const h = await makeService(query, { interactiveTimeoutMs: 20 });
  try {
    const result = await h.service.runPrompt(promptArgs());
    assert.equal(result.status, "stopped");
    assert.equal(sawAbort, true);
  } finally {
    await h.cleanup();
  }
});

test("RunService: an external abort signal stops the run", async () => {
  const controller = new AbortController();
  const query: QueryFn = async (params) => {
    controller.abort();
    return {
      ok: false,
      aborted: params.abortController?.signal.aborted ?? false,
      text: "Stopped.",
      sessionId: null,
      totalCostUsd: null,
      model: "claude-opus-5-5",
      usage: null,
      errorKind: "none",
    };
  };
  const h = await makeService(query);
  try {
    const result = await h.service.runPrompt(
      promptArgs({ abortSignal: controller.signal }),
    );
    assert.equal(result.status, "stopped");
    assert.equal(h.usage.totalsFor("U1", "all").stopped, 1);
  } finally {
    await h.cleanup();
  }
});

// Keep SerialQueue covered here too: scheduled runs share it.
test("SerialQueue: work for one thread is serialized", async () => {
  const queue = new SerialQueue();
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = queue.enqueue("C1:1", async () => {
    order.push("first-start");
    await gate;
    order.push("first-end");
  });
  const second = queue.enqueue("C1:1", async () => {
    order.push("second");
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(order, ["first-start"]);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first-start", "first-end", "second"]);
});

// ---------------------------------------------------------------------------
// A Slack search run: the session goes, the conversation does not
// ---------------------------------------------------------------------------

function fakeProxy(used: boolean): NonNullable<RunServiceDeps["slackMcp"]> {
  return async () =>
    ({
      server: { type: "sdk", name: "slackuser", instance: {} },
      toolNames: [],
      usedSearch: () => used,
      close: async () => undefined,
    }) as never;
}

test("RunService: a search run drops the session but keeps the thread, and says so once", async () => {
  const seen: RunQueryParams[] = [];
  const query: QueryFn = async (params) => {
    seen.push(params);
    return {
      ok: true,
      aborted: false,
      text: "found it",
      sessionId: `sess-${seen.length}`,
      totalCostUsd: null,
      model: "claude-opus-5-5",
      usage: usageSample(),
      errorKind: "none",
    };
  };
  const h = await makeService(query, {
    slackMcp: fakeProxy(true),
    // What Slack returns for the thread: the earlier turn, as a user sees it.
    replies: [
      { ts: "1.0", user: "U1", text: "hello from the thread" },
      { ts: "1.1", user: "UBOT", text: "found it" },
    ],
  });
  try {
    // A thread in a channel, so participation and the thread mark apply.
    await h.service.runPrompt(
      promptArgs({ channel: "C1", channelType: "channel", isDm: false, threadTs: "1.0", triggerTs: "1.0" }),
    );
    assert.equal(h.sessions.get(sessionKey("C1", "1.0", "U1")), null, "the session is not kept");
    // The thread is remembered, so `thread` participation still answers here.
    assert.equal(h.sessions.hasThread("C1", "1.0"), true);
    assert.equal(typeof h.sessions.threadMark("C1", "1.0")?.searchDroppedAt, "string");

    // The user is told once, in the reply, rather than the conversation just
    // disappearing.
    const answer = h.calls
      .filter((call) => call.method === "chat.postMessage" && call.args.channel === "C1")
      .at(-1);
    assert.ok(answer);
    assert.match(String(answer.args.text), /Slack search/);
    assert.match(String(answer.args.text), /read its history back from Slack/);

    // The next message in the thread is answered with the thread fetched from
    // Slack, so the earlier turn is still visible to the model.
    await h.service.runPrompt(
      promptArgs({
        channel: "C1",
        channelType: "channel",
        isDm: false,
        threadTs: "1.0",
        triggerTs: "2.0",
        text: "and then?",
      }),
    );
    assert.ok(
      h.calls.some((call) => call.method === "conversations.replies"),
      "the thread was re-read from Slack",
    );
    assert.match(
      seen[1]!.prompt,
      /hello from the thread/,
      "the earlier message is in the prompt",
    );
  } finally {
    await h.cleanup();
  }
});

test("RunService: a run without search keeps its session (the drop is search-specific)", async () => {
  const query: QueryFn = async () => ({
    ok: true,
    aborted: false,
    text: "no search here",
    sessionId: "sess-keep",
    totalCostUsd: null,
    model: "claude-opus-5-5",
    usage: usageSample(),
    errorKind: "none",
  });
  const h = await makeService(query, { slackMcp: fakeProxy(false) });
  try {
    await h.service.runPrompt(promptArgs());
    assert.equal(h.sessions.get(sessionKey("D1", "1.0", "U1"))?.sessionId, "sess-keep");
    const answer = h.calls.find(
      (call) => call.method === "chat.postMessage" && call.args.channel === "D1",
    );
    assert.equal(String(answer?.args.text).includes(SEARCH_SESSION_NOTE), false);
  } finally {
    await h.cleanup();
  }
});

test("SessionStore: a thread mark survives session deletion and pruning of stale entries", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scb-sessions-"));
  try {
    const file = path.join(dir, "sessions.json");
    const store = new SessionStore(file);
    await store.init();
    await store.set("C1:1.0:U1", "sess-1", "U1");
    assert.equal(store.hasThread("C1", "1.0"), true);
    await store.delete("C1:1.0:U1");
    assert.equal(store.hasThread("C1", "1.0"), false);
    await store.markThread("C1", "1.0", { searchDropped: true });
    assert.equal(store.hasThread("C1", "1.0"), true);

    const reloaded = new SessionStore(file);
    await reloaded.init();
    assert.equal(reloaded.hasThread("C1", "1.0"), true);
    assert.equal(typeof reloaded.threadMark("C1", "1.0")?.searchDroppedAt, "string");

    // Fresh marks survive a prune; an old one does not.
    await reloaded.pruneUnused(SessionStore.MAX_UNUSED_MS, Date.now());
    assert.equal(reloaded.hasThread("C1", "1.0"), true);
    await reloaded.pruneUnused(1, Date.now() + 10);
    assert.equal(reloaded.hasThread("C1", "1.0"), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
