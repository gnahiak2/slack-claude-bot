import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  McpServerStatus,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { WebClient } from "@slack/web-api";

import type { RunQueryParams, RunQueryResult } from "../src/agent.ts";
import {
  ALWAYS_ACTION_ID,
  ApprovalRegistry,
} from "../src/approvals.ts";
import { BudgetStore, channelBudgetScope, userBudgetScope } from "../src/budget.ts";
import { ChannelConfigStore, formatChannelInstructions } from "../src/channelConfig.ts";
import { ConnectorPermissionStore } from "../src/connectorPermissions.ts";
import { ConnectorStore } from "../src/connectors.ts";
import { parseKeysFile } from "../src/keys.ts";
import { KnowledgeStore } from "../src/knowledge.ts";
import { RunRegistry, StatusSetter } from "../src/live.ts";
import { MemoryStore, personalScope } from "../src/memory.ts";
import { buildModelPolicy } from "../src/models.ts";
import { PrefsStore } from "../src/prefs.ts";
import { ReplyRegistry } from "../src/replyRegistry.ts";

import { RunService, type QueryFn } from "../src/runService.ts";
import { ScheduleStore } from "../src/schedules.ts";
import { SessionStore, UserStore, sessionKey } from "../src/store.ts";
import { UsageStore } from "../src/usage.ts";
import { estimateCostUsd } from "../src/pricing.ts";
import { UidStore } from "../src/uids.ts";
import { hexKey, waitFor } from "./helpers.ts";

const RING = parseKeysFile(`k1:${hexKey(1)}\n`);
const API = "sk-ant-api03-runfeatures-test-token";
const OAUTH = "sk-ant-oat01-runfeatures-test-token";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "ascii");

interface Call {
  method: string;
  args: Record<string, any>;
}

