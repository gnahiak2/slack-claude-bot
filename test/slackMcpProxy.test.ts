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

import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import {
  ALWAYS_ACTION_ID,
  APPROVE_ACTION_ID,
  ApprovalRegistry,
  CANCEL_ACTION_ID,
} from "../src/approvals.ts";
import {
  MAX_FORWARDED_DESCRIPTION_CHARS,
  SLACK_MCP_SERVER_NAME,
  capDescription,
  createSlackMcpProxy,
  sanitizeInputSchema,
  unknownArgumentPath,
  type SlackMcpClient,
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

interface FakeSlackLookups {
  conversations: string[];
  users: string[];
  teams: number;
}

function fakeSlack(
  options: { lookups?: Partial<FakeSlackLookups> } = {},
): { client: WebClient; calls: FakeSlackCalls & FakeSlackLookups } {
  const calls: FakeSlackCalls & FakeSlackLookups = {
    postMessage: [],
    update: [],
    conversations: [],
    users: [],
    teams: 0,
    ...options.lookups,
  };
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
    conversations: {
      info: async ({ channel }: { channel: string }) => {
        calls.conversations.push(channel);
        return { ok: true, channel: { id: channel, name: "general", is_private: false } };
      },
    },
    users: {
      info: async ({ user }: { user: string }) => {
        calls.users.push(user);
        return { ok: true, user: { id: user, name: "alice", profile: { display_name: "alice" } } };
      },
    },
    team: {
      info: async () => {
        calls.teams += 1;
        return { ok: true, team: { id: "T1", name: "Example Workspace" } };
      },
    },
  };
  return { client: client as unknown as WebClient, calls };
}

