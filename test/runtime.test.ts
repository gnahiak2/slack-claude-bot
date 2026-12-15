import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { WebClient } from "@slack/web-api";

import { ApprovalRegistry } from "../src/approvals.ts";
import { BudgetStore, userBudgetScope } from "../src/budget.ts";
import {
  ChannelConfigStore,
  channelInstructionsBinding,
  formatChannelInstructions,
} from "../src/channelConfig.ts";
import { parseBangCommand } from "../src/commands.ts";
import { CommandRuntime, type CommandContext } from "../src/commandRuntime.ts";
import { ConnectorPermissionStore } from "../src/connectorPermissions.ts";
import { ConnectorStore } from "../src/connectors.ts";
import { parseKeysFile } from "../src/keys.ts";
import { KnowledgeStore, MAX_KNOWLEDGE_FILE_BYTES } from "../src/knowledge.ts";
import { RunRegistry, StatusSetter } from "../src/live.ts";
import {
  LOGIN_SUBMIT_CALLBACK,
  TOKEN_ACTION_ID,
  TOKEN_BLOCK_ID,
} from "../src/login.ts";
import { MemoryStore } from "../src/memory.ts";
import { buildModelPolicy } from "../src/models.ts";
import { PrefsStore } from "../src/prefs.ts";
import { ReplyRegistry } from "../src/replyRegistry.ts";
import type { RunPromptArgs } from "../src/runService.ts";
import { ScheduleStore } from "../src/schedules.ts";
import { registerSlashCommands } from "../src/slashCommands.ts";
import { SessionStore, UserStore, sessionKey } from "../src/store.ts";
import { UsageStore } from "../src/usage.ts";
import { UidStore } from "../src/uids.ts";
import { hexKey } from "./helpers.ts";

const RING = parseKeysFile(`k1:${hexKey(1)}\n`);
const TOKEN = "sk-ant-api03-runtime-test-token";

interface Call {
  method: string;
  args: Record<string, any>;
}