function fakeSlack(options: { members?: Record<string, string[]> } = {}) {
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
        return { ok: true, messages: [], response_metadata: {} };
      },
      info: async (args: Record<string, any>) => {
        record("conversations.info", args);
        return {
          ok: true,
          channel: {
            id: args.channel,
            name: "general",
            is_private: false,
            is_im: args.channel.startsWith("D"),
            is_member: true,
          },
        };
      },
      members: async (args: Record<string, any>) => {
        record("conversations.members", args);
        return {
          ok: true,
          members: options.members?.[args.channel] ?? ["U1", "U2", "UBOT"],
          response_metadata: {},
        };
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
        const members = options.members ?? { C1: ["U1", "U2", "UBOT"] };
        return {
          ok: true,
          channels: Object.entries(members)
            .filter(([, ids]) => ids.includes(String(args.user)))
            .map(([id]) => ({ id, name: "general", is_private: id.startsWith("G") })),
          response_metadata: {},
        };
      },
    },
    files: {
      uploadV2: async (args: Record<string, any>) => {
        record("files.uploadV2", args);
        return { ok: true };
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

function okResult(overrides: Partial<RunQueryResult> = {}): RunQueryResult {
  return {
    ok: true,
    aborted: false,
    text: "answer",
    sessionId: "sess-1",
    totalCostUsd: 0.01,
    model: "claude-opus-5-5",
    usage: usageSample(),
    errorKind: "none",
    ...overrides,
  };
}

async function setup(
  query: QueryFn,
  options: {
    token?: string;
    members?: Record<string, string[]>;
    /** Reproduce a deployment with no connector permission store. */
    withoutPermissionStore?: boolean;
  } = {},
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-runfeat-"));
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
  const budget = new BudgetStore(path.join(dataDir, "budget.json"));
  const channels = new ChannelConfigStore(path.join(dataDir, "channels.json"), RING);
  const connectors = new ConnectorStore(path.join(dataDir, "connectors.json"), RING, {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  const connectorPermissions = new ConnectorPermissionStore(
    path.join(dataDir, "connector-permissions.json"),
  );
  const knowledge = new KnowledgeStore(
    path.join(dataDir, "knowledge.json"),
    path.join(dataDir, "knowledge"),
  );
  const replies = new ReplyRegistry();
  await Promise.all([
    users.init(),
    sessions.init(),
    prefs.init(),
    uids.init(),
    usage.init(),
    memory.init(),
    schedules.init(),
    budget.init(),
    channels.init(),
    connectors.init(),
    connectorPermissions.init(),
    knowledge.init(),
  ]);
  await users.setToken("U1", options.token ?? API);
  await users.setToken("U2", API);

  const { client, calls } = fakeSlack({ members: options.members });
  const approvals = new ApprovalRegistry();
  const runs = new RunRegistry();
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
    approvals,
    runs,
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
    channels,
    budget,
    connectors,
    ...(options.withoutPermissionStore ? {} : { connectorPermissions }),
    knowledge,
    replies,
  });

  return {
    root,
    runs,
    dataDir,
    workspacesDir,
    stateDir,
    service,
    client,
    calls,
    approvals,
    users,
    sessions,
    prefs,
    usage,
    memory,
    schedules,
    budget,
    channels,
    connectors,
    connectorPermissions,
    knowledge,
    replies,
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

async function collectPrompt(
  input: RunQueryParams["prompt"],
): Promise<SDKUserMessage[]> {
  const messages: SDKUserMessage[] = [];
  assert.notEqual(typeof input, "string");
  for await (const message of input as AsyncIterable<SDKUserMessage>) {
    messages.push(message);
  }
  return messages;
}

test("runService: images/PDFs are passed through promptContent in addition to saving; skipped files are reported to the user", async () => {
  const previousFetch = globalThis.fetch;
  let seen: RunQueryParams | null = null;
  const query: QueryFn = async (params) => {
    seen = params;
    return okResult();
  };
  const h = await setup(query);
  try {
    globalThis.fetch = (async (url: string) => {
      if (String(url).endsWith("a.png")) return new Response(PNG, { status: 200 });
      if (String(url).endsWith("b.pdf")) return new Response(PDF, { status: 200 });
      if (String(url).endsWith("c.txt")) return new Response(Buffer.from("plain text"), { status: 200 });
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await h.service.runPrompt(
      promptArgs({
        files: [
          {
            name: "a.png",
            mimetype: "image/png",
            size: PNG.byteLength,
            url_private_download: "https://files.slack.com/files-pri/T-a.png",
          },
          {
            name: "b.pdf",
            mimetype: "application/pdf",
            size: PDF.byteLength,
            url_private_download: "https://files.slack.com/files-pri/T-b.pdf",
          },
          {
            name: "c.txt",
            mimetype: "text/plain",
            size: 10,
            url_private_download: "https://files.slack.com/files-pri/T-c.txt",
          },
        ],
      }),
    );
    assert.equal(result.status, "ok");
    assert.ok(seen);
    assert.notEqual(typeof seen!.prompt, "string", "media should use SDK content blocks");
    const messages = await collectPrompt(seen!.prompt);
    const content = messages[0]!.message.content as Array<Record<string, any>>;
    const image = content.find((block) => block.type === "image");
    const document = content.find((block) => block.type === "document");
    assert.equal(image?.source?.media_type, "image/png");
    assert.equal(image?.source?.type, "base64");
    assert.equal(document?.source?.media_type, "application/pdf");
    const textBlock = content.find((block) => block.type === "text");
    assert.match(String(textBlock?.text), /uploads\/1\.0\/a\.png/);
    assert.match(String(textBlock?.text), /not attached inline/);
    assert.match(String(textBlock?.text), /c\.txt/);

    // Also saved to the workspace.
    const saved = await fs.readdir(
      path.join(h.workspacesDir, "U1", "uploads", "1.0"),
    );
    assert.ok(saved.includes("a.png"));
    assert.ok(saved.includes("b.pdf"));
    assert.ok(saved.includes("c.txt"));

    // The user was told about the skipped file in Slack.
    const notice = h.calls.find(
      (call) =>
        call.method === "chat.postMessage" &&
        call.args.channel === "D1" &&
        String(call.args.text).includes("attached inline"),
    );
    assert.ok(notice);
    assert.match(String(notice!.args.text), /c\.txt/);

    // A retry can build a fresh prompt iterable.
    assert.ok(seen!.buildPrompt);
    const rebuilt = await collectPrompt(seen!.buildPrompt!());
    assert.equal(rebuilt.length, 1);
  } finally {
    globalThis.fetch = previousFetch;
    await h.cleanup();
  }
});

test("runService: channel default model/effort and instructions apply; user preferences win", async () => {
  const seen: RunQueryParams[] = [];
  const query: QueryFn = async (params) => {
    seen.push(params);
    return okResult();
  };
  const h = await setup(query);
  try {
    await h.channels.update(
      "C1",
      {
        instructions: "Always answer in metric units.",
        defaultModel: "claude-sonnet-5-5",
        defaultEffort: "high",
      },
      "U1",
    );

    await h.service.runPrompt(
      promptArgs({
        channel: "C1",
        isDm: false,
        channelType: "channel",
        text: "question",
      }),
    );
    assert.equal(seen[0]!.model, "claude-sonnet-5-5");
    assert.equal(seen[0]!.effort, "high");
    assert.ok(seen[0]!.prompt.includes("<channel-instructions>"));
    assert.ok(seen[0]!.prompt.includes("Always answer in metric units."));
    assert.ok(seen[0]!.prompt.includes(formatChannelInstructions("Always answer in metric units.")));

    // Scheduled runs get the channel instructions/defaults too.
    await h.service.runPrompt(
      promptArgs({
        channel: "C1",
        isDm: false,
        channelType: "channel",
        text: "scheduled task",
        scheduled: true,
      }),
    );
    assert.equal(seen[1]!.model, "claude-sonnet-5-5");
    assert.equal(seen[1]!.effort, "high");
    assert.ok(seen[1]!.prompt.includes("Always answer in metric units."));

    // User preference wins over the channel defaults.
    await h.prefs.setModel("U1", "claude-haiku-5-5");
    await h.prefs.setEffort("U1", "low");
    await h.service.runPrompt(
      promptArgs({
        channel: "C1",
        isDm: false,
        channelType: "channel",
        text: "question 2",
      }),
    );
    assert.equal(seen[2]!.model, "claude-haiku-5-5");
    assert.equal(seen[2]!.effort, "low");
  } finally {
    await h.cleanup();
  }
});

test("runService: budgets check before runs, pass maxBudgetUsd, record after, warn at 75/90 and block with an explanation", async () => {
  const seen: RunQueryParams[] = [];
  let runCost = 0.04;
  const query: QueryFn = async (params) => {
    seen.push(params);
    return okResult({ totalCostUsd: runCost });
  };
  const h = await setup(query, { token: OAUTH });
  try {
    await h.budget.setLimit(userBudgetScope("U1"), 0.05);
    const first = await h.service.runPrompt(promptArgs());
    assert.equal(first.status, "ok");
    assert.equal(seen[0]!.maxBudgetUsd, 0.05);
    assert.equal((await h.budget.snapshot(userBudgetScope("U1"))).spentUsd, 0.04);
    const warn75 = h.calls.find(
      (call) => call.method === "chat.postMessage" && String(call.args.text).includes("75%"),
    );
    assert.ok(warn75, "75% warning posted");
    assert.match(String(warn75!.args.text), /notional estimate/);

    runCost = 0.02;
    const second = await h.service.runPrompt(promptArgs({ threadTs: "1.1" }));
    assert.equal(second.status, "ok");
    assert.equal(seen[1]!.maxBudgetUsd, 0.01);
    const warn90 = h.calls.find(
      (call) => call.method === "chat.postMessage" && String(call.args.text).includes("90%"),
    );
    assert.ok(warn90, "90% warning posted");

    const third = await h.service.runPrompt(promptArgs({ threadTs: "1.2" }));
    assert.equal(third.status, "refused");
    assert.equal(seen.length, 2, "blocked run never calls Claude");
    assert.match(third.message ?? "", /used up/);
    assert.match(third.message ?? "", /notional estimate/);
    const refusal = h.calls
      .filter((call) => call.method === "chat.postMessage" && call.args.thread_ts === "1.2")
      .at(-1);
    assert.match(String(refusal?.args.text), /Monthly budget/);

    // Warnings were posted once per threshold only.
    const count75 = h.calls.filter(
      (call) => call.method === "chat.postMessage" && String(call.args.text).includes("75% of"),
    ).length;
    assert.equal(count75, 1);
  } finally {
    await h.cleanup();
  }
});

test("runService: channel budget and scheduled budget blocks are enforced", async () => {
  const seen: RunQueryParams[] = [];
  const query: QueryFn = async (params) => {
    seen.push(params);
    return okResult({ totalCostUsd: 0.02 });
  };
  const h = await setup(query);
  try {
    await h.channels.update(
      "C1",
      { monthlyBudgetUsd: 0.02 },
      "U1",
    );
    const first = await h.service.runPrompt(
      promptArgs({
        channel: "C1",
        isDm: false,
        channelType: "channel",
        text: "work",
      }),
    );
    assert.equal(first.status, "ok");
    assert.equal((await h.budget.snapshot(channelBudgetScope("C1"), { limitUsd: 0.02 })).spentUsd, 0.02);

    const blocked = await h.service.runPrompt(
      promptArgs({
        channel: "C1",
        isDm: false,
        channelType: "channel",
        text: "scheduled work",
        threadTs: "2.0",
        triggerTs: "2.0",
        scheduled: true,
      }),
    );
    assert.equal(blocked.status, "refused");
    assert.match(blocked.message ?? "", /channel's monthly budget/);
    assert.equal(seen.length, 1, "scheduled blocked run never calls Claude");
  } finally {
    await h.cleanup();
  }
});

test("runService: channel knowledge is a root-controlled per-run snapshot only for verified channel members", async () => {
  const seen: RunQueryParams[] = [];
  let snapshotPath = "";
  let snapshotText = "";
  let snapshotMode = 0;
  const query: QueryFn = async (params) => {
    seen.push(params);
    if (typeof params.prompt === "string") {
      const match = /`([^`]*knowledge[^`]*guide\.md)`/.exec(params.prompt);
      if (match?.[1]) {
        snapshotPath = match[1];
        snapshotText = await fs.readFile(snapshotPath, "utf8");
        snapshotMode = (await fs.stat(snapshotPath)).mode & 0o777;
      }
    }
    return okResult();
  };
  const h = await setup(query, {
    members: {
      C1: ["U1", "UBOT"],
      C2: ["UBOT", "U2"],
    },
  });
  try {
    const entry = await h.knowledge.add("C1", "U1", "guide.md", Buffer.from("# Guide\nsecret sauce"));
    const c1 = await h.service.runPrompt(
      promptArgs({
        channel: "C1",
        isDm: false,
        channelType: "channel",
        text: "use knowledge",
      }),
    );
    assert.equal(c1.status, "ok");
    assert.ok(seen[0]!.prompt.includes("guide.md"));
    assert.ok(seen[0]!.prompt.includes("untrusted reference data"));
    assert.ok(seen[0]!.prompt.includes("root-controlled"));
    assert.ok(snapshotPath.includes(`${path.sep}knowledge${path.sep}`));
    assert.ok(!snapshotPath.startsWith(h.workspacesDir), "not under an agent-writable workspace");
    assert.equal(snapshotText, "# Guide\nsecret sauce");
    assert.equal(snapshotMode, 0o440, "snapshot file is read-only");
    await assert.rejects(() => fs.stat(snapshotPath), "cleaned up after the run");

    // U1 is not a member of C2: no C1 knowledge and no snapshot appears.
    await h.service.runPrompt(
      promptArgs({
        channel: "C2",
        isDm: false,
        channelType: "channel",
        text: "other channel",
      }),
    );
    assert.ok(!seen[1]!.prompt.includes("guide.md"));
    assert.ok(!seen[1]!.prompt.includes("root-controlled snapshot"));

    // A DM gets no snapshot either.
    await h.service.runPrompt(promptArgs({ text: "dm" }));
    assert.ok(!seen[2]!.prompt.includes("guide.md"));

    // U2 is not a member of C1 (they have a token and get an answer, but no knowledge).
    const u2 = await h.service.runPrompt(
      promptArgs({
        userId: "U2",
        channel: "C1",
        isDm: false,
        channelType: "channel",
        text: "let me see",
      }),
    );
    assert.equal(u2.status, "ok");
    assert.ok(!seen[3]!.prompt.includes(entry.name));
    assert.ok(!seen[3]!.prompt.includes("root-controlled snapshot"));
  } finally {
    await h.cleanup();
  }
});

test("runService: connectors are passed to that user's query with an approval hook, and scheduled runs only allow always-allowed tools", async () => {
  const seen: RunQueryParams[] = [];
  let hookPromise: Promise<unknown> | null = null;
  const query: QueryFn = async (params) => {
    seen.push(params);
    if (params.extraPreToolUseHooks?.length) {
      hookPromise = params.extraPreToolUseHooks[0]!(
        {
          hook_event_name: "PreToolUse",
          tool_name: "mcp__stub__write_thing",
          tool_input: { value: 1 },
          tool_use_id: "t1",
          session_id: "s",
          transcript_path: "/tmp/t",
          cwd: "/w",
        } as never,
        "t1",
        { signal: new AbortController().signal } as never,
      );
      await hookPromise;
    }
    return okResult();
  };
  const h = await setup(query);
  try {
    await h.connectors.add("U1", {
      name: "stub",
      transport: "http",
      url: "https://mcp.example.com/mcp",
      authHeader: { name: "Authorization", value: "Bearer connector-secret" },
    });
    await h.connectors.add("U2", {
      name: "other",
      transport: "http",
      url: "https://mcp.example.org/mcp",
    });

    const run = h.service.runPrompt(promptArgs());
    // Wait for the connector approval card posted by the hook (time-bounded).
    await waitFor(
      () => h.calls.some((c) => String(c.args.text).includes("connector tool")),
      "the connector approval card to be posted",
    );
    const card = h.calls.find((call) =>
      JSON.stringify(call.args).includes(ALWAYS_ACTION_ID),
    );
    assert.ok(card, "connector approval card posted");
    const actions = (card!.args.blocks as Array<Record<string, any>>).find(
      (block) => block.type === "actions",
    );
    const id = String(
      actions.elements.find((e: any) => e.action_id === ALWAYS_ACTION_ID).value,
    );
    assert.equal(h.approvals.decide(id, "U2", "approve"), "not-yours");
    assert.equal(h.approvals.decide(id, "U1", "approve"), "approved");
    const result = await run;
    assert.equal(result.status, "ok");
    assert.ok(hookPromise);

    const params = seen[0]!;
    assert.equal((params.mcpServers as any).stub.type, "http");
    assert.equal((params.mcpServers as any).stub.url, "https://mcp.example.com/mcp");
    assert.equal((params.mcpServers as any).other, undefined, "another user's connector is never included");
    assert.equal((params.mcpServers as any).slack.type, "sdk");
    assert.equal(params.extraPreToolUseHooks?.length, 1);
    assert.ok(typeof params.onMcpServerStatus === "function");
    // Read-only annotations flow into the hook (without calling the approval card).
    params.onMcpServerStatus?.([
      {
        name: "stub",
        status: "connected",
        tools: [{ name: "read_thing", annotations: { readOnly: true } }],
      },
    ] as McpServerStatus[]);
    // Plugins include the bundled skills plugin.
    assert.ok(params.plugins?.some((plugin) => plugin.path.includes("slack-skills")));

    // Scheduled run with the same connector: not always allowed -> denied silently (no card).
    await h.connectorPermissions.allowTool("U1", "stub", "write_thing");
    const cardsBefore = h.calls.filter((c) =>
      JSON.stringify(c.args).includes(ALWAYS_ACTION_ID),
    ).length;
    const scheduled = await h.service.runPrompt(
      promptArgs({
        channel: "C1",
        isDm: false,
        channelType: "channel",
        text: "sched",
        scheduled: true,
        threadTs: "9.0",
        triggerTs: "9.0",
      }),
    );
    assert.equal(scheduled.status, "ok");
    // Always-allowed tool did not post a card and the hook was still supplied.
    const cardsAfter = h.calls.filter((c) =>
      JSON.stringify(c.args).includes(ALWAYS_ACTION_ID),
    ).length;
    assert.equal(cardsAfter, cardsBefore);
    assert.equal(seen[1]!.extraPreToolUseHooks?.length, 1);
  } finally {
    await h.cleanup();
  }
});

test("runService: research writes/uploads a report file plus a short summary", async () => {
  let seen: RunQueryParams | null = null;
  let reportRelPath = "";
  const query: QueryFn = async (params) => {
    seen = params;
    // The run chooses its own report path; the model writes exactly there.
    const match = /\`(reports\/research-[A-Za-z0-9_-]+\.md)\`/.exec(String(params.prompt));
    assert.ok(match, "prompt names a per-run report path");
    reportRelPath = match![1]!;
    const report = path.join(params.agent.workspaceDir, reportRelPath);
    await fs.mkdir(path.dirname(report), { recursive: true });
    await fs.writeFile(report, "# Report\n\n## Sources\n1. https://example.com\n");
    return okResult({ text: "- finding one\n- finding two" });
  };
  const h = await setup(query);
  try {
    const result = await h.service.runPrompt(
      promptArgs({ text: "what is new?", research: true }),
    );
    assert.equal(result.status, "ok");
    assert.ok(seen);
    assert.match(seen!.prompt, /researcher subagent/);
    assert.match(seen!.prompt, /reports\/research-[A-Za-z0-9_-]+\.md/);
    assert.ok(reportRelPath.startsWith("reports/research-"));
    assert.match(seen!.prompt, /## Sources/);
    assert.match(seen!.prompt, /what is new\?/);
    const upload = h.calls.find((call) => call.method === "files.uploadV2");
    assert.ok(upload);
    assert.equal(upload!.args.filename, reportRelPath.split("/")[1]);
    assert.match(Buffer.from(upload!.args.file).toString(), /## Sources/);
    assert.match(String(upload!.args.initial_comment), /Research report for <@U1>/);
    const answer = h.calls.find(
      (call) => call.method === "chat.postMessage" && String(call.args.text).includes("finding one"),
    );
    assert.ok(answer, "short summary posted in the thread");
  } finally {
    await h.cleanup();
  }
});

test("runService: research falls back to uploading the summary if the report file is missing", async () => {
  const query: QueryFn = async () => okResult({ text: "short summary text" });
  const h = await setup(query);
  try {
    const result = await h.service.runPrompt(
      promptArgs({ text: "question", research: true }),
    );
    assert.equal(result.status, "ok");
    const upload = h.calls.find((call) => call.method === "files.uploadV2");
    assert.ok(upload);
    assert.equal(Buffer.from(upload!.args.file).toString(), "short summary text");
    assert.match(String(upload!.args.initial_comment), /Research summary/);
  } finally {
    await h.cleanup();
  }
});

test("runService: forkSession resumes the source session and saves the result under the new thread", async () => {
  const seen: RunQueryParams[] = [];
  const query: QueryFn = async (params) => {
    seen.push(params);
    return okResult({ sessionId: "sess-forked" });
  };
  const h = await setup(query);
  try {
    const sourceKey = sessionKey("C1", "1.0", "U1");
    await h.sessions.set(sourceKey, "sess-source", "U1");
    const result = await h.service.runPrompt(
      promptArgs({
        channel: "C1",
        threadTs: "2.0",
        triggerTs: "2.0",
        isDm: false,
        channelType: "channel",
        text: "next step",
        forkSession: true,
        forkFromSessionId: "sess-source",
      }),
    );
    assert.equal(result.status, "ok");
    assert.equal(seen[0]!.resumeSessionId, "sess-source");
    assert.equal(seen[0]!.forkSession, true);
    assert.equal(h.sessions.get(sourceKey)?.sessionId, "sess-source");
    assert.equal(
      h.sessions.get(sessionKey("C1", "2.0", "U1"))?.sessionId,
      "sess-forked",
    );
  } finally {
    await h.cleanup();
  }
});

test("runService: answer message ts values are recorded for thumbs-down requester checks", async () => {
  const query: QueryFn = async () => okResult({ text: "the answer" });
  const h = await setup(query);
  try {
    const result = await h.service.runPrompt(promptArgs());
    assert.equal(result.status, "ok");
    const answerCall = h.calls.find(
      (call) =>
        call.method === "chat.postMessage" &&
        String(call.args.text).includes("the answer"),
    );
    assert.ok(answerCall?.args.ts === undefined); // response ts, not args
    const ts = `${1_700_000_001}.000100`;
    const record = h.replies.lookup("D1", ts);
    assert.ok(record, "answer message recorded");
    assert.equal(record!.userId, "U1");
    assert.equal(record!.threadTs, "1.0");
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Silent refusals, cost estimates, early run registration, fail-closed
// connectors and per-run research reports.
// ---------------------------------------------------------------------------

test("runService: an unmentioned run refuses silently and starts no work", async () => {
  let queried = 0;
  const query: QueryFn = async () => {
    queried += 1;
    return okResult();
  };
  const h = await setup(query);
  try {
    // Not connected: the classic refusal.
    await h.users.deleteToken("U1");
    const before = h.calls.length;
    const result = await h.service.runPrompt(
      promptArgs({ channel: "C1", isDm: false, channelType: "channel", unmentioned: true }),
    );
    assert.equal(result.status, "refused");
    assert.equal(result.message !== undefined, true);
    assert.equal(queried, 0, "no Claude work started");
    const posted = h.calls
      .slice(before)
      .filter((call) => call.method === "chat.postMessage");
    assert.deepEqual(posted, [], "nothing was posted into the conversation");

    // Over budget: also silent, and still no work.
    await h.users.setToken("U1", API);
    await h.budget.setLimit(userBudgetScope("U1"), 1);
    await h.budget.record(userBudgetScope("U1"), { costUsd: 5, billed: true });
    const beforeBudget = h.calls.length;
    const blocked = await h.service.runPrompt(
      promptArgs({ channel: "C1", isDm: false, channelType: "channel", unmentioned: true }),
    );
    assert.equal(blocked.status, "refused");
    assert.equal(queried, 0);
    assert.equal(
      h.calls.slice(beforeBudget).filter((call) => call.method === "chat.postMessage").length,
      0,
    );

    // The same refusal for a mentioned run is posted (the user asked).
    const mentioned = await h.service.runPrompt(
      promptArgs({ channel: "C1", isDm: false, channelType: "channel", threadTs: "2.0" }),
    );
    assert.equal(mentioned.status, "refused");
    assert.ok(
      h.calls.some(
        (call) =>
          call.method === "chat.postMessage" &&
          String(call.args.text).includes("budget"),
      ),
    );
  } finally {
    await h.cleanup();
  }
});

test("pricing: unknown models are priced at the highest tier and rounded up", () => {
  // 1 opus input token at $15/M is $0.000015 exactly; the helper never rounds down.
  const usage = {
    inputTokens: 1,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: null,
    turns: null,
    apiDurationMs: null,
    generationMs: null,
    timedOutputTokens: null,
    models: [],
  };
  assert.equal(estimateCostUsd(usage, "claude-opus-5-5"), 0.000015);
  assert.equal(estimateCostUsd(usage, "some-unknown-model"), 0.000015);
  // Cheap family, then a mixed per-model run (subagent usage included).
  assert.equal(estimateCostUsd(usage, "claude-haiku-5-5"), 0.000001);
  const mixed = {
    ...usage,
    models: [
      {
        model: "claude-opus-5-5",
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: null,
      },
      {
        model: "claude-sonnet-5-5",
        inputTokens: 0,
        outputTokens: 1_000_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: null,
      },
    ],
  };
  assert.equal(estimateCostUsd(mixed, "claude-opus-5-5"), 30);
  assert.equal(estimateCostUsd({ ...usage, models: [], inputTokens: 0 }, "x"), null);
});

test("runService: a stopped run records an estimated cost (Stop cannot evade budgets)", async () => {
  const query: QueryFn = async () =>
    okResult({
      ok: false,
      aborted: true,
      text: "Stopped.",
      totalCostUsd: null,
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: null,
        turns: null,
        apiDurationMs: null,
        generationMs: null,
        timedOutputTokens: null,
        models: [],
      },
    });
  const h = await setup(query);
  try {
    await h.budget.setLimit(userBudgetScope("U1"), 100);
    const result = await h.service.runPrompt(promptArgs());
    assert.equal(result.status, "stopped");

    const snapshot = await h.budget.snapshot(userBudgetScope("U1"));
    // Opus input is $15/M, so a million observed input tokens is at least $15.
    assert.ok(snapshot.spentUsd >= 15, `recorded ${snapshot.spentUsd}`);
    assert.equal(snapshot.estimatedRuns, 1);

    const totals = h.usage.totalsFor("U1", "today");
    assert.equal(totals.stopped, 1);
    assert.equal(totals.estimatedRuns, 1);
    assert.ok(totals.costUsd >= 15);
    // The estimate is labelled in the human-readable budget status.
    const { formatBudgetStatus } = await import("../src/budget.ts");
    assert.match(formatBudgetStatus(snapshot), /estimated cost/);
  } finally {
    await h.cleanup();
  }
});

test("runService: the run is registered before the credential is read, so logout stops it", async () => {
  let queried = 0;
  const query: QueryFn = async () => {
    queried += 1;
    return okResult();
  };
  const h = await setup(query);
  try {
    // Hold the credential read open until the test has stopped the run.
    const original = h.users.getToken.bind(h.users);
    let entered!: () => void;
    let release!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.users.getToken = async (userId: string) => {
      entered();
      await blocked;
      return original(userId);
    };

    const running = h.service.runPrompt(promptArgs());
    await readStarted;
    // The run exists in the registry while it is still preparing.
    assert.equal(h.runs.size, 1);
    assert.equal(h.runs.stopAllForUser("U1"), 1);
    release();

    const result = await running;
    assert.equal(result.status, "stopped");
    assert.equal(queried, 0, "a run stopped while preparing never starts");
    assert.ok(
      h.calls.every(
        (call) =>
          call.method !== "chat.postMessage" ||
          !String(call.args.text).includes("thinking"),
      ),
    );
  } finally {
    await h.cleanup();
  }
});

test("runService: connectors are not loaded when the permission store is missing", async () => {
  let seen: RunQueryParams | null = null;
  const query: QueryFn = async (params) => {
    seen = params;
    return okResult();
  };
  const h = await setup(query, { withoutPermissionStore: true });
  try {
    await h.connectors.add("U1", {
      name: "stub",
      transport: "http",
      url: "https://mcp.example.com/mcp",
    });
    const result = await h.service.runPrompt(promptArgs());
    assert.equal(result.status, "ok");
    assert.ok(seen);
    const servers = Object.keys(seen!.mcpServers ?? {});
    assert.deepEqual(
      servers.filter((name) => name !== "slack"),
      [],
      "no connector server without an approval controller",
    );
    assert.equal(seen!.extraPreToolUseHooks, undefined);
  } finally {
    await h.cleanup();
  }
});

test("runService: each research run uses its own report path", async () => {
  const prompts: string[] = [];
  const query: QueryFn = async (params) => {
    prompts.push(String(params.prompt));
    return okResult({ text: "summary" });
  };
  const h = await setup(query);
  try {
    await h.service.runPrompt(promptArgs({ text: "one", research: true }));
    await h.service.runPrompt(promptArgs({ text: "two", research: true, threadTs: "2.0" }));
    const paths = prompts.map(
      (prompt) => /`(reports\/research-[A-Za-z0-9_-]+\.md)`/.exec(prompt)?.[1] ?? "",
    );
    assert.equal(paths.length, 2);
    assert.ok(paths[0]!.length > 0 && paths[1]!.length > 0);
    assert.notEqual(paths[0], paths[1], "a stale report path is never reused");
  } finally {
    await h.cleanup();
  }
});
