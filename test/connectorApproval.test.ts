import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { WebClient } from "@slack/web-api";

import { waitFor } from "./helpers.ts";
import { ALWAYS_ACTION_ID, ApprovalRegistry } from "../src/approvals.ts";
import {
  createConnectorApprovalController,
  parseConnectorToolName,
} from "../src/connectorApproval.ts";
import { ConnectorPermissionStore } from "../src/connectorPermissions.ts";
import { addConnectorModal, connectorsCard, parseConnectorModal } from "../src/connectorViews.ts";

function fakeClient() {
  const calls: Array<{ method: string; args: Record<string, any> }> = [];
  let ts = 1700000000;
  const client = {
    chat: {
      postMessage: async (args: Record<string, any>) => {
        calls.push({ method: "chat.postMessage", args });
        ts += 1;
        return { ok: true, ts: `1700000000.${ts}` };
      },
      update: async (args: Record<string, any>) => {
        calls.push({ method: "chat.update", args });
        return { ok: true };
      },
    },
  };
  return { client: client as unknown as WebClient, calls };
}

async function pendingPermissions() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "scb-connperm-"));
  const store = new ConnectorPermissionStore(path.join(dir, "connector-permissions.json"));
  await store.init();
  return { store, dir };
}

function requestIdFromCard(call: { args: Record<string, any> }): string {
  const blocks = call.args.blocks as Array<Record<string, unknown>>;
  const actions = blocks.find((block) => block.type === "actions") as {
    elements?: Array<{ action_id?: string; value?: string }>;
  };
  const element = actions.elements?.find((item) => item.action_id === ALWAYS_ACTION_ID);
  assert.ok(element?.value, "connector approval card must have an Always allow button");
  return element!.value!;
}

async function waitForApproval(registry: ApprovalRegistry): Promise<void> {
  await waitFor(() => registry.size > 0, "the connector tool to register an approval");
}

function preTool(toolName: string, overrides: Record<string, unknown> = {}) {
  return {
    hook_event_name: "PreToolUse",
    tool_name: toolName,
    tool_input: { id: 42, text: "hello" },
    tool_use_id: "tool-1",
    session_id: "s1",
    transcript_path: "/tmp/x",
    cwd: "/w",
    ...overrides,
  } as never;
}

function decisionOf(result: unknown): "allow" | "deny" | "none" {
  const record = result as {
    continue?: boolean;
    hookSpecificOutput?: { permissionDecision?: string };
  };
  if (record.continue === true) return "allow";
  if (record.hookSpecificOutput?.permissionDecision === "deny") return "deny";
  if (record.hookSpecificOutput?.permissionDecision === "allow") return "allow";
  return "none";
}

test("connector tool name parsing only matches configured connector servers", () => {
  assert.deepEqual(parseConnectorToolName("mcp__stub__write_thing", ["stub"]), {
    server: "stub",
    tool: "write_thing",
  });
  assert.deepEqual(parseConnectorToolName("mcp__stub__a__b", ["stub", "other"]), {
    server: "stub",
    tool: "a__b",
  });
  assert.equal(parseConnectorToolName("mcp__slack__post_message", ["stub"]), null);
  assert.equal(parseConnectorToolName("Bash", ["stub"]), null);
});

test("connector approval: a stub MCP tool is denied until the requester approves", async () => {
  const { client, calls } = fakeClient();
  const registry = new ApprovalRegistry();
  const perms = await pendingPermissions();
  try {
    const controller = createConnectorApprovalController({
      client,
      approvals: registry,
      permissions: perms.store,
      userId: "U1",
      channel: "C1",
      threadTs: "1.0",
      signal: new AbortController().signal,
      connectorServers: ["stub"],
    });

    // A stand-in for the stub MCP server's side-effecting tool.
    let sideEffect = 0;
    const invokeStubTool = async () => {
      const result = await controller.hook(preTool("mcp__stub__write_thing"), "tool-1", {
        signal: new AbortController().signal,
      } as never);
      if (decisionOf(result) === "allow") sideEffect += 1;
      return result;
    };

    const pending = invokeStubTool();
    await waitForApproval(registry);
    const post = calls.find((call) => call.method === "chat.postMessage");
    assert.ok(post);
    assert.equal(sideEffect, 0, "the stub tool must not run while waiting for approval");
    assert.match(String(post!.args.text), /Write thing|write_thing|connector/i);

    const id = requestIdFromCard(post!);
    // Another user cannot approve.
    assert.equal(registry.decide(id, "U2", "approve"), "not-yours");
    assert.equal(registry.decide(id, "U1", "approve"), "approved");
    const result = await pending;
    assert.equal(decisionOf(result), "allow");
    assert.equal(sideEffect, 1);
    assert.ok(calls.some((call) => call.method === "chat.update"));

    // Next call asks again: approval was single-use.
    const second = invokeStubTool();
    await waitForApproval(registry);
    const post2 = calls.filter((call) => call.method === "chat.postMessage").at(-1)!;
    registry.decide(requestIdFromCard(post2), "U1", "cancel");
    assert.equal(decisionOf(await second), "deny");
    assert.equal(sideEffect, 1);
  } finally {
    await fs.rm(perms.dir, { recursive: true, force: true });
  }
});

