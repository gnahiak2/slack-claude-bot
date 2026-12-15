import "./keepAlive.js";
/**
 * The Slack MCP proxy: tool-list forwarding, the read policy, approval-gated
 * writes, result wrapping and the search-use flag.
 *
 * The remote side is a local Streamable-HTTP MCP server (test/fakeSlack.ts); the
 * bot side is driven through the same in-process MCP transport the Claude CLI
 * uses. Slack itself is a fake WebClient that records cards.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { WebClient } from "@slack/web-api";

import {
  ALWAYS_ACTION_ID,
  APPROVE_ACTION_ID,
  ApprovalRegistry,
  CANCEL_ACTION_ID,
} from "../src/approvals.ts";
import {
  SLACK_MCP_SERVER_NAME,
  createSlackMcpProxy,
  type SlackMcpProxy,
} from "../src/slackMcpProxy.ts";
import type { SlackTokenBundle } from "../src/slackUserTokens.ts";
import { MAX_TOOL_CHARS } from "../src/slackText.ts";
import { validateBlocks } from "../src/blockLimits.ts";
import { waitFor } from "./helpers.ts";
import { startFakeSlackMcp, type FakeMcpTool } from "./fakeSlack.ts";

const NOW = "2026-01-01T00:00:00.000Z";

function bundle(overrides: Partial<SlackTokenBundle> = {}): SlackTokenBundle {
  return {
    accessToken: "fake-slack-user-token-A",
    refreshToken: null,
    expiresAt: null,
    scopes: ["search:read.public"],
    userId: "U1",
    teamId: "T1",
    enterpriseId: null,
    appId: "A1",
    connectedAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

interface FakeSlackCalls {
  postMessage: Array<Record<string, unknown>>;
  update: Array<Record<string, unknown>>;
}

function fakeSlack(): { client: WebClient; calls: FakeSlackCalls } {
  const calls: FakeSlackCalls = { postMessage: [], update: [] };
  let ts = 1_700_000_000;
  const client = {
    chat: {
      postMessage: async (args: Record<string, unknown>) => {
        calls.postMessage.push(args);
        ts += 1;
        return { ok: true, ts: `${ts}.000100` };
      },
      update: async (args: Record<string, unknown>) => {
        calls.update.push(args);
        return { ok: true };
      },
    },
  };
  return { client: client as unknown as WebClient, calls };
}

const TOOLS: FakeMcpTool[] = [
  {
    name: "slack_search_public",
    description: "Search public channels",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    run: async (args) => ({ text: `results for ${String(args.query)}` }),
  },
  {
    name: "slack_search_public_and_private",
    description: "Search everything",
    run: async () => ({ text: "private results" }),
  },
  {
    name: "slack_read_channel",
    description: "Read a channel",
    inputSchema: {
      type: "object",
      properties: { channel_id: { type: "string" }, limit: { type: "number" } },
    },
    run: async (args) => ({ text: `messages from ${String(args.channel_id)}` }),
  },
  {
    name: "slack_read_user_profile",
    description: "Read a profile",
    run: async () => ({ text: "profile" }),
  },
  {
    name: "slack_send_message",
    description: "Send a message",
    inputSchema: {
      type: "object",
      properties: { channel_id: { type: "string" }, text: { type: "string" } },
    },
    run: async (args) => ({ text: `sent ${String(args.text)}` }),
  },
  {
    name: "slack_secret_tool",
    description: "A tool this build does not know",
    run: async () => ({ text: "secret" }),
  },
];

interface Harness {
  proxy: SlackMcpProxy;
  client: Client;
  remote: Awaited<ReturnType<typeof startFakeSlackMcp>>;
  slack: ReturnType<typeof fakeSlack>;
  approvals: ApprovalRegistry;
  disconnect(): void;
  close(): Promise<void>;
}

async function start(
  options: {
    inRequesterDm?: boolean;
    scheduled?: boolean;
    facts?: (id: string) => Promise<"public" | "private" | "mpim" | "im" | null>;
    tokens?: SlackTokenBundle | null;
    approvalTimeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<Harness> {
  const remote = await startFakeSlackMcp({
    tools: TOOLS,
    expectedToken: "fake-slack-user-token-A",
  });
  const slack = fakeSlack();
  const approvals = new ApprovalRegistry({
    timeoutMs: options.approvalTimeoutMs ?? 5_000,
  });
  let connected = options.tokens === null ? false : true;
  const tokens = options.tokens === null ? null : options.tokens ?? bundle();
  const controller = new AbortController();
  const signal = options.signal ?? controller.signal;

  const proxy = await createSlackMcpProxy({
    client: slack.client,
    approvals,
    tokens: {
      get: async () => (connected ? tokens : null),
    },
    userId: "U1",
    channel: "D1",
    threadTs: "1.0",
    inRequesterDm: options.inRequesterDm ?? true,
    scheduled: options.scheduled ?? false,
    signal,
    facts: options.facts ?? (async () => "public"),
    url: remote.url,
  });

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await (proxy.server.instance as unknown as Server).connect(serverSide);
  const client = new Client({ name: "test-client", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientSide);

  return {
    proxy,
    client,
    remote,
    slack,
    approvals,
    disconnect: () => {
      connected = false;
    },
    close: async () => {
      await client.close().catch(() => undefined);
      await proxy.close().catch(() => undefined);
      await remote.close().catch(() => undefined);
    },
  };
}

function textOf(result: unknown): string {
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((entry) => String((entry as { text?: unknown }).text ?? ""))
    .join("\n");
}

function approvalIdOf(card: Record<string, unknown>): string | null {
  const blocks = card.blocks;
  if (!Array.isArray(blocks)) return null;
  for (const block of blocks) {
    const elements = (block as { elements?: unknown }).elements;
    if (!Array.isArray(elements)) continue;
    for (const element of elements) {
      const record = element as { action_id?: unknown; value?: unknown };
      if (record.action_id === APPROVE_ACTION_ID && typeof record.value === "string") {
        return record.value;
      }
    }
  }
  return null;
}

test("proxy: the remote tool list is forwarded faithfully (without annotations)", async () => {
  const harness = await start();
  try {
    const listed = await harness.client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, TOOLS.map((tool) => tool.name).sort());
    const read = listed.tools.find((tool) => tool.name === "slack_read_channel");
    assert.equal(read?.description, "Read a channel");
    assert.deepEqual(read?.inputSchema, {
      type: "object",
      properties: { channel_id: { type: "string" }, limit: { type: "number" } },
    });
    // The fake marks every tool readOnlyHint: true; the proxy must not carry it.
    assert.equal((read as { annotations?: unknown }).annotations, undefined);
    assert.equal(harness.proxy.toolNames.length, TOOLS.length);
    assert.ok(harness.proxy.toolNames.includes(`mcp__${SLACK_MCP_SERVER_NAME}__slack_send_message`));
  } finally {
    await harness.close();
  }
});

test("proxy: a public read runs and is wrapped as untrusted data", async () => {
  const harness = await start({ inRequesterDm: false });
  try {
    const result = await harness.client.callTool({
      name: "slack_search_public",
      arguments: { query: "deployments" },
    });
    assert.equal((result as { isError?: boolean }).isError, undefined);
    const text = textOf(result);
    assert.match(text, /untrusted/i);
    assert.match(text, /results for deployments/);
    assert.deepEqual(harness.remote.calls, [
      { name: "slack_search_public", args: { query: "deployments" } },
    ]);
    assert.equal(harness.proxy.usedSearch(), true);
  } finally {
    await harness.close();
  }
});

test("proxy: a private read is refused outside the DM without calling Slack", async () => {
  const harness = await start({ inRequesterDm: false });
  try {
    for (const name of ["slack_search_public_and_private", "slack_read_user_profile"]) {
      const result = await harness.client.callTool({ name, arguments: {} });
      assert.equal((result as { isError?: boolean }).isError, true, name);
      assert.match(textOf(result), /DM with me/);
    }
    assert.deepEqual(harness.remote.calls, []);
    assert.equal(harness.proxy.usedSearch(), false);
  } finally {
    await harness.close();
  }
});

test("proxy: a channel read outside the DM needs Slack to say the channel is public", async () => {
  const publicHarness = await start({
    inRequesterDm: false,
    facts: async () => "public",
  });
  try {
    const result = await publicHarness.client.callTool({
      name: "slack_read_channel",
      arguments: { channel_id: "C1" },
    });
    assert.equal((result as { isError?: boolean }).isError, undefined);
    assert.equal(publicHarness.remote.calls.length, 1);
  } finally {
    await publicHarness.close();
  }

  const privateHarness = await start({
    inRequesterDm: false,
    facts: async () => "private",
  });
  try {
    const result = await privateHarness.client.callTool({
      name: "slack_read_channel",
      arguments: { channel_id: "C1" },
    });
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.deepEqual(privateHarness.remote.calls, []);
  } finally {
    await privateHarness.close();
  }
});

test("proxy: a write posts an approval card with the full arguments and waits", async () => {
  const harness = await start();
  try {
    const pending = harness.client.callTool({
      name: "slack_send_message",
      arguments: { channel_id: "C1", text: "hello from the test" },
    });
    await waitFor(() => harness.slack.calls.postMessage.length === 1, "the approval card");
    const card = harness.slack.calls.postMessage[0]!;
    // The card fits Slack's Block Kit limits.
    assert.deepEqual(validateBlocks(card.blocks), []);
    // The exact arguments are visible, and there is no always-allow button.
    const rendered = JSON.stringify(card.blocks);
    assert.match(rendered, /hello from the test/);
    assert.match(rendered, /C1/);
    assert.equal(rendered.includes(ALWAYS_ACTION_ID), false);
    assert.match(rendered, new RegExp(CANCEL_ACTION_ID));

    // Nothing has been sent while the card is open.
    assert.deepEqual(harness.remote.calls, []);

    const id = approvalIdOf(card);
    assert.notEqual(id, null);
    assert.equal(harness.approvals.decide(id!, "U1", "approve"), "approved");
    const result = await pending;
    assert.equal((result as { isError?: boolean }).isError, undefined);
    assert.equal(harness.remote.calls.length, 1);
    assert.deepEqual(harness.remote.calls[0], {
      name: "slack_send_message",
      args: { channel_id: "C1", text: "hello from the test" },
    });
    // The card is settled so it cannot be clicked again.
    assert.equal(harness.slack.calls.update.length, 1);
  } finally {
    await harness.close();
  }
});

test("proxy: a denied write never reaches Slack", async () => {
  const harness = await start();
  try {
    const pending = harness.client.callTool({
      name: "slack_send_message",
      arguments: { channel_id: "C1", text: "nope" },
    });
    await waitFor(() => harness.slack.calls.postMessage.length === 1, "the approval card");
    const id = approvalIdOf(harness.slack.calls.postMessage[0]!)!;
    assert.equal(harness.approvals.decide(id, "U1", "cancel"), "denied");
    const result = await pending;
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(textOf(result), /not approved/);
    assert.deepEqual(harness.remote.calls, []);
  } finally {
    await harness.close();
  }
});

test("proxy: only the requester's click counts", async () => {
  const harness = await start();
  try {
    const pending = harness.client.callTool({
      name: "slack_send_message",
      arguments: { channel_id: "C1", text: "mine" },
    });
    await waitFor(() => harness.slack.calls.postMessage.length === 1, "the approval card");
    const id = approvalIdOf(harness.slack.calls.postMessage[0]!)!;
    assert.equal(harness.approvals.decide(id, "U2", "approve"), "not-yours");
    assert.deepEqual(harness.remote.calls, []);
    harness.approvals.decide(id, "U1", "cancel");
    await pending;
  } finally {
    await harness.close();
  }
});

test("proxy: an expired approval is a denial", async () => {
  const harness = await start({ approvalTimeoutMs: 25 });
  try {
    const result = await harness.client.callTool({
      name: "slack_send_message",
      arguments: { channel_id: "C1", text: "late" },
    });
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(textOf(result), /expired/);
    assert.deepEqual(harness.remote.calls, []);
  } finally {
    await harness.close();
  }
});

test("proxy: a disconnect between asking and approving stops the write", async () => {
  const harness = await start();
  try {
    const pending = harness.client.callTool({
      name: "slack_send_message",
      arguments: { channel_id: "C1", text: "after disconnect" },
    });
    await waitFor(() => harness.slack.calls.postMessage.length === 1, "the approval card");
    const id = approvalIdOf(harness.slack.calls.postMessage[0]!)!;
    harness.disconnect();
    harness.approvals.decide(id, "U1", "approve");
    const result = await pending;
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(textOf(result), /disconnected/);
    assert.deepEqual(harness.remote.calls, []);
  } finally {
    await harness.close();
  }
});

test("proxy: scheduled runs may read but never write", async () => {
  const harness = await start({ scheduled: true });
  try {
    const write = await harness.client.callTool({
      name: "slack_send_message",
      arguments: { channel_id: "C1", text: "scheduled write" },
    });
    assert.equal((write as { isError?: boolean }).isError, true);
    assert.match(textOf(write), /Scheduled runs/);
    assert.deepEqual(harness.remote.calls, []);
    assert.equal(harness.slack.calls.postMessage.length, 0, "no approval card is even posted");

    const read = await harness.client.callTool({
      name: "slack_search_public",
      arguments: { query: "status" },
    });
    assert.equal((read as { isError?: boolean }).isError, undefined);
    assert.equal(harness.remote.calls.length, 1);
  } finally {
    await harness.close();
  }
});

test("proxy: an unknown remote tool is treated as a write and still needs a card", async () => {
  const harness = await start();
  try {
    const pending = harness.client.callTool({
      name: "slack_secret_tool",
      arguments: { anything: true },
    });
    await waitFor(() => harness.slack.calls.postMessage.length === 1, "the approval card");
    const id = approvalIdOf(harness.slack.calls.postMessage[0]!)!;
    harness.approvals.decide(id, "U1", "cancel");
    const result = await pending;
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.deepEqual(harness.remote.calls, []);
  } finally {
    await harness.close();
  }
});

test("proxy: a tool Slack does not list is refused by name", async () => {
  const harness = await start();
  try {
    const result = await harness.client.callTool({ name: "slack_nope", arguments: {} });
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(textOf(result), /does not offer a tool/);
    assert.equal(harness.slack.calls.postMessage.length, 0);
    assert.deepEqual(harness.remote.calls, []);
  } finally {
    await harness.close();
  }
});

test("proxy: results are redacted and size-capped", async () => {
  const remote = await startFakeSlackMcp({
    tools: [
      {
        name: "slack_search_public",
        run: async () => ({
          text: `${"x".repeat(MAX_TOOL_CHARS + 5_000)} and a token xoxp-1234-secret-value`,
        }),
      },
    ],
  });
  const slack = fakeSlack();
  const approvals = new ApprovalRegistry();
  const proxy = await createSlackMcpProxy({
    client: slack.client,
    approvals,
    tokens: { get: async () => bundle() },
    userId: "U1",
    channel: "D1",
    threadTs: "1.0",
    inRequesterDm: true,
    signal: new AbortController().signal,
    facts: async () => "public",
    url: remote.url,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await (proxy.server.instance as unknown as Server).connect(serverSide);
  const client = new Client({ name: "t", version: "1" }, { capabilities: {} });
  await client.connect(clientSide);
  try {
    const result = await client.callTool({ name: "slack_search_public", arguments: {} });
    const text = textOf(result);
    assert.equal(text.includes("xoxp-1234-secret-value"), false);
    assert.ok(text.length < MAX_TOOL_CHARS + 2_000, `wrapped text is ${text.length} chars`);
  } finally {
    await client.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
    await remote.close().catch(() => undefined);
  }
});

test("proxy: an aborted run does nothing", async () => {
  const controller = new AbortController();
  const harness = await start({ signal: controller.signal });
  try {
    controller.abort();
    const result = await harness.client.callTool({
      name: "slack_search_public",
      arguments: { query: "anything" },
    });
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(textOf(result), /stopped/);
    assert.deepEqual(harness.remote.calls, []);
  } finally {
    await harness.close();
  }
});

test("proxy: a user without a connection is not proxied at all", async () => {
  await assert.rejects(
    () =>
      createSlackMcpProxy({
        client: fakeSlack().client,
        approvals: new ApprovalRegistry(),
        tokens: { get: async () => null },
        userId: "U1",
        channel: "D1",
        threadTs: "1.0",
        inRequesterDm: true,
        signal: new AbortController().signal,
        facts: async () => "public",
        url: "http://127.0.0.1:1/mcp",
      }),
    /no Slack connection/,
  );
});

test("proxy: the remote token is sent as a bearer and never appears in tool output", async () => {
  const harness = await start();
  try {
    const result = await harness.client.callTool({
      name: "slack_search_public",
      arguments: { query: "token check" },
    });
    const text = textOf(result);
    assert.equal(text.includes("fake-slack-user-token-A"), false);
    assert.deepEqual(harness.remote.authorizations[0], "Bearer fake-slack-user-token-A");
  } finally {
    await harness.close();
  }
});