const TOOLS: FakeMcpTool[] = [
  {
    name: "slack_search_public",
    description: "Search public channels",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" }, limit: { type: "number" } },
      required: ["query"],
    },
    // A result that names a public channel: outside the DM the proxy checks the
    // results it relays, so a result with no channel at all is withheld.
    run: async (args) => ({ text: `CPUBLIC results for ${String(args.query)}` }),
  },
  {
    name: "slack_search_public_and_private",
    description: "Search everything",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
    run: async (args) => ({ text: `DPRIVATE private results for ${String(args.query ?? "")}` }),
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
    inputSchema: { type: "object", properties: { user_id: { type: "string" } } },
    run: async (args) => ({ text: `profile for ${String(args.user_id)}` }),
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
    // A tool this build does not know. It still has a usable schema, so it is
    // forwarded and treated as a write.
    description: "A tool this build does not know",
    inputSchema: {
      type: "object",
      properties: { channel_id: { type: "string" }, text: { type: "string" } },
    },
    run: async (args) => ({ text: `secret ${String(args.text ?? "")}` }),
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
    tools?: FakeMcpTool[];
    /** A fake remote client, for transport-level failures. */
    createClient?: () => SlackMcpClient;
    lookups?: Partial<FakeSlackLookups>;
  } = {},
): Promise<Harness> {
  const remote = await startFakeSlackMcp({
    tools: options.tools ?? TOOLS,
    expectedToken: "fake-slack-user-token-A",
  });
  const slack = fakeSlack(options.lookups ? { lookups: options.lookups } : {});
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
    ...(options.createClient ? { createClient: options.createClient } : {}),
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
      arguments: { channel_id: "C1", text: "hello" },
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

// ---------------------------------------------------------------------------
// Arguments: only what the tool's schema declares, at any depth
// ---------------------------------------------------------------------------

const CANVAS_TOOL: FakeMcpTool = {
  name: "slack_update_canvas",
  description: "Update a canvas",
  inputSchema: {
    type: "object",
    properties: {
      canvas_id: { type: "string" },
      changes: {
        type: "object",
        properties: { title: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
  run: async () => ({ text: "canvas updated" }),
};

test("arguments: an argument the schema does not declare is rejected at any depth", async () => {
  const harness = await start({ tools: [...TOOLS, CANVAS_TOOL] });
  try {
    const top = await harness.client.callTool({
      name: "slack_update_canvas",
      arguments: { canvas_id: "F1", changes: { title: "x" }, extra: true },
    });
    assert.equal((top as { isError?: boolean }).isError, true);
    assert.match(textOf(top), /"extra" is not an argument/);
    assert.equal(harness.slack.calls.postMessage.length, 0, "no card for a rejected call");
    assert.deepEqual(harness.remote.calls, []);

    const nested = await harness.client.callTool({
      name: "slack_update_canvas",
      arguments: { canvas_id: "F1", changes: { title: "x", secret: "y" } },
    });
    assert.equal((nested as { isError?: boolean }).isError, true);
    assert.match(textOf(nested), /"changes\.secret" is not an argument/);
    assert.deepEqual(harness.remote.calls, []);
  } finally {
    await harness.close();
  }
});

test("arguments: a tool without a usable schema is dropped, and the others still work", async () => {
  // The remote list is faked directly: the real MCP transport would refuse to
  // carry an invalid schema, and the point here is what this bot does with one.
  const listed = [
    {
      name: "slack_search_public",
      description: "Search public channels",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
    },
    { name: "slack_no_schema", description: "no schema" },
    { name: "slack_bad_schema", inputSchema: { type: "object", properties: "nope" } },
    { name: "slack_not_object", inputSchema: { type: "string" } },
  ];
  const calls: string[] = [];
  const client: SlackMcpClient = {
    listTools: async () => ({ tools: listed }),
    callTool: async ({ name }) => {
      calls.push(name);
      return { content: [{ type: "text", text: "CSHARED still works" }] };
    },
    close: async () => undefined,
  };
  const harness = await start({ inRequesterDm: true, createClient: () => client });
  try {
    const tools = await harness.client.listTools();
    assert.deepEqual(tools.tools.map((tool) => tool.name), ["slack_search_public"]);
    const result = await harness.client.callTool({
      name: "slack_search_public",
      arguments: { query: "still works" },
    });
    assert.equal((result as { isError?: boolean }).isError, undefined);
    assert.deepEqual(calls, ["slack_search_public"]);
    // A dropped tool is simply not offered.
    const dropped = await harness.client.callTool({ name: "slack_bad_schema", arguments: {} });
    assert.match(textOf(dropped), /does not offer a tool/);
  } finally {
    await harness.close();
  }
});

test("arguments: the schema helpers refuse what they should, and descriptions are capped", () => {
  assert.equal(sanitizeInputSchema(undefined), null);
  assert.equal(sanitizeInputSchema({}), null);
  assert.equal(sanitizeInputSchema({ type: "array" }), null);
  assert.equal(sanitizeInputSchema({ type: "object", properties: { a: 1 } }), null);
  assert.deepEqual(sanitizeInputSchema({ type: "object", properties: {} }), {
    type: "object",
    properties: {},
  });

  const schema = {
    type: "object",
    properties: { a: { type: "string" }, nested: { type: "object", properties: { b: { type: "string" } } } },
  };
  assert.equal(unknownArgumentPath(schema, {}), null);
  assert.equal(unknownArgumentPath(schema, { a: "x", nested: { b: "y" } }), null);
  assert.equal(unknownArgumentPath(schema, { nope: 1 }), "nope");
  assert.equal(unknownArgumentPath(schema, { nested: { b: "y", c: 1 } }), "nested.c");
  assert.equal(unknownArgumentPath(schema, []), "(arguments)");
  // additionalProperties opens the schema for that level only.
  assert.equal(
    unknownArgumentPath(
      { type: "object", properties: {}, additionalProperties: true },
      { anything: 1 },
    ),
    null,
  );

  const long = "d".repeat(MAX_FORWARDED_DESCRIPTION_CHARS + 50);
  assert.equal(capDescription(long).length, MAX_FORWARDED_DESCRIPTION_CHARS);
  assert.equal(capDescription("short"), "short");
});

// ---------------------------------------------------------------------------
// Retries: reads once on a connection error, writes never
// ---------------------------------------------------------------------------

const WRITE_TOOL: FakeMcpTool = {
  name: "slack_send_message",
  description: "Send a message",
  inputSchema: {
    type: "object",
    properties: { channel_id: { type: "string" }, text: { type: "string" } },
  },
  run: async () => ({ text: "sent" }),
};

function transportFailureClient(args: {
  name: string;
  /** How many calls fail with a dropped session before success. */
  failures: number;
  error: () => unknown;
  resultText: string;
}): { client: SlackMcpClient; calls: number[][]; connects: () => number } {
  const calls: number[][] = [];
  let failures = args.failures;
  let connects = 0;
  const client: SlackMcpClient & { connect: () => Promise<void> } = {
    connect: async () => {
      connects += 1;
    },
    listTools: async () => ({
      tools: [
        {
          name: args.name,
          description: "fake",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" }, channel_id: { type: "string" }, text: { type: "string" } },
          },
        },
      ],
    }),
    callTool: async () => {
      calls.push([]);
      if (failures > 0) {
        failures -= 1;
        throw args.error();
      }
      return { content: [{ type: "text", text: args.resultText }] };
    },
    close: async () => undefined,
  };
  return { client, calls, connects: () => connects };
}

test("retry: a read is retried once after a dropped session", async () => {
  const fake = transportFailureClient({
    name: "slack_search_public",
    failures: 1,
    error: () => new StreamableHTTPError(404, "Session not found"),
    resultText: "CPUBLIC recovered",
  });
  const harness = await start({ inRequesterDm: true, createClient: () => fake.client });
  try {
    const result = await harness.client.callTool({
      name: "slack_search_public",
      arguments: { query: "deploy" },
    });
    assert.equal((result as { isError?: boolean }).isError, undefined);
    assert.match(textOf(result), /recovered/);
    assert.equal(fake.calls.length, 2, "one retry, not more");
    // One connect at startup, one reconnect for the retry.
    assert.equal(fake.connects(), 2);
  } finally {
    await harness.close();
  }
});

test("retry: a read's tool-level error is not retried", async () => {
  let calls = 0;
  const client: SlackMcpClient = {
    listTools: async () => ({
      tools: [
        {
          name: "slack_search_public",
          inputSchema: { type: "object", properties: { query: { type: "string" } } },
        },
      ],
    }),
    callTool: async () => {
      calls += 1;
      throw new Error("invalid_arguments: query is required");
    },
    close: async () => undefined,
  };
  const harness = await start({ inRequesterDm: true, createClient: () => client });
  try {
    const result = await harness.client.callTool({
      name: "slack_search_public",
      arguments: { query: "x" },
    });
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.equal(calls, 1);
  } finally {
    await harness.close();
  }
});

test("retry: a write is never retried, and says the outcome is unknown", async () => {
  const fake = transportFailureClient({
    name: "slack_send_message",
    failures: 1,
    error: () => new StreamableHTTPError(404, "Session not found"),
    resultText: "sent twice",
  });
  const harness = await start({ createClient: () => fake.client });
  try {
    const pending = harness.client.callTool({
      name: "slack_send_message",
      arguments: { channel_id: "C1", text: "post this once" },
    });
    await waitFor(() => harness.slack.calls.postMessage.length === 1, "the approval card");
    const id = approvalIdOf(harness.slack.calls.postMessage[0]!)!;
    harness.approvals.decide(id, "U1", "approve");
    const result = await pending;

    // Exactly one attempt: a retry could post the message twice.
    assert.equal(fake.calls.length, 1);
    assert.equal((result as { isError?: boolean }).isError, true);
    const text = textOf(result);
    assert.match(text, /UNKNOWN/);
    assert.match(text, /Check Slack first/);
    // The user is told as well, in the thread, not only the model.
    assert.equal(harness.slack.calls.postMessage.length, 2);
    assert.match(String(harness.slack.calls.postMessage[1]!.text), /couldn't confirm/i);
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// The approval card: names, workspace, readable text, exact arguments
// ---------------------------------------------------------------------------

test("card: ids are shown with names, the workspace, the text and the full arguments", async () => {
  const harness = await start();
  try {
    const pending = harness.client.callTool({
      name: "slack_send_message",
      arguments: {
        channel_id: "C1",
        text: "first line\nsecond line\n- a bullet",
      },
    });
    await waitFor(() => harness.slack.calls.postMessage.length === 1, "the approval card");
    const card = harness.slack.calls.postMessage[0]!;
    assert.deepEqual(validateBlocks(card.blocks), []);

    const plain = (card.blocks as Array<{ text?: { text?: string } }>)
      .map((block) => block.text?.text ?? "")
      .join("\n");
    const rendered = JSON.stringify(card.blocks);

    // The workspace and the channel name next to its id.
    assert.match(plain, /Workspace: Example Workspace \(T1\)/);
    assert.match(plain, /Channel: #general \(C1\)/);
    // The message text keeps its real line breaks…
    assert.match(plain, /first line\nsecond line\n- a bullet/);
    // …and the full arguments are there as well.
    assert.match(plain, /Full arguments:/);
    assert.match(plain, /"channel_id": "C1"/);

    const id = approvalIdOf(card)!;
    harness.approvals.decide(id, "U1", "cancel");
    await pending;
  } finally {
    await harness.close();
  }
});

test("card: a mention in the text is resolved to a user name beside the id", async () => {
  const harness = await start();
  try {
    const pending = harness.client.callTool({
      name: "slack_send_message",
      arguments: { channel_id: "C1", text: "hi <@U2>" },
    });
    await waitFor(() => harness.slack.calls.postMessage.length === 1, "the approval card");
    const plain = (harness.slack.calls.postMessage[0]!.blocks as Array<{
      text?: { text?: string };
    }>)
      .map((block) => block.text?.text ?? "")
      .join("\n");
    assert.match(plain, /User: @alice \(U2\)/);
    const id = approvalIdOf(harness.slack.calls.postMessage[0]!)!;
    harness.approvals.decide(id, "U1", "cancel");
    await pending;
  } finally {
    await harness.close();
  }
});

test("card: arguments that redaction would change are refused, not silently altered", async () => {
  const harness = await start();
  try {
    const result = await harness.client.callTool({
      name: "slack_send_message",
      arguments: { channel_id: "C1", text: "my token is xoxp-1234-should-not-be-shown" },
    });
    assert.equal((result as { isError?: boolean }).isError, true);
    assert.match(textOf(result), /looks like a credential/);
    // Nothing was shown, nothing was approved, nothing was sent.
    assert.equal(harness.slack.calls.postMessage.length, 0);
    assert.deepEqual(harness.remote.calls, []);
  } finally {
    await harness.close();
  }
});

// ---------------------------------------------------------------------------
// Search results outside the DM
// ---------------------------------------------------------------------------

test("results: a search result whose channel cannot be verified is withheld outside the DM", async () => {
  const tools: FakeMcpTool[] = [
    {
      name: "slack_search_public",
      description: "Search public channels",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      // No channel id anywhere: the proxy cannot tell whether this came from a
      // public channel, so it must not relay it into a channel.
      run: async () => ({ text: "someone said something private-sounding" }),
    },
  ];
  const harness = await start({ tools, inRequesterDm: false });
  try {
    const result = await harness.client.callTool({
      name: "slack_search_public",
      arguments: { query: "anything" },
    });
    const text = textOf(result);
    assert.equal(text.includes("private-sounding"), false);
    assert.match(text, /couldn't verify that these search results/);
  } finally {
    await harness.close();
  }
});

test("results: a non-public result is dropped, a public one is kept, outside the DM", async () => {
  const tools: FakeMcpTool[] = [
    {
      name: "slack_search_public",
      description: "Search public channels",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      run: async () => ({
        text: JSON.stringify({
          ok: true,
          results: {
            messages: [
              { channel_id: "C1", channel_type: "public_channel", content: "public message" },
              { channel_id: "C1", channel_type: "private_channel", content: "private message" },
              { channel_id: "D1", content: "dm message" },
            ],
          },
        }),
      }),
    },
  ];
  const harness = await start({ tools, inRequesterDm: false });
  try {
    const result = await harness.client.callTool({
      name: "slack_search_public",
      arguments: { query: "anything" },
    });
    const text = textOf(result);
    assert.match(text, /public message/);
    assert.equal(text.includes("private message"), false);
    assert.equal(text.includes("dm message"), false);
    assert.match(text, /2 result\(s\) from non-public conversations were left out/);
    // The DM is unchanged: the same tool may show everything there.
    const dm = await start({ tools, inRequesterDm: true });
    try {
      const inside = await dm.client.callTool({
        name: "slack_search_public",
        arguments: { query: "anything" },
      });
      assert.match(textOf(inside), /private message/);
    } finally {
      await dm.close();
    }
  } finally {
    await harness.close();
  }
});

test("search flag: emoji search does not count as Slack search, user search does", async () => {
  // Checked against Slack's docs: the Real-time Search API covers messages,
  // files, channels and users through assistant.search.context. Emoji search is
  // `emoji:read` / emoji.list, which returns no retrieved conversation data, so
  // a run that only listed emoji keeps its session.
  const tools: FakeMcpTool[] = [
    {
      name: "slack_search_emojis",
      description: "List custom emoji",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      run: async () => ({ text: "party-parrot, shipit" }),
    },
    {
      name: "slack_search_users",
      description: "Search users",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      run: async () => ({ text: "U1 alice" }),
    },
  ];

  const emoji = await start({ tools });
  try {
    const result = await emoji.client.callTool({
      name: "slack_search_emojis",
      arguments: { query: "party" },
    });
    assert.equal((result as { isError?: boolean }).isError, undefined);
    assert.equal(emoji.proxy.usedSearch(), false);
  } finally {
    await emoji.close();
  }

  const users = await start({ tools });
  try {
    await users.client.callTool({ name: "slack_search_users", arguments: { query: "alice" } });
    assert.equal(users.proxy.usedSearch(), true);
  } finally {
    await users.close();
  }
});
