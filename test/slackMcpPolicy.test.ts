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
  filterPublicSearchResults,
  isWriteTool,
  knownToolNames,
  looksPrivate,
  policyForTool,
  searchModifiers,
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
  // Checked against Slack's docs: the message/file/channel/user searches go
  // through the Real-time Search API (assistant.search.context), whose terms
  // forbid storing the data. Emoji search lists custom emoji through
  // `emoji:read` (emoji.list) and is not part of that API, so it does not force
  // a session to be dropped.
  assert.deepEqual(
    [...SLACK_SEARCH_TOOLS].sort(),
    [
      "slack_search_channels",
      "slack_search_public",
      "slack_search_public_and_private",
      "slack_search_users",
    ],
  );
  assert.equal(SLACK_SEARCH_TOOLS.has("slack_search_emojis"), false);
  // …but it is still a read that is safe outside the DM.
  assert.deepEqual(policyForTool("slack_search_emojis"), {
    mode: "read",
    scope: "public-safe",
  });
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

test("read: a DM or group DM by id is allowed inside the requester's DM", async () => {
  // The requester's own DM with the bot is where private content belongs; only
  // a channel run is limited to public conversations.
  for (const id of ["D0123456789", "G0123456789", "U0123456789"]) {
    const inside = await checkReadAllowed({
      tool: "slack_read_channel",
      args: { channel_id: id },
      inRequesterDm: true,
      // Slack is not even asked: an id that can only be private needs no lookup.
      facts: async () => {
        throw new Error("facts must not be called for a private id");
      },
    });
    assert.deepEqual(inside, { allowed: true }, id);

    const outside = await checkReadAllowed({
      tool: "slack_read_channel",
      args: { channel_id: id },
      inRequesterDm: false,
      facts: publicFacts,
    });
    assert.equal(outside.allowed, false, id);
  }

  // A private channel id inside the DM is allowed even when Slack says private.
  const privateInside = await checkReadAllowed({
    tool: "slack_read_channel",
    args: { channel_id: "C0123456789" },
    inRequesterDm: true,
    facts: privateFacts,
  });
  assert.deepEqual(privateInside, { allowed: true });
});

test("read: a private channel id outside the DM is still refused", async () => {
  const decision = await checkReadAllowed({
    tool: "slack_read_channel",
    args: { channel_id: "C0123456789" },
    inRequesterDm: false,
    facts: privateFacts,
  });
  assert.equal(decision.allowed, false);
});

test("read: slack_list_todos and slack_read_list_comments are reads, DM only", async () => {
  for (const tool of ["slack_list_todos", "slack_read_list_comments"]) {
    assert.deepEqual(policyForTool(tool), { mode: "read", scope: "private-only" });
    const inside = await checkReadAllowed({
      tool,
      args: {},
      inRequesterDm: true,
      facts: publicFacts,
    });
    assert.deepEqual(inside, { allowed: true }, tool);
    const outside = await checkReadAllowed({
      tool,
      args: {},
      inRequesterDm: false,
      facts: publicFacts,
    });
    assert.equal(outside.allowed, false, tool);
  }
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
  // Any modifier that is not on the safe list counts, not just in:/with:.
  assert.equal(extractTargets({ query: "inline: notes" }).modifier, true);
  assert.equal(extractTargets({ Channel_ID: "C1" }).conversationIds.includes("C1"), true);
});

test("targets: looksPrivate covers DM, group DM and user ids", () => {
  assert.equal(looksPrivate("D0123456789"), true);
  assert.equal(looksPrivate("G0123456789"), true);
  assert.equal(looksPrivate("U0123456789"), true);
  assert.equal(looksPrivate("W0123456789"), true);
  assert.equal(looksPrivate("C0123456789"), false);
});

test("search: outside the DM only the safe modifiers are allowed, however they are written", async () => {
  const allowed = [
    "budget from:@alice",
    "launch after:2026-01-01",
    "plan before:2026-02-01",
    "notes on:2026-01-05",
    "standup during:last week",
    "has:link deploy plan",
    "see https://example.com/docs", // a URL scheme is not a modifier
    "meeting notes OR action items",
  ];
  const refused = [
    "budget in:#secret-plans",
    "budget in:secret",
    "BUDGET IN:#secret-plans",
    "-in:#secret-plans budget",
    "NOT in:#secret-plans budget",
    '"in:#secret-plans" budget',
    "(in:#secret-plans) budget",
    "[in:#secret-plans] budget",
    "budget in :#secret-plans",
    "launch with:@someone",
    "send this to:@someone",
    "is:saved plan",
    "channel:C0123456789 budgets",
    "conversation:C0123456789 budgets",
    "budget in:<#C0123456789>",
  ];

  for (const query of allowed) {
    const outside = await checkReadAllowed({
      tool: "slack_search_public",
      args: { query },
      inRequesterDm: false,
      facts: publicFacts,
    });
    assert.deepEqual(outside, { allowed: true }, query);
  }

  for (const query of refused) {
    const outside = await checkReadAllowed({
      tool: "slack_search_public",
      args: { query },
      inRequesterDm: false,
      facts: publicFacts,
    });
    assert.equal(outside.allowed, false, query);
    // The reason names the offending modifier so the model can fix the query.
    const match = /`([a-z]+):`/.exec(
      outside.allowed ? "" : (outside as { reason: string }).reason,
    );
    assert.ok(match, query);
    assert.ok(
      ["in", "with", "to", "is", "channel", "conversation"].includes(match![1]!),
      `${query} → ${match?.[1]}`,
    );
    // In the DM the same query is fine.
    const inside = await checkReadAllowed({
      tool: "slack_search_public",
      args: { query },
      inRequesterDm: true,
      facts: publicFacts,
    });
    assert.deepEqual(inside, { allowed: true }, query);
  }
});