test("connector approval: Always allow persists per user/connector/tool and skips later cards", async () => {
  const { client, calls } = fakeClient();
  const registry = new ApprovalRegistry();
  const perms = await pendingPermissions();
  try {
    const controller = createConnectorApprovalController({
      client,
      approvals: registry,
      permissions: perms.store,
      userId: "U1",
      channel: "C1",
      threadTs: "1.0",
      signal: new AbortController().signal,
      connectorServers: ["stub"],
    });
    const pending = controller.hook(preTool("mcp__stub__write_thing"), "tool-1", {} as never);
    await waitForApproval(registry);
    const post = calls.find((call) => call.method === "chat.postMessage")!;
    assert.equal(registry.decide(requestIdFromCard(post), "U1", "always"), "approved");
    assert.equal(decisionOf(await pending), "allow");
    assert.equal(perms.store.isAllowed("U1", "stub", "write_thing"), true);
    assert.equal(perms.store.isAllowed("U2", "stub", "write_thing"), false);
    assert.equal(perms.store.isAllowed("U1", "stub", "other_tool"), false);

    const before = calls.length;
    const again = await controller.hook(preTool("mcp__stub__write_thing"), "tool-2", {} as never);
    assert.equal(decisionOf(again), "allow");
    assert.equal(calls.length, before, "no new approval card for an always-allowed tool");

    // Persisted across reload.
    const reloaded = new ConnectorPermissionStore(
      path.join(perms.dir, "connector-permissions.json"),
    );
    await reloaded.init();
    assert.equal(reloaded.isAllowed("U1", "stub", "write_thing"), true);
  } finally {
    await fs.rm(perms.dir, { recursive: true, force: true });
  }
});

test("connector approval: abort, timeout and wrong-owner clicks deny; subagents are denied", async () => {
  const { client } = fakeClient();
  const registry = new ApprovalRegistry({ timeoutMs: 20 });
  const perms = await pendingPermissions();
  try {
    const stop = new AbortController();
    const controller = createConnectorApprovalController({
      client,
      approvals: registry,
      permissions: perms.store,
      userId: "U1",
      channel: "C1",
      threadTs: "1.0",
      signal: stop.signal,
      connectorServers: ["stub"],
    });
    const pending = controller.hook(preTool("mcp__stub__write_thing"), "t", {} as never);
    await waitForApproval(registry);
    stop.abort();
    assert.equal(decisionOf(await pending), "deny");

    const timed = await controller.hook(preTool("mcp__stub__write_thing"), "t2", {} as never);
    assert.equal(decisionOf(timed), "deny");

    await perms.store.allowTool("U1", "stub", "write_thing");
    const subagent = await controller.hook(
      preTool("mcp__stub__write_thing", { agent_id: "agent-1" }),
      "t3",
      {} as never,
    );
    assert.equal(decisionOf(subagent), "deny");
    assert.ok(!perms.store.isAllowed("U2", "stub", "write_thing"));
  } finally {
    await fs.rm(perms.dir, { recursive: true, force: true });
  }
});