function fakeSlack(options: {
  members?: Record<string, string[]>;
  admins?: Set<string>;
  guests?: Set<string>;
  /** Slack user id that started the thread (`conversations.replies`). */
  threadStarter?: string;
  /** Simulate a Slack app that was installed before the new scopes existed. */
  missingScopes?: boolean;
} = {}) {
  const calls: Call[] = [];
  let ts = 1700000000;
  const scopeError = (scope: string): Error =>
    Object.assign(new Error("An API error occurred: missing_scope"), {
      code: "slack_webapi_platform_error",
      data: { ok: false, error: "missing_scope", needed: scope },
    });
  const record = (method: string, args: Record<string, any>) => {
    calls.push({ method, args });
  };
  const client = {
    chat: {
      postMessage: async (args: Record<string, any>) => {
        record("chat.postMessage", args);
        ts += 1;
        return { ok: true, ts: `1700000000.${ts}` };
      },
      postEphemeral: async (args: Record<string, any>) => {
        record("chat.postEphemeral", args);
        return { ok: true };
      },
      update: async (args: Record<string, any>) => {
        record("chat.update", args);
        return { ok: true };
      },
    },
    conversations: {
      info: async (args: Record<string, any>) => {
        record("conversations.info", args);
        if (options.missingScopes) throw scopeError("channels:read");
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
      open: async (args: Record<string, any>) => {
        record("conversations.open", args);
        return { ok: true, channel: { id: "D999" } };
      },
      replies: async (args: Record<string, any>) => {
        record("conversations.replies", args);
        return {
          ok: true,
          messages: options.threadStarter
            ? [{ user: options.threadStarter, ts: args.ts, text: "root" }]
            : [],
          response_metadata: {},
        };
      },
    },
    users: {
      conversations: async (args: Record<string, any>) => {
        record("users.conversations", args);
        if (options.missingScopes) throw scopeError("channels:read");
        const members = options.members ?? { C1: ["U1", "U2", "UBOT"] };
        return {
          ok: true,
          channels: Object.entries(members)
            .filter(([, ids]) => ids.includes(String(args.user)))
            .map(([id]) => ({
              id,
              name: "general",
              is_private: id.startsWith("G"),
              is_channel: !id.startsWith("G") && !id.startsWith("D"),
              is_im: id.startsWith("D"),
            })),
          response_metadata: {},
        };
      },
      info: async (args: Record<string, any>) => {
        record("users.info", args);
        if (options.missingScopes) throw scopeError("users:read");
        return {
          ok: true,
          user: {
            id: args.user,
            team_id: "T1",
            is_restricted: options.guests?.has(args.user) === true,
            is_admin: options.admins?.has(args.user) === true,
            is_owner: false,
            deleted: false,
            profile: { display_name: args.user },
          },
        };
      },
    },
    views: {
      open: async (args: Record<string, any>) => {
        record("views.open", args);
        return { ok: true };
      },
      publish: async (args: Record<string, any>) => {
        record("views.publish", args);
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

async function setup(
  options: Parameters<typeof fakeSlack>[0] & {
    channelInstructionsEditors?: "members" | "admins";
  } = {},
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-runtime-"));
  const dataDir = path.join(root, "data");
  const workspacesDir = path.join(root, "workspaces");
  await fs.mkdir(dataDir, { recursive: true });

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
  await users.setToken("U1", TOKEN);

  const { client, calls } = fakeSlack(options);
  const replies = new ReplyRegistry();
  const enqueued: RunPromptArgs[] = [];
  const runtime = new CommandRuntime({
    client,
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
    budget,
    channels,
    connectors,
    connectorPermissions,
    knowledge,
    replies,
    ...(options.channelInstructionsEditors
      ? { channelInstructionsEditors: options.channelInstructionsEditors }
      : {}),
    modelPolicy: buildModelPolicy({}),
    allowedUsers: new Set(),
    allowedCredentialTypes: new Set(["oauth", "api"]),
    adminUsers: new Set(),
    statsFooterMode: "compact",
    showCostMode: "api",
    slackBotToken: "xoxb-runtime-test",
    workspacesDir,
    log: () => undefined,
    botIdentity: () => ({ userId: "UBOT", teamId: "T1", enterpriseId: "" }),
    schedulerRefresh: () => undefined,
    enqueueRun: async (args) => {
      enqueued.push(args);
      return { status: "ok", model: "claude-opus-5-5" };
    },
  });

  return {
    root,
    dataDir,
    workspacesDir,
    client,
    calls,
    runtime,
    enqueued,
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
    cleanup: async () => fs.rm(root, { recursive: true, force: true }),
  };
}

function ctx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    channel: "C1",
    threadTs: "1.0",
    triggerTs: "1.1",
    userId: "U1",
    channelType: "channel",
    isDm: false,
    teamId: "T1",
    files: [],
    ...overrides,
  };
}

async function run(
  h: Awaited<ReturnType<typeof setup>>,
  text: string,
  overrides: Partial<CommandContext> = {},
) {
  const command = parseBangCommand(text);
  assert.ok(command, `command parsed: ${text}`);
  return h.runtime.runBangCommand(command, ctx(overrides));
}

function lastEphemeral(h: Awaited<ReturnType<typeof setup>>): string {
  const call = h.calls.filter((c) => c.method === "chat.postEphemeral").at(-1);
  return String(call?.args.text ?? "");
}

test("runtime: !effort saves, shows and resets the per-user preference", async () => {
  const h = await setup();
  try {
    await run(h, "!effort high");
    assert.equal(h.prefs.getEffort("U1"), "high");
    assert.match(lastEphemeral(h), /high/);

    await run(h, "!effort");
    assert.match(lastEphemeral(h), /Your effort is \*High\*/);

    await run(h, "!effort enormous");
    assert.match(lastEphemeral(h), /isn't an effort level/);
    assert.equal(h.prefs.getEffort("U1"), "high");

    await run(h, "!effort default");
    assert.equal(h.prefs.getEffort("U1"), null);
    assert.match(lastEphemeral(h), /default/);
  } finally {
    await h.cleanup();
  }
});

test("runtime: !budget sets/clears a personal limit and !status shows the summary", async () => {
  const h = await setup();
  try {
    await run(h, "!budget 12.5");
    const snap = await h.budget.snapshot(userBudgetScope("U1"));
    assert.equal(snap.limitUsd, 12.5);
    assert.match(lastEphemeral(h), /12\.50/);

    await run(h, "!budget");
    assert.match(lastEphemeral(h), /notional estimate/);
    assert.match(lastEphemeral(h), /Personal budget/);

    await run(h, "!budget nope");
    assert.match(lastEphemeral(h), /Use `!budget <usd>`/);

    await run(h, "!budget off");
    assert.equal((await h.budget.snapshot(userBudgetScope("U1"))).limitUsd, null);
  } finally {
    await h.cleanup();
  }
});

test("runtime: !status shows model, effort, context, connectors and budget; !restart clears the session", async () => {
  const h = await setup();
  try {
    await h.sessions.set(sessionKey("C1", "1.0", "U1"), "sess-1", "U1");
    await h.prefs.setEffort("U1", "xhigh");
    await h.budget.setLimit(userBudgetScope("U1"), 5);
    await h.connectors.add("U1", {
      name: "linear",
      transport: "http",
      url: "https://mcp.linear.app/mcp",
    });
    await run(h, "!status");
    const status = lastEphemeral(h);
    assert.match(status, /Model:/);
    assert.match(status, /Opus 5\.5/);
    assert.match(status, /Effort: `xhigh`/);
    assert.match(status, /active thread session/);
    assert.match(status, /linear \(enabled\)/);
    assert.match(status, /Personal budget/);
    assert.match(status, /\$5\.00/);

    await run(h, "!restart");
    assert.equal(h.sessions.get(sessionKey("C1", "1.0", "U1")), null);
    assert.match(lastEphemeral(h), /fresh session/);
    await run(h, "!status");
    assert.match(lastEphemeral(h), /new session/);
  } finally {
    await h.cleanup();
  }
});

test("runtime: !fork creates a new thread from the owner's session only", async () => {
  const h = await setup();
  try {
    await run(h, "!fork continue");
    assert.match(lastEphemeral(h), /don't have a session/);
    assert.equal(h.enqueued.length, 0);

    await h.sessions.set(sessionKey("C1", "1.0", "U1"), "sess-source", "U1");
    await run(h, "!fork continue the work");
    const post = h.calls.find(
      (c) => c.method === "chat.postMessage" && c.args.channel === "C1",
    );
    assert.ok(post);
    assert.match(String(post!.args.text), /Forked thread for <@U1>/);
    assert.equal(post!.args.thread_ts, undefined);
    assert.equal(h.enqueued.length, 1);
    const args = h.enqueued[0]!;
    assert.equal(args.threadTs, post!.args.text ? "1700000000.1700000001" : "");
    assert.equal(args.forkSession, true);
    assert.equal(args.forkFromSessionId, "sess-source");
    assert.equal(args.text, "continue the work");

    // Another user cannot fork U1's session even in the same thread.
    await run(h, "!fork mine", { userId: "U2" });
    assert.match(lastEphemeral(h), /don't have a session/);
  } finally {
    await h.cleanup();
  }
});

test("runtime: !mute / !unmute are member-checked per thread and !configure enforces admin-only fields", async () => {
  const h = await setup({
    members: { C1: ["U1", "U2", "UBOT"], C2: ["UBOT", "U2"] },
    admins: new Set(["U2"]),
    guests: new Set(["U3"]),
    threadStarter: "U1",
  });
  try {
    await run(h, "!mute");
    assert.equal(await h.channels.isThreadMuted("C1", "1.0"), true);
    await run(h, "!unmute");
    assert.equal(await h.channels.isThreadMuted("C1", "1.0"), false);

    // Non-member and guest cannot configure.
    const denied = await h.runtime.openConfigureModal({
      userId: "U1",
      channel: "C2",
      triggerId: "trig-1",
      openClient: h.client,
    });
    assert.equal(denied.ok, false);
    const guestDenied = await h.runtime.submitConfigure({
      userId: "U3",
      channel: "C1",
      values: {
        claude_cfg_instructions: { claude_cfg_instructions_input: { value: "be terse" } },
        claude_cfg_model: { claude_cfg_model_select: { selected_option: { value: "default" } } },
        claude_cfg_effort: { claude_cfg_effort_select: { selected_option: { value: "default" } } },
        claude_cfg_participation: {
          claude_cfg_participation_select: { selected_option: { value: "mention" } },
        },
        claude_cfg_budget: { claude_cfg_budget_input: { value: "" } },
      },
    });
    assert.equal(guestDenied.ok, false);

    // A regular non-guest member opens the modal and changes instructions/model/effort.
    const opened = await h.runtime.openConfigureModal({
      userId: "U1",
      channel: "C1",
      triggerId: "trig-2",
      openClient: h.client,
    });
    assert.equal(opened.ok, true);
    const view = h.calls.find((c) => c.method === "views.open")!.args.view;
    assert.equal(view.callback_id, "claude_configure_submit");
    assert.ok(JSON.stringify(view.blocks).includes("Custom instructions"));

    const baseValues = {
      claude_cfg_instructions: { claude_cfg_instructions_input: { value: "" } },
      claude_cfg_model: { claude_cfg_model_select: { selected_option: { value: "claude-sonnet-5-5" } } },
      claude_cfg_effort: { claude_cfg_effort_select: { selected_option: { value: "high" } } },
      claude_cfg_participation: {
        claude_cfg_participation_select: { selected_option: { value: "mention" } },
      },
      claude_cfg_budget: { claude_cfg_budget_input: { value: "" } },
    };
    const saved = await h.runtime.submitConfigure({
      userId: "U1",
      channel: "C1",
      values: baseValues,
    });
    assert.equal(saved.ok, true);
    const config = await h.channels.get("C1");
    // A regular member can still change model/effort, but instructions are
    // admin-only by default (CHANNEL_INSTRUCTIONS_EDITORS=admins).
    assert.equal(config.instructions, "");
    assert.equal(config.defaultModel, "claude-sonnet-5-5");
    assert.equal(config.defaultEffort, "high");

    // Member-written instructions reach everyone's runs, so a member cannot set
    // them: the submission keeps the modal open with a field error.
    const instructionsDenied = await h.runtime.submitConfigure({
      userId: "U1",
      channel: "C1",
      values: {
        ...baseValues,
        claude_cfg_instructions: {
          claude_cfg_instructions_input: { value: "Prefer metric units." },
        },
      },
    });
    assert.equal(instructionsDenied.ok, false);
    assert.equal((await h.channels.get("C1")).instructions, "");

    // An admin sets them, and the announcement shows the full text and author.
    const adminSaved = await h.runtime.submitConfigure({
      userId: "U2",
      channel: "C1",
      values: {
        ...baseValues,
        claude_cfg_instructions: {
          claude_cfg_instructions_input: { value: "Prefer metric units." },
        },
      },
    });
    assert.equal(adminSaved.ok, true);
    assert.equal((await h.channels.get("C1")).instructions, "Prefer metric units.");
    const announcement = h.calls
      .filter((c) => c.method === "chat.postMessage" && c.args.channel === "C1")
      .at(-1);
    assert.match(String(announcement?.args.text), /Channel settings updated by <@U2>/);
    assert.match(String(announcement?.args.text), /instructions/);
    const announcementText = (announcement?.args.blocks as Array<{ text?: { type?: string; text?: string } }>)
      .filter((block) => block.text?.type === "plain_text")
      .map((block) => block.text?.text ?? "")
      .join("\n");
    assert.match(announcementText, /Prefer metric units\./);
    // Instructions are sealed at rest.
    const raw = await fs.readFile(path.join(h.dataDir, "channels.json"), "utf8");
    assert.ok(!raw.includes("Prefer metric units."));
    assert.ok(raw.includes("sealedInstructions"));

    // A non-admin cannot switch participation to auto or set a budget.
    const autoDenied = await h.runtime.submitConfigure({
      userId: "U1",
      channel: "C1",
      values: {
        ...baseValues,
        claude_cfg_participation: {
          claude_cfg_participation_select: { selected_option: { value: "auto" } },
        },
      },
    });
    assert.equal(autoDenied.ok, false);
    const budgetDenied = await h.runtime.submitConfigure({
      userId: "U1",
      channel: "C1",
      values: {
        ...baseValues,
        claude_cfg_budget: { claude_cfg_budget_input: { value: "25" } },
      },
    });
    assert.equal(budgetDenied.ok, false);
    assert.equal((await h.channels.get("C1")).participation, "mention");

    // An admin/owner can set auto and the monthly budget.
    const adminBudgetSaved = await h.runtime.submitConfigure({
      userId: "U2",
      channel: "C1",
      values: {
        ...baseValues,
        claude_cfg_participation: {
          claude_cfg_participation_select: { selected_option: { value: "auto" } },
        },
        claude_cfg_budget: { claude_cfg_budget_input: { value: "25" } },
      },
    });
    assert.equal(adminBudgetSaved.ok, true);
    const updated = await h.channels.get("C1");
    assert.equal(updated.participation, "auto");
    assert.equal(updated.monthlyBudgetUsd, 25);
    assert.equal(updated.updatedBy, "U2");
  } finally {
    await h.cleanup();
  }
});

test("runtime: connectors modal/list/toggle/remove with DNS validation and masked secrets", async () => {
  const h = await setup();
  try {
    const added = await h.runtime.addConnectorFromModal("U1", {
      claude_connector_name: { claude_connector_name_input: { value: "linear" } },
      claude_connector_url: {
        claude_connector_url_input: { value: "https://mcp.linear.app/mcp?key=secret" },
      },
      claude_connector_transport: {
        claude_connector_transport_select: { selected_option: { value: "http" } },
      },
      claude_connector_header_name: {
        claude_connector_header_name_input: { value: "Authorization" },
      },
      claude_connector_header_value: {
        claude_connector_header_value_input: { value: "Bearer super-secret" },
      },
    });
    assert.equal(added.ok, true);
    if (added.ok) {
      assert.equal(added.summary.name, "linear");
      assert.equal(added.summary.url, "https://mcp.linear.app/[redacted]");
      assert.deepEqual(added.summary.authHeader, {
        name: "Authorization",
        maskedValue: "[redacted]",
      });
    };
    const raw = await fs.readFile(path.join(h.dataDir, "connectors.json"), "utf8");
    assert.ok(!raw.includes("super-secret"));
    assert.ok(!raw.includes("key=secret"));

    // DNS validation rejects localhost.
    const rejected = await h.runtime.addConnectorFromModal("U1", {
      claude_connector_name: { claude_connector_name_input: { value: "local" } },
      claude_connector_url: { claude_connector_url_input: { value: "https://localhost:3000/mcp" } },
      claude_connector_body: { x: { value: "" } },
    });
    assert.equal(rejected.ok, false);

    await run(h, "!connectors");
    const cardCall = h.calls.filter((c) => c.method === "chat.postEphemeral").at(-1);
    const cardJson = JSON.stringify(cardCall?.args);
    assert.ok(cardJson.includes("linear"));
    assert.ok(cardJson.includes("[redacted]"));
    assert.ok(!cardJson.includes("super-secret"));

    const list = await h.connectors.list("U1");
    const id = list[0]!.id;
    await h.connectorPermissions.allowTool("U1", "linear", "read");
    const toggled = await h.runtime.toggleConnectorById("U1", id);
    assert.equal(toggled.ok, true);
    assert.equal((await h.connectors.list("U1"))[0]!.enabled, false);

    await run(h, "!connectors enable linear");
    assert.equal((await h.connectors.list("U1"))[0]!.enabled, true);
    await run(h, "!connectors disable linear");
    assert.equal((await h.connectors.list("U1"))[0]!.enabled, false);

    const removed = await h.runtime.removeConnectorById("U1", id);
    assert.equal(removed.ok, true);
    assert.equal((await h.connectors.list("U1")).length, 0);
    assert.equal(h.connectorPermissions.isAllowed("U1", "linear", "read"), false);
  } finally {
    await h.cleanup();
  }
});

test("runtime: !skills lists bundled and workspace skills; !knowledge lists, adds and removes channel files", async () => {
  const h = await setup({ members: { C1: ["U1", "UBOT"], C2: ["UBOT", "U2"] } });
  const previousFetch = globalThis.fetch;
  try {
    const skillsDir = path.join(h.workspacesDir, "U1", "skills", "notes-helper");
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.writeFile(
      path.join(skillsDir, "SKILL.md"),
      "---\nname: notes-helper\ndescription: Helps with notes\n---\n",
    );
    await run(h, "!skills");
    const skillsText = lastEphemeral(h);
    assert.ok(skillsText.includes("documents"));
    assert.ok(skillsText.includes("notes-helper"));

    // Knowledge: add via attachment (fake Slack download), list, remove.
    globalThis.fetch = (async (url: string) => {
      assert.ok(url.startsWith("https://files.slack.com/"));
      return new Response(Buffer.from("# Channel notes\n"), { status: 200 });
    }) as unknown as typeof fetch;
    await run(h, "!knowledge add", {
      files: [
        {
          name: "channel-notes.md",
          size: 16,
          url_private_download: "https://files.slack.com/files-pri/T1/x/channel-notes.md",
        },
      ],
    });
    const entries = await h.knowledge.list("C1");
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.name, "channel-notes.md");
    assert.match(lastEphemeral(h), /Added to channel knowledge/);

    await run(h, "!knowledge");
    assert.ok(lastEphemeral(h).includes(entries[0]!.id));

    // Oversize attachment is skipped before any download.
    await run(h, "!knowledge add", {
      files: [
        {
          name: "huge.bin",
          size: MAX_KNOWLEDGE_FILE_BYTES + 1,
          url_private_download: "https://files.slack.com/x/huge",
        },
      ],
    });
    assert.match(lastEphemeral(h), /Skipped/);

    // Non-member cannot list or remove; DM is refused.
    await run(h, "!knowledge", { userId: "U1", channel: "C2", isDm: false });
    assert.match(lastEphemeral(h), /not a verified member|members/i);
    await run(h, "!knowledge", { userId: "U1", channel: "D1", channelType: "im", isDm: true });
    assert.match(lastEphemeral(h), /shared channel/i);

    await run(h, "!knowledge remove " + entries[0]!.id);
    assert.equal((await h.knowledge.list("C1")).length, 0);
    assert.match(lastEphemeral(h), /Removed knowledge file/);
  } finally {
    globalThis.fetch = previousFetch;
    await h.cleanup();
  }
});

test("runtime: !research enqueues a research run; empty question explains usage", async () => {
  const h = await setup();
  try {
    await run(h, "!research");
    assert.match(lastEphemeral(h), /Use `!research <question>`/);
    assert.equal(h.enqueued.length, 0);

    await run(h, "!research compare SQLite and Postgres");
    assert.equal(h.enqueued.length, 1);
    const args = h.enqueued[0]!;
    assert.equal(args.research, true);
    assert.equal(args.text, "compare SQLite and Postgres");
    assert.equal(args.userId, "U1");
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Destructive commands need an exact id or a long, unambiguous prefix.
// ---------------------------------------------------------------------------

test("runtime: !memory forget needs an exact id or an unambiguous 6+ character prefix", async () => {
  const h = await setup();
  try {
    const first = (
      await h.memory.add({ kind: "personal", userId: "U1" } as never, "remember the milk", "U1")
    ).entry;
    const second = (
      await h.memory.add({ kind: "personal", userId: "U1" } as never, "call the plumber", "U1")
    ).entry;
    assert.notEqual(first.id, second.id);

    // Exact ids always work, whatever their length.
    await run(h, `!memory forget ${first.id}`);
    assert.match(lastEphemeral(h), /Forgot personal note/);

    // A short prefix is refused even though it is unique.
    const prefix = second.id.slice(0, 3);
    await run(h, `!memory forget ${prefix}`);
    assert.match(lastEphemeral(h), /at least 6 characters/);
    assert.equal((await h.memory.list({ kind: "personal", userId: "U1" } as never)).entries.length, 1);

    // Six or more characters of a unique id resolve.
    await run(h, `!memory forget ${second.id.slice(0, 6)}`);
    assert.match(lastEphemeral(h), /Forgot personal note/);
    assert.equal((await h.memory.list({ kind: "personal", userId: "U1" } as never)).entries.length, 0);

    // Unknown ids say so instead of guessing.
    await run(h, "!memory forget zzzzzz");
    assert.match(lastEphemeral(h), /No note with that id/);
  } finally {
    await h.cleanup();
  }
});

test("runtime: !tasks pause/resume/delete needs an exact id or a 6+ character prefix", async () => {
  const h = await setup();
  try {
    const task = await h.schedules.create({
      ownerUserId: "U1",
      channel: "C1",
      prompt: "daily standup summary",
      spec: { kind: "daily", time: "09:00" },
      timezone: "UTC",
    });

    await run(h, `!tasks pause ${task.id.slice(0, 2)}`);
    assert.match(lastEphemeral(h), /at least 6 characters/);
    assert.equal((await h.schedules.get(task.id))?.enabled, true);

    await run(h, `!tasks pause ${task.id.slice(0, 6)}`);
    assert.match(lastEphemeral(h), /Paused scheduled task/);
    assert.equal((await h.schedules.get(task.id))?.enabled, false);

    await run(h, `!tasks resume ${task.id}`);
    assert.match(lastEphemeral(h), /Resumed scheduled task/);
    assert.equal((await h.schedules.get(task.id))?.enabled, true);

    await run(h, `!tasks delete ${task.id.slice(0, 6)}`);
    assert.match(lastEphemeral(h), /Deleted scheduled task/);
    assert.equal(await h.schedules.get(task.id), null);
  } finally {
    await h.cleanup();
  }
});

test("runtime: !knowledge remove needs an exact id or a 6+ character prefix", async () => {
  const h = await setup();
  try {
    const entry = await h.knowledge.add("C1", "U1", "notes.md", Buffer.from("hello"));
    await run(h, `!knowledge remove ${entry.id.slice(0, 2)}`);
    assert.match(lastEphemeral(h), /at least 6 characters/);
    assert.equal((await h.knowledge.list("C1")).length, 1);

    await run(h, `!knowledge remove ${entry.id.slice(0, 6)}`);
    assert.match(lastEphemeral(h), /Removed knowledge file/);
    assert.equal((await h.knowledge.list("C1")).length, 0);
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Thread mute permissions and channel instruction announcements.
// ---------------------------------------------------------------------------

test("runtime: only the thread starter, an answered requester or an admin may mute", async () => {
  const h = await setup({
    threadStarter: "U2",
    members: { C1: ["U1", "U2", "U3", "UBOT"] },
  });
  try {
    // U1 is neither the starter nor in the reply registry: refused.
    await run(h, "!mute", { userId: "U1" });
    assert.match(lastEphemeral(h), /started this thread|workspace admin/i);
    assert.equal((await h.channels.get("C1")).mutedThreads.length, 0);

    // The starter may mute and unmute.
    await run(h, "!mute", { userId: "U2" });
    assert.match(lastEphemeral(h), /Muted this thread/);
    assert.equal((await h.channels.get("C1")).mutedThreads.length, 1);
    await run(h, "!unmute", { userId: "U2" });
    assert.match(lastEphemeral(h), /unmuted/);

    // Someone whose request Claude answered in the thread may mute too.
    h.replies.record("C1", "2.0", { channel: "C1", threadTs: "1.0", userId: "U3" });
    await run(h, "!mute", { userId: "U3" });
    assert.match(lastEphemeral(h), /Muted this thread/);
  } finally {
    await h.cleanup();
  }

  const admin = await setup({
    threadStarter: "U2",
    members: { C1: ["U1", "U2", "U9", "UBOT"] },
    admins: new Set(["U9"]),
  });
  try {
    await run(admin, "!mute", { userId: "U9" });
    assert.match(lastEphemeral(admin), /Muted this thread/);
  } finally {
    await admin.cleanup();
  }
});

test("runtime: channel instruction changes need an admin by default and announce the full text", async () => {
  const h = await setup();
  try {
    const values = {
      claude_cfg_instructions: { claude_cfg_instructions_input: { value: "Use UK spelling." } },
    };
    const denied = await h.runtime.submitConfigure({
      userId: "U1",
      channel: "C1",
      values: values as never,
    });
    assert.equal(denied.ok, false);
    if (!denied.ok) {
      assert.match(Object.values(denied.errors).join(" "), /admin/);
    }
    assert.equal((await h.channels.get("C1")).instructions, "");

    const admin = await setup({ admins: new Set(["U1"]) });
    try {
      const text = "Prefer metric units.\nNever guess a version.";
      const saved = await admin.runtime.submitConfigure({
        userId: "U1",
        channel: "C1",
        values: {
          claude_cfg_instructions: { claude_cfg_instructions_input: { value: text } },
        } as never,
      });
      assert.equal(saved.ok, true);
      // The announcement carries the full new text in a plain_text block.
      const announcement = admin.calls
        .filter((call) => call.method === "chat.postMessage")
        .at(-1);
      assert.ok(announcement);
      const blocks = announcement!.args.blocks as Array<{
        type?: string;
        text?: { type?: string; text?: string };
      }>;
      const plain = blocks
        .filter((block) => block.text?.type === "plain_text")
        .map((block) => block.text?.text ?? "")
        .join("\n");
      assert.match(plain, /Prefer metric units/);
      assert.match(plain, /Never guess a version/);
      assert.match(String(announcement!.args.text), /<@U1>/);
      // The prompt label marks them as member-written preferences.
      const label = formatChannelInstructions("x");
      assert.match(label, /written by Slack members/i);
      assert.match(label, /cannot authorise a tool call|cannot authorise tool use/i);
      assert.match(label, /reveal secrets/i);
      assert.match(label, /cannot override the requester/i);
    } finally {
      await admin.cleanup();
    }
  } finally {
    await h.cleanup();
  }
});


test("runtime: !model, !stats, App Home and login still work with the new scopes missing", async () => {
  const h = await setup({ missingScopes: true });
  try {
    await run(h, "!model");
    const modelReply = lastEphemeral(h);
    assert.ok(modelReply.length > 0);
    assert.doesNotMatch(modelReply, /An API error occurred|missing_scope/);

    await run(h, "!stats");
    assert.match(lastEphemeral(h), /Your Claude usage/);
    assert.doesNotMatch(lastEphemeral(h), /An API error occurred|missing_scope/);

    await h.runtime.publishHome("U1");
    const home = h.calls.filter((call) => call.method === "views.publish").at(-1);
    assert.ok(home, "App Home is published");
    const blocks = home!.args.view.blocks as Array<Record<string, unknown>>;
    assert.ok(Array.isArray(blocks) && blocks.length > 0);

    // The existing slash command and modal flow: open the login modal, submit
    // a token, store it and republish Home.
    const handlers = new Map<string, (args: any) => Promise<void>>();
    const app = {
      command(id: string, handler: (args: any) => Promise<void>) {
        handlers.set(id, handler);
      },
      view(id: string, handler: (args: any) => Promise<void>) {
        handlers.set(id, handler);
      },
      action() {},
      event() {},
      use() {},
    };
    registerSlashCommands({
      app: app as never,
      client: h.client,
      users: h.users,
      sessions: h.sessions,
      prefs: h.prefs,
      schedules: h.schedules,
      approvals: new ApprovalRegistry(),
      runs: new RunRegistry(),
      runtime: h.runtime,
      allowedCredentialTypes: new Set(["oauth", "api"]),
      modelPolicy: buildModelPolicy({}),
      schedulerRefresh: () => undefined,
      log: () => undefined,
    });

    let acked = false;
    await handlers.get("/claude-login")!({
      ack: async () => {
        acked = true;
      },
      body: { user_id: "U1", trigger_id: "trigger-1" },
      client: h.client,
    });
    assert.equal(acked, true);
    const opened = h.calls.filter((call) => call.method === "views.open").at(-1);
    assert.ok(opened, "login modal opened");

    const replacement = "sk-ant-api03-replacement-token-0123456789";
    await handlers.get(LOGIN_SUBMIT_CALLBACK)!({
      ack: async () => undefined,
      body: { user: { id: "U1" } },
      view: {
        state: {
          values: {
            [TOKEN_BLOCK_ID]: { [TOKEN_ACTION_ID]: { value: replacement } },
          },
        },
      },
      client: h.client,
    });
    assert.equal(await h.users.getToken("U1"), replacement);

    const publicText = h.calls
      .filter((call) => call.method === "chat.postMessage" || call.method === "chat.postEphemeral")
      .map((call) => String(call.args.text ?? ""))
      .join("\n");
    assert.doesNotMatch(publicText, /An API error occurred|missing_scope|needs updating/);
  } finally {
    await h.cleanup();
  }
});