test("search: separate filter arguments are checked the same way", async () => {
  const outside = async (args: Record<string, unknown>) =>
    checkReadAllowed({
      tool: "slack_search_public",
      args,
      inRequesterDm: false,
      facts: publicFacts,
    });

  assert.deepEqual(await outside({ query: "budget", limit: 10, sort: "timestamp" }), {
    allowed: true,
  });
  assert.deepEqual(await outside({ query: "budget", channel_types: ["public_channel"] }), {
    allowed: true,
  });
  assert.deepEqual(await outside({ query: "budget", content_types: ["messages", "files"] }), {
    allowed: true,
  });

  for (const args of [
    { query: "budget", channel_ids: ["C0123456789"] },
    { query: "budget", channel: "C0123456789" },
    { query: "budget", in_channel: "C0123456789" },
    { query: "budget", user_ids: ["U0123456789"] },
    { query: "budget", channel_types: ["private_channel"] },
    { query: "budget", channel_types: ["public_channel", "im"] },
    { query: "budget", content_types: ["users"] },
    { query: "budget", content_types: "channels" },
    { query: "budget", CHANNEL_IDS: ["C0123456789"] }, // case-insensitive
    { query: "budget", channel_types: [1] },
  ]) {
    const decision = await outside(args);
    assert.equal(decision.allowed, false, JSON.stringify(args));
  }
});

test("results: non-public and unverifiable search results are dropped outside the DM", async () => {
  const facts = async (id: string) =>
    id === "CPUBLIC" ? ("public" as const) : id === "CPRIVATE" ? ("private" as const) : null;

  const json = JSON.stringify({
    ok: true,
    results: {
      messages: [
        { channel_id: "CPUBLIC", channel_type: "public_channel", content: "public one" },
        { channel_id: "CPRIVATE", content: "private one" },
        { channel_id: "D0123", content: "dm one" },
        { content: "no channel at all" },
      ],
    },
  });
  const filtered = await filterPublicSearchResults({ text: json, facts });
  assert.equal(filtered.kept, 1);
  assert.equal(filtered.dropped, 3);
  assert.equal(filtered.withheldAll, false);
  assert.equal(filtered.text.includes("public one"), true);
  assert.equal(filtered.text.includes("private one"), false);
  assert.equal(filtered.text.includes("dm one"), false);

  // Nothing verifiable: the whole result is withheld.
  const nothing = await filterPublicSearchResults({
    text: "#random: someone said something",
    facts,
  });
  assert.equal(nothing.kept, 0);
  assert.equal(nothing.withheldAll, true);

  // Markdown with ids: a permalink line is kept only for a public channel id.
  const markdown = [
    "found 2 messages",
    "https://x.slack.com/archives/CPUBLIC/p1700000000000000 — public",
    "https://x.slack.com/archives/CPRIVATE/p1700000000000000 — private",
  ].join("\n");
  const lines = await filterPublicSearchResults({ text: markdown, facts });
  // The id-less header line cannot be attributed to a public channel either, so
  // it is dropped too; only the public permalink survives.
  assert.equal(lines.kept, 1);
  assert.equal(lines.dropped, 2);
  assert.equal(lines.withheldAll, false);
  assert.equal(lines.text.includes("CPUBLIC"), true);
  assert.equal(lines.text.includes("CPRIVATE"), false);

  // An empty result set is not "withheld".
  const empty = await filterPublicSearchResults({ text: '{"ok":true,"results":{"messages":[]}}', facts });
  assert.equal(empty.withheldAll, false);
  assert.equal(empty.dropped, 0);
});

test("policy: every known tool name is lowercased with the slack_ prefix", () => {
  for (const name of knownToolNames()) {
    assert.match(name, /^slack_[a-z0-9_]+$/);
  }
});
