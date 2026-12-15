import "./keepAlive.js";
/**
 * The Slack MCP allowlist and read policy.
 *
 * These are the rules the proxy enforces, tested directly: unknown tools count
 * as writes, private content is DM-only, and a channel read outside the DM must
 * be a channel Slack verifies as public.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  SLACK_MCP_TOOLS,
  SLACK_SEARCH_TOOLS,
  checkReadAllowed,
  extractTargets,
  isWriteTool,
  knownToolNames,
  looksPrivate,
  policyForTool,
} from "../src/slackMcpPolicy.ts";

const publicFacts = async () => "public" as const;
const privateFacts = async () => "private" as const;
const throwingFacts = async () => {
  throw new Error("nope");
};

test("policy: known read and write tools are classified explicitly", () => {
  assert.deepEqual(policyForTool("slack_search_public"), {
    mode: "read",
    scope: "public-safe",
  });
  assert.equal(policyForTool("slack_read_channel")?.mode, "read");
  assert.equal(policyForTool("slack_read_channel")?.scope, "channel");
  assert.equal(policyForTool("slack_read_file")?.scope, "private-only");
  for (const name of [
    "slack_send_message",
    "slack_send_message_draft",
    "slack_schedule_message",
    "slack_add_reaction",
    "slack_create_canvas",
    "slack_update_canvas",
    "slack_get_file_upload_url",
    "slack_complete_file_upload",
    "slack_create_list",
    "slack_update_list",
    "slack_add_list_record",
    "slack_update_list_record",
    "slack_create_conversation",
  ]) {
    assert.equal(isWriteTool(name), true, name);
    assert.equal(policyForTool(name)?.mode, "write", name);
  }
});

test("policy: unknown or changed tools are writes (readOnlyHint is ignored)", () => {
  assert.equal(policyForTool("slack_send_message_v2"), null);
  assert.equal(isWriteTool("slack_send_message_v2"), true);
  assert.equal(isWriteTool("slack_new_admin_tool"), true);
  assert.equal(isWriteTool(""), true);
  assert.equal(isWriteTool("slack_read_channel"), false);
  // Nothing in the module ever reads annotations: the decision is only names.
  assert.equal(
    Object.keys(SLACK_MCP_TOOLS).some((name) => name.startsWith("slack_send")),
    true,
  );
});

test("policy: the search tools are exactly the ones that count as search use", () => {
  assert.deepEqual(
    [...SLACK_SEARCH_TOOLS].sort(),
    [
      "slack_search_channels",
      "slack_search_emojis",
      "slack_search_public",
      "slack_search_public_and_private",
      "slack_search_users",
    ],
  );
});

test("read: public search is allowed anywhere", async () => {
  for (const inRequesterDm of [true, false]) {
    const decision = await checkReadAllowed({
      tool: "slack_search_public",
      args: { query: "deployments" },
      inRequesterDm,
      facts: publicFacts,
    });
    assert.deepEqual(decision, { allowed: true });
  }
});

test("read: private search and private tools are DM only", async () => {
  for (const tool of [
    "slack_search_public_and_private",
    "slack_search_channels",
    "slack_search_users",
    "slack_read_canvas",
    "slack_read_file",
    "slack_read_list",
    "slack_read_user_profile",
    "slack_list_user_channels",
  ]) {
    const outside = await checkReadAllowed({
      tool,
      args: {},
      inRequesterDm: false,
      facts: publicFacts,
    });
    assert.equal(outside.allowed, false, tool);
    const inside = await checkReadAllowed({
      tool,
      args: {},
      inRequesterDm: true,
      facts: publicFacts,
    });
    assert.deepEqual(inside, { allowed: true }, tool);
  }
});

test("read: a channel read outside the DM needs a verified public channel", async () => {
  const allowed = await checkReadAllowed({
    tool: "slack_read_channel",
    args: { channel_id: "C0123456789" },
    inRequesterDm: false,
    facts: publicFacts,
  });
  assert.deepEqual(allowed, { allowed: true });

  const denied = await checkReadAllowed({
    tool: "slack_read_channel",
    args: { channel_id: "C0123456789" },
    inRequesterDm: false,
    facts: privateFacts,
  });
  assert.equal(denied.allowed, false);

  const unknown = await checkReadAllowed({
    tool: "slack_read_channel",
    args: { channel_id: "C0123456789" },
    inRequesterDm: false,
    facts: throwingFacts,
  });
  assert.equal(unknown.allowed, false);

  const noChannel = await checkReadAllowed({
    tool: "slack_read_channel",
    args: { limit: 10 },
    inRequesterDm: false,
    facts: publicFacts,
  });
  assert.equal(noChannel.allowed, false);
});

test("read: a channel name, a DM id or a user id is refused outside the DM", async () => {
  for (const args of [
    { channel_id: "#general" },
    { channel_id: "general" },
    { channel_id: "@someone" },
    { channel_id: "D0123456789" },
    { channel_id: "G0123456789" },
    { channel_id: "U0123456789" },
    { channel_id: 42 },
    { channel_id: "" },
  ]) {
    const decision = await checkReadAllowed({
      tool: "slack_read_channel",
      args,
      inRequesterDm: false,
      facts: publicFacts,
    });
    assert.equal(decision.allowed, false, JSON.stringify(args));
  }
});

test("read: a DM id is refused even inside the DM (only public channels)", async () => {
  const decision = await checkReadAllowed({
    tool: "slack_read_channel",
    args: { channel_id: "D0123456789" },
    inRequesterDm: true,
    facts: publicFacts,
  });
  assert.equal(decision.allowed, false);
});

test("read: search selectors (in:/with:) are DM only", async () => {
  for (const query of [
    "budget in:#secret-plans",
    "with:@someone launch plan",
    "channel:C0123456789 budgets",
  ]) {
    const outside = await checkReadAllowed({
      tool: "slack_search_public",
      args: { query },
      inRequesterDm: false,
      facts: publicFacts,
    });
    assert.equal(outside.allowed, false, query);
    const inside = await checkReadAllowed({
      tool: "slack_search_public",
      args: { query },
      inRequesterDm: true,
      facts: publicFacts,
    });
    assert.deepEqual(inside, { allowed: true }, query);
  }
});

test("read: a message permalink names a channel and is checked", async () => {
  const link = "https://example.slack.com/archives/C0123456789/p1700000000000000";
  const allowed = await checkReadAllowed({
    tool: "slack_read_thread",
    args: { channel_id: "C0123456789", permalink: link },
    inRequesterDm: false,
    facts: publicFacts,
  });
  assert.deepEqual(allowed, { allowed: true });

  const denied = await checkReadAllowed({
    tool: "slack_read_thread",
    args: { permalink: link },
    inRequesterDm: false,
    facts: privateFacts,
  });
  assert.equal(denied.allowed, false);

  const looksLikeLink = await checkReadAllowed({
    tool: "slack_read_thread",
    args: { permalink: "https://example.slack.com/archives/secret-channel/p123" },
    inRequesterDm: false,
    facts: publicFacts,
  });
  assert.equal(looksLikeLink.allowed, false);
});

test("read: a write tool is never allowed through the read path", async () => {
  const decision = await checkReadAllowed({
    tool: "slack_send_message",
    args: { channel_id: "C0123456789", text: "hi" },
    inRequesterDm: true,
    facts: publicFacts,
  });
  assert.equal(decision.allowed, false);
});

test("read: an unknown tool is refused by name", async () => {
  const decision = await checkReadAllowed({
    tool: "slack_mystery_tool",
    args: {},
    inRequesterDm: true,
    facts: publicFacts,
  });
  assert.equal(decision.allowed, false);
});

test("targets: ids, arrays, links and modifiers are all extracted", () => {
  const targets = extractTargets({
    channel_id: "C1",
    channel_ids: ["C2", "D3"],
    text: "see https://x.slack.com/archives/C4/p1700000000000000 and in:#ops",
  });
  assert.deepEqual(targets.conversationIds.sort(), ["C1", "C2", "C4", "D3"]);
  assert.equal(targets.modifier, true);
  assert.equal(targets.unverifiable, false);

  const named = extractTargets({ channel_id: "#ops" });
  assert.equal(named.unverifiable, true);

  assert.equal(extractTargets({ query: "in: #ops" }).modifier, true);
  assert.equal(extractTargets({ query: "launch plan" }).modifier, false);
  assert.equal(extractTargets({ query: "inline: notes" }).modifier, false);
});

test("targets: looksPrivate covers DM, group DM and user ids", () => {
  assert.equal(looksPrivate("D0123456789"), true);
  assert.equal(looksPrivate("G0123456789"), true);
  assert.equal(looksPrivate("U0123456789"), true);
  assert.equal(looksPrivate("W0123456789"), true);
  assert.equal(looksPrivate("C0123456789"), false);
});

test("policy: every known tool name is lowercased with the slack_ prefix", () => {
  for (const name of knownToolNames()) {
    assert.match(name, /^slack_[a-z0-9_]+$/);
  }
});