test("connector approval: readOnlyHint skips approval for interactive runs, never for scheduled", async () => {
  const { client, calls } = fakeClient();
  const registry = new ApprovalRegistry();
  const perms = await pendingPermissions();
  try {
    const controller = createConnectorApprovalController({
      client,
      approvals: registry,
      permissions: perms.store,
      userId: "U1",
      channel: "C1",
      threadTs: "1.0",
      signal: new AbortController().signal,
      connectorServers: ["stub"],
    });
    controller.setMcpStatus([
      {
        name: "stub",
        status: "connected",
        tools: [
          { name: "read_thing", annotations: { readOnly: true } },
          { name: "write_thing", annotations: { readOnly: false } },
        ],
      },
    ]);

    const read = await controller.hook(preTool("mcp__stub__read_thing"), "t", {} as never);
    assert.equal(decisionOf(read), "allow");
    assert.equal(calls.length, 0);

    const scheduled = createConnectorApprovalController({
      client,
      approvals: registry,
      permissions: perms.store,
      userId: "U1",
      channel: "C1",
      threadTs: "1.0",
      signal: new AbortController().signal,
      connectorServers: ["stub"],
      scheduled: true,
    });
    scheduled.setMcpStatus([
      {
        name: "stub",
        status: "connected",
        tools: [{ name: "read_thing", annotations: { readOnly: true } }],
      },
    ]);
    const denied = await scheduled.hook(
      preTool("mcp__stub__read_thing"),
      "t",
      {} as never,
    );
    assert.equal(decisionOf(denied), "deny");

    // Scheduled runs may use always-allowed tools, and the hook passes through
    // non-connector tools to the other hooks/SDK.
    await perms.store.allowTool("U1", "stub", "read_thing");
    const allowed = await scheduled.hook(preTool("mcp__stub__read_thing"), "t", {} as never);
    assert.equal(decisionOf(allowed), "allow");
    const bash = await scheduled.hook(preTool("Bash"), "t", {} as never);
    assert.equal(decisionOf(bash), "allow");
    const slackTool = await scheduled.hook(preTool("mcp__slack__post_message"), "t", {} as never);
    assert.equal(decisionOf(slackTool), "allow");
  } finally {
    await fs.rm(perms.dir, { recursive: true, force: true });
  }
});

test("connector views: modal has validated fields and card masks nothing secret", () => {
  const modal = addConnectorModal();
  const json = JSON.stringify(modal);
  assert.ok(json.includes("https://mcp.example.com/mcp"));
  assert.ok(json.includes("Authorization"));
  const parsed = parseConnectorModal({
    claude_connector_name: { claude_connector_name_input: { value: " linear " } },
    claude_connector_url: {
      claude_connector_url_input: { value: " https://mcp.example.com/mcp " },
    },
    claude_connector_transport: {
      claude_connector_transport_select: { selected_option: { value: "sse" } },
    },
    claude_connector_header_name: {
      claude_connector_header_name_input: { value: "Authorization" },
    },
    claude_connector_header_value: {
      claude_connector_header_value_input: { value: "Bearer secret" },
    },
  });
  assert.deepEqual(parsed, {
    name: "linear",
    url: "https://mcp.example.com/mcp",
    transport: "sse",
    headerName: "Authorization",
    headerValue: "Bearer secret",
  });

  const card = connectorsCard({
    connectors: [
      {
        id: "id1",
        name: "linear",
        transport: "http",
        url: "https://mcp.linear.app/[redacted]",
        authHeader: { name: "Authorization", maskedValue: "[redacted]" },
        enabled: true,
        readable: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  });
  assert.ok(JSON.stringify(card.blocks).includes("Add connector"));
  assert.ok(!JSON.stringify(card).includes("Bearer secret"));
  assert.ok(!JSON.stringify(card).includes("/api/private"));
});

test("connector approval: arguments too long to show in full are refused without a card", async () => {
  const { client, calls } = fakeClient();
  const registry = new ApprovalRegistry();
  const perms = await pendingPermissions();
  try {
    const controller = createConnectorApprovalController({
      client,
      approvals: registry,
      permissions: perms.store,
      userId: "U1",
      channel: "C1",
      threadTs: "1.0",
      signal: new AbortController().signal,
      connectorServers: ["stub"],
    });
    const huge = "x".repeat(200_000);
    const result = await controller.hook(
      preTool("mcp__stub__write_thing", { tool_input: { payload: huge } }),
      "t-huge",
      {} as never,
    );
    assert.equal(decisionOf(result), "deny");
    assert.equal(calls.length, 0, "no approval card is posted for content it cannot show");
    assert.equal(registry.size, 0);
  } finally {
    await fs.rm(perms.dir, { recursive: true, force: true });
  }
});
