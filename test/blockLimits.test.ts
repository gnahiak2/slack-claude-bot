import "./keepAlive.js";
/**
 * Every card, modal and the Home view must fit Slack's documented limits at
 * maximum sizes, and modal validation must keep the modal open with field
 * errors instead of closing it.
 *
 * Limits come from docs.slack.dev (see src/blockLimits.ts for the citations):
 * text objects 3000, headers 150, sections 3000, contexts 10 elements,
 * actions 25 elements, 50 blocks per message, 100 per view, modal title/submit
 * 24, private_metadata 3000, plain_text_input max_length 1-3000, `optional` on
 * the input block only.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  APPROVAL_BODY_MAX_CHARS,
  approvalBlocks,
  splitApprovalBody,
} from "../src/approvals.ts";
import {
  askUserBlocks,
  askUserModal,
  normalizeQuestions,
} from "../src/askUser.ts";
import {
  validateBlocks,
  validateHomeView,
  validateMessage,
  validateModalView,
} from "../src/blockLimits.ts";
import { configureModal } from "../src/channelPolicy.ts";
import {
  channelSettingsAnnouncement,
  MAX_CHANNEL_INSTRUCTIONS,
} from "../src/channelConfig.ts";
import {
  clearMemoryBlocks,
  memoryListBlocks,
  tasksListText,
} from "../src/commandViews.ts";
import {
  addConnectorModal,
  connectorPendingView,
  connectorResultView,
  connectorsCard,
} from "../src/connectorViews.ts";
import { homeView, type HomeState } from "../src/home.ts";
import { loginView } from "../src/login.ts";
import type { MemoryEntry } from "../src/memory.ts";
import { effortPickerBlocks } from "../src/commandViews.ts";
import { buildModelPolicy, modelPickerBlocks } from "../src/models.ts";
import { emptyTotals } from "../src/usage.ts";
import { statsCardBlocks, workspaceStatsBlocks } from "../src/stats.ts";
import { validationErrorResponse } from "../src/modalHandlers.ts";

const POLICY = buildModelPolicy({});

function assertValidModal(view: unknown, label: string): void {
  const problems = validateModalView(view);
  assert.deepEqual(problems, [], `${label}:\n${problems.join("\n")}`);
}

function assertValidMessage(blocks: unknown, label: string): void {
  const problems = validateMessage({ blocks });
  assert.deepEqual(problems, [], `${label}:\n${problems.join("\n")}`);
}

function entry(index: number): MemoryEntry {
  return {
    id: `id-${index}-abcdef`,
    text: "n".repeat(300),
    createdAt: "2026-12-15T00:00:00.000Z",
    createdBy: "U1",
  };
}

test("block limits: ask_user card and modal fit at maximum sizes", () => {
  const questions = Array.from({ length: 4 }, (_, index) => ({
    question: "q".repeat(300),
    header: "h".repeat(40),
    options: Array.from({ length: 4 }, (_, option) => ({
      label: "l".repeat(100),
      description: "d".repeat(200),
    })),
    multiSelect: true,
    allowFreeText: true,
  }));
  const normalized = normalizeQuestions(questions);
  assert.ok(normalized.ok);
  if (!normalized.ok) return;

  assertValidMessage(
    askUserBlocks({ id: "id", requesterId: "U1", questions: normalized.questions }),
    "ask_user card",
  );
  assertValidModal(
    askUserModal({ id: "id", questions: normalized.questions }),
    "ask_user modal",
  );

  // `optional` belongs to the input block, never to its element.
  const modal = askUserModal({ id: "id", questions: normalized.questions });
  for (const block of modal.blocks) {
    if (block.type !== "input") continue;
    const element = (block as { element?: { optional?: unknown } }).element;
    assert.equal(element?.optional, undefined, "no optional on the element");
  }
});

test("block limits: the approval card fits, including the largest allowed body", () => {
  const view = {
    id: "approval-id",
    requesterId: "U1",
    title: "Allow this connector tool call?",
    destination: "connector `stub` · tool `write_thing`",
    body: "x".repeat(APPROVAL_BODY_MAX_CHARS),
    note: "n".repeat(500),
    allowAlways: true,
    alwaysLabel: "Always allow this tool",
  };
  assert.ok(splitApprovalBody(view.body) !== null);
  const blocks = approvalBlocks(view);
  assert.ok(blocks.length <= 50, `${blocks.length} blocks`);
  assertValidMessage(blocks, "approval card");
});

test("block limits: connector card, add modal and result views fit at maximum sizes", () => {
  const connectors = Array.from({ length: 8 }, (_, index) => ({
    id: `id-${index}`,
    name: `connector-${index}`.slice(0, 32),
    transport: "http" as const,
    url: `https://mcp${index}.example.com/${"p".repeat(200)}`,
    authHeader: { name: "Authorization", maskedValue: "****abcd" },
    enabled: true,
    readable: true,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  }));
  assertValidMessage(connectorsCard({ connectors }).blocks, "connectors card");
  assertValidModal(addConnectorModal(), "add connector modal");
  assertValidModal(connectorPendingView(), "connector pending view");
  assertValidModal(
    addConnectorModal({
      values: {
        name: "n".repeat(32),
        url: `https://example.com/${"u".repeat(3000)}`,
        transport: "sse",
        headerName: "h".repeat(128),
        headerValue: "v".repeat(3000),
      },
      errors: { claude_connector_url: "x".repeat(300) },
    }),
    "add connector modal with prefilled maximum values",
  );
  assertValidModal(
    connectorResultView({ ok: true, name: "connector-0" }),
    "connector success view",
  );
});

test("block limits: channel settings modal and announcement fit at maximum sizes", () => {
  const config = {
    channelId: "C1",
    instructions: "i".repeat(MAX_CHANNEL_INSTRUCTIONS),
    defaultModel: POLICY.allowed[0] ?? null,
    defaultEffort: "max" as const,
    participation: "auto" as const,
    mutedThreads: [],
    monthlyBudgetUsd: 1234.56,
    updatedBy: "U1",
    updatedAt: "2026-12-15T00:00:00.000Z",
  };
  assertValidModal(
    configureModal({
      channel: "C1",
      config,
      policy: POLICY,
      adminsOnlyFieldsNote: "Only workspace admins/owners can change these instructions.",
    }),
    "configure modal",
  );

  const announcement = channelSettingsAnnouncement({
    userId: "U1",
    changes: ["instructions", "default model", "default effort", "participation", "monthly budget"],
    instructions: "i".repeat(MAX_CHANNEL_INSTRUCTIONS),
    instructionsChanged: true,
  });
  assertValidMessage(announcement.blocks, "channel settings announcement");
  assert.ok(
    !JSON.stringify(announcement.text).includes("iiii"),
    "the notification preview never carries the instructions",
  );
});

test("block limits: model/effort pickers, memory and task cards fit", () => {
  assertValidMessage(modelPickerBlocks("default", POLICY), "model picker");
  assertValidMessage(effortPickerBlocks("max"), "effort picker");
  const memory = {
    personal: { entries: Array.from({ length: 20 }, (_, i) => entry(i)), unreadable: 3 },
    channel: { entries: Array.from({ length: 20 }, (_, i) => entry(i + 20)), unreadable: 0 },
  };
  assertValidMessage(memoryListBlocks(memory).blocks, "memory list");
  assertValidMessage(clearMemoryBlocks({ channelAllowed: true }), "clear memory card");
  const tasksText = tasksListText(
    Array.from({ length: 20 }, (_, i) => ({
      id: `id-${i}`,
      ownerUserId: "U1",
      channel: "C1",
      threadTs: null,
      prompt: "p".repeat(4000),
      spec: { kind: "daily" as const, time: "09:00" },
      timezone: "UTC",
      enabled: true,
      createdAt: "2026-12-15T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
    })),
  );
  // tasksListText is plain message text, not blocks; it must still fit one post.
  assert.ok(tasksText.length <= 40_000);
});

test("block limits: stats cards fit at maximum sizes", () => {
  const totals = {
    ...emptyTotals(),
    runs: 999_999,
    inputTokens: 999_999_999,
    outputTokens: 999_999_999,
    cacheReadTokens: 999_999_999,
    cacheWriteTokens: 999_999_999,
    costUsd: 999_999.99,
    notionalCostUsd: 999_999.99,
    generationMs: 999_999_999,
    timedOutputTokens: 999_999_999,
    errors: 999,
    stopped: 999,
    estimatedRuns: 999,
  };
  assertValidMessage(
    statsCardBlocks({
      rows: [
        { label: "Today", totals, costUsd: 1 },
        { label: "Last 7 days", totals, costUsd: 1 },
        { label: "All time", totals, costUsd: 1 },
      ],
      topModel: "claude-opus-5-5",
      spark: Array.from({ length: 7 }, () => 999_999),
    }),
    "stats card",
  );
  assertValidMessage(
    workspaceStatsBlocks({
      rows: [{ label: "Today", totals, costUsd: 1 }],
      userCount: 999,
      users: Array.from({ length: 5 }, (_, i) => ({ userId: `U${i}`, tokens: 9_999_999 })),
    }),
    "workspace stats card",
  );
});

test("block limits: the login modal fits", () => {
  assertValidModal(
    loginView("U1", new Set(["oauth", "api"])),
    "login modal",
  );
});

test("block limits: the Home view fits at maximum sizes", () => {
  const totals = { ...emptyTotals(), runs: 999_999, inputTokens: 999_999_999 };
  const state: HomeState = {
    userId: "U1",
    credential: {
      state: "connected",
      kind: "api_key",
      masked: "sk-ant-api…abcd",
      savedAt: "2026-12-15T00:00:00.000Z",
    },
    model: { current: POLICY.defaultModel, usingDefault: true, policy: POLICY },
    sessions: 999,
    allowed: new Set(["oauth", "api"]),
    usage: {
      rows: [
        { label: "Today", totals, costUsd: 1 },
        { label: "Last 7 days", totals, costUsd: 1 },
        { label: "All time", totals, costUsd: 1 },
      ],
      topModel: "claude-opus-5-5",
      daily: Array.from({ length: 7 }, () => 999_999),
      footer: "full",
      usingDefault: true,
    },
    memory: {
      personal: Array.from({ length: 10 }, (_, i) => entry(i)),
      unreadable: 3,
    },
    schedules: Array.from({ length: 10 }, (_, i) => ({
      id: `schedule-${i}`,
      ownerUserId: "U1",
      channel: "C1",
      threadTs: null,
      prompt: "p".repeat(4000),
      spec: { kind: "daily" as const, time: "09:00" },
      timezone: "UTC",
      enabled: i % 2 === 0,
      createdAt: "2026-12-15T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
    })),
    effort: { current: "max", usingDefault: false },
    connectors: Array.from({ length: 5 }, (_, i) => ({
      id: `id-${i}`,
      name: `connector-${i}`.slice(0, 32),
      transport: "http" as const,
      url: `https://mcp${i}.example.com/${"p".repeat(200)}`,
      authHeader: null,
      enabled: true,
      readable: true,
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:00.000Z",
    })),
  };
  const blocks = homeView(state);
  assert.ok(blocks.length <= 100);
  const problems = validateHomeView({ type: "home", blocks });
  assert.deepEqual(problems, [], problems.join("\n"));
});

test("block limits: validator rejects the documented violations", () => {
  const problems = validateBlocks([
    {
      type: "input",
      block_id: "b",
      label: { type: "plain_text", text: "label" },
      element: {
        type: "plain_text_input",
        action_id: "a",
        max_length: 4096,
      },
    },
    {
      type: "input",
      block_id: "c",
      label: { type: "plain_text", text: "label" },
      element: { type: "checkboxes", action_id: "d", options: [], optional: true },
    },
    { type: "section", text: { type: "mrkdwn", text: "x".repeat(3001) } },
    { type: "header", text: { type: "plain_text", text: "x".repeat(151) } },
  ]);
  assert.ok(problems.some((problem) => problem.includes("max_length")));
  assert.ok(problems.some((problem) => problem.includes("belongs on the input block")));
  assert.ok(problems.some((problem) => problem.includes("3001 > 3000")));
  assert.ok(problems.some((problem) => problem.includes("151 > 150")));
  assert.ok(validateModalView({ type: "modal", title: { type: "plain_text", text: "x".repeat(25) }, blocks: [] }).length > 0);
});

test("modal validation: errors are returned for input blocks instead of closing", () => {
  const view = {
    type: "modal",
    blocks: [
      { type: "section", block_id: "intro" },
      { type: "input", block_id: "claude_cfg_instructions" },
      { type: "input", block_id: "claude_cfg_budget" },
    ],
  };
  const response = validationErrorResponse(view, {
    claude_cfg_instructions: "Instructions are limited to 3000 characters.",
    unknown_block: "Something else",
  });
  assert.equal(response.response_action, "errors");
  assert.equal(
    response.errors.claude_cfg_instructions,
    "Instructions are limited to 3000 characters.",
  );
  // Unknown block ids never surface as their own key: every key is an input
  // block of the submitted view (Slack would reject anything else).
  assert.ok(!("unknown_block" in response.errors));
  for (const key of Object.keys(response.errors)) {
    assert.ok(["claude_cfg_instructions", "claude_cfg_budget"].includes(key), key);
  }

  // Errors for two different fields are both kept.
  const two = validationErrorResponse(view, {
    claude_cfg_instructions: "bad instructions",
    claude_cfg_budget: "bad budget",
  });
  assert.equal(two.errors.claude_cfg_budget, "bad budget");

  // No errors at all still returns something Slack can show.
  const empty = validationErrorResponse(view, {});
  assert.equal(empty.response_action, "errors");
  assert.equal(Object.keys(empty.errors).length, 1);
});
