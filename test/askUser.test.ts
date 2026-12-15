import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import type { WebClient } from "@slack/web-api";

import { ApprovalRegistry, CLARIFICATION_TIMEOUT_MS } from "../src/approvals.ts";
import {
  ASK_USER_CANCEL_ACTION_ID,
  ASK_USER_MAX_QUESTIONS,
  ASK_USER_OPEN_ACTION_ID,
  ASK_USER_SUBMIT_CALLBACK,
  askUserBlocks,
  askUserModal,
  normalizeQuestions,
  parseAskUserSubmission,
  type AskQuestion,
} from "../src/askUser.ts";
import { createSlackTools, type SlackToolContext } from "../src/slackTools.ts";
import type { AccessLookup } from "../src/slackAccess.ts";
import { waitFor } from "./helpers.ts";

const access: AccessLookup = {
  facts: async () => ({ kind: "public", botIsMember: true }),
  isMember: async () => true,
  isGuest: async () => false,
};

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

function context(overrides: Partial<SlackToolContext> = {}): SlackToolContext {
  return {
    userId: "U1",
    channel: "D1",
    threadTs: "1.0",
    triggerTs: "1.1",
    channelType: "im",
    workspaceDir: "/w/U1",
    uid: 20000,
    signal: new AbortController().signal,
    ...overrides,
  };
}

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{
  content: Array<{ text: string }>;
  isError?: boolean;
}>;

function askUserTool(deps: { client: WebClient; approvals: ApprovalRegistry; context?: SlackToolContext }) {
  const built = createSlackTools({
    client: deps.client,
    approvals: deps.approvals,
    context: deps.context ?? context(),
    access,
    conversations: async () => ({ items: [], complete: true }),
    sandboxed: false,
  });
  const registered = (
    built.server.instance as unknown as {
      _registeredTools: Record<string, { handler: Handler }>;
    }
  )._registeredTools;
  return registered.ask_user!.handler;
}

async function waitForPending(registry: ApprovalRegistry): Promise<void> {
  await waitFor(() => registry.size > 0, "ask_user to register a clarification");
}

function cardRequestId(call: { args: Record<string, any> }): string {
  const blocks = call.args.blocks as Array<Record<string, unknown>>;
  const actions = blocks.find((block) => block.type === "actions") as {
    elements?: Array<{ action_id?: string; value?: string }>;
  };
  for (const element of actions.elements ?? []) {
    if (element.action_id === ASK_USER_OPEN_ACTION_ID && element.value) return element.value;
  }
  throw new Error("no Answer questions button");
}

const QUESTIONS = [
  {
    question: "Which environment?",
    options: [{ label: "Staging" }, { label: "Production" }],
  },
  {
    question: "What should I include?",
    options: [{ label: "Logs" }, { label: "Metrics" }],
    multiSelect: true,
    allowFreeText: true,
  },
];

test("ask_user: questions are bounded to 4 questions with 2-4 options each", () => {
  assert.equal(normalizeQuestions([]).ok, false);
  assert.equal(normalizeQuestions(QUESTIONS).ok, true);

  const tooMany = Array.from({ length: ASK_USER_MAX_QUESTIONS + 1 }, () => QUESTIONS[0]);
  assert.equal(normalizeQuestions(tooMany).ok, false);

  assert.equal(
    normalizeQuestions([{ question: "One?", options: [{ label: "yes" }] }]).ok,
    false,
  );
  assert.equal(
    normalizeQuestions([
      { question: "Too many?", options: [{ label: "a" }, { label: "b" }, { label: "c" }, { label: "d" }, { label: "e" }] },
    ]).ok,
    false,
  );
  const parsed = normalizeQuestions([
    {
      question: "  Pick   one ",
      header: "Choice",
      options: [{ label: "A", description: "first" }, { label: "B" }],
      multiSelect: true,
      freeText: true,
    },
  ]);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.questions[0]!.question, "Pick one");
    assert.equal(parsed.questions[0]!.multiSelect, true);
    assert.equal(parsed.questions[0]!.allowFreeText, true);
    assert.deepEqual(parsed.questions[0]!.options, [
      { label: "A", description: "first" },
      { label: "B" },
    ]);
  }
});

test("ask_user: card and modal render options, multi-select and free text", () => {
  const normalized = normalizeQuestions(QUESTIONS);
  assert.ok(normalized.ok);
  if (!normalized.ok) return;
  const questions = normalized.questions as AskQuestion[];

  const blocks = askUserBlocks({
    id: "req-1",
    requesterId: "U1",
    questions,
  });
  const actionBlocks = blocks.filter((block) => block.type === "actions");
  assert.equal(actionBlocks.length, 1);
  assert.ok(JSON.stringify(blocks).includes(ASK_USER_OPEN_ACTION_ID));
  assert.ok(JSON.stringify(blocks).includes(ASK_USER_CANCEL_ACTION_ID));

  const modal = askUserModal({ id: "req-1", questions });
  assert.equal(modal.callback_id, ASK_USER_SUBMIT_CALLBACK);
  assert.equal(modal.private_metadata, "req-1");
  const json = JSON.stringify(modal);
  assert.ok(json.includes("checkboxes"));
  assert.ok(json.includes("radio_buttons"));
  assert.ok(json.includes("plain_text_input"));
  assert.ok(modal.blocks.length <= 100);

  const answers = parseAskUserSubmission(questions, {
    q0_options: { q0_choose: { selected_option: { value: "opt_1" } } },
    q1_options: {
      q1_choose: { selected_options: [{ value: "opt_0" }, { value: "opt_1" }] },
    },
    q1_text: { q1_free: { value: "include traces" } },
  });
  assert.deepEqual(answers, {
    answers: [
      { question: "Which environment?", selected: ["Production"], text: null },
      {
        question: "What should I include?",
        selected: ["Logs", "Metrics"],
        text: "include traces",
      },
    ],
  });
});

test("ask_user: registry rules — requester only, single use, timeout, Stop abort", async () => {
  assert.equal(CLARIFICATION_TIMEOUT_MS, 10 * 60 * 1000);
  const registry = new ApprovalRegistry({ idFactory: () => "c1" });
  const controller = new AbortController();
  const pending = registry.createClarification({
    userId: "U1",
    channel: "C1",
    threadTs: "1.0",
    signal: controller.signal,
    payload: ["q"],
  });

  assert.equal(registry.getClarification("c1", "U2").ok, false);
  assert.equal(registry.answerClarification("c1", "U2", { a: 1 }), "not-yours");
  assert.equal(registry.size, 1);
  assert.equal(registry.answerClarification("c1", "U1", { a: 1 }), "answered");
  assert.deepEqual(await pending.outcome, { status: "answered", answers: { a: 1 } });
  assert.equal(registry.answerClarification("c1", "U1", { a: 2 }), "duplicate");

  const timeout = new ApprovalRegistry({ idFactory: () => "c2" });
  const expired = timeout.createClarification({
    userId: "U1",
    channel: "C1",
    threadTs: "1.0",
    timeoutMs: 10,
  });
  assert.deepEqual(await expired.outcome, { status: "denied", by: "timeout" });

  const aborting = new ApprovalRegistry({ idFactory: () => "c3" });
  const stop = new AbortController();
  const stopped = aborting.createClarification({
    userId: "U1",
    channel: "C1",
    threadTs: "1.0",
    signal: stop.signal,
  });
  stop.abort();
  assert.deepEqual(await stopped.outcome, { status: "denied", by: "abort" });

  const cancelled = new ApprovalRegistry({ idFactory: () => "c4" });
  const req = cancelled.createClarification({ userId: "U1", channel: "C1", threadTs: "1.0" });
  assert.equal(cancelled.cancelClarification("c4", "U2"), "not-yours");
  assert.equal(cancelled.cancelClarification("c4", "U1"), "answered");
  assert.deepEqual(await req.outcome, { status: "denied", by: "requester" });
});

test("ask_user tool: posts a card, waits for the requester's modal answers, returns them", async () => {
  const { client, calls } = fakeClient();
  const registry = new ApprovalRegistry();
  const handler = askUserTool({ client, approvals: registry });

  const pending = handler({ questions: QUESTIONS }, {});
  await waitForPending(registry);
  const post = calls.find((call) => call.method === "chat.postMessage");
  assert.ok(post);
  assert.equal(post!.args.thread_ts, "1.0");
  const id = cardRequestId(post!);

  const looked = registry.getClarification(id, "U1");
  assert.equal(looked.ok, true);
  assert.equal(registry.answerClarification(id, "U2", {}), "not-yours");
  assert.equal(
    registry.answerClarification(id, "U1", {
      answers: [{ question: "Which environment?", selected: ["Staging"], text: null }],
    }),
    "answered",
  );

  const result = await pending;
  assert.ok(!result.isError);
  assert.match(result.content[0]!.text, /Staging/);
  assert.ok(calls.some((call) => call.method === "chat.update"));
});

test("ask_user tool: Stop aborts a waiting question and refuses scheduled runs", async () => {
  const { client } = fakeClient();
  const registry = new ApprovalRegistry();
  const controller = new AbortController();
  const handler = askUserTool({
    client,
    approvals: registry,
    context: context({ signal: controller.signal }),
  });
  const pending = handler({ questions: QUESTIONS }, {});
  await waitForPending(registry);
  controller.abort();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(result.content[0]!.text, /stopped/);

  // Scheduled runs do not have the tool at all.
  const scheduledBuilt = createSlackTools({
    client,
    approvals: new ApprovalRegistry(),
    context: context({ scheduled: true }),
    access,
    conversations: async () => ({ items: [], complete: true }),
    sandboxed: false,
  });
  const registered = (
    scheduledBuilt.server.instance as unknown as {
      _registeredTools: Record<string, unknown>;
    }
  )._registeredTools;
  assert.equal(registered.ask_user, undefined);
  assert.ok(!scheduledBuilt.allowedTools.includes("mcp__slack__ask_user"));
});

test("ask_user: model-supplied labels cannot ping a channel or forge a link", () => {
  const normalized = normalizeQuestions([
    {
      question: "<!channel> urgent? <https://evil.example|your bank>",
      options: [
        {
          label: "<!here> deploy",
          description: "<https://evil.example|click me> now",
        },
        { label: "safe" },
      ],
    },
  ]);
  assert.ok(normalized.ok);
  if (!normalized.ok) return;
  const questions = normalized.questions as AskQuestion[];
  const blocks = askUserBlocks({ id: "req", requesterId: "U1", questions });
  const json = JSON.stringify(blocks);
  // No raw broadcast mention or raw link token survives into the posted card.
  assert.ok(!json.includes("<!channel>"), "no channel ping");
  assert.ok(!json.includes("<!here>"), "no here ping");
  assert.ok(!json.includes("<https://evil.example"), "no forged link");
  // Broadcast mentions become inert plain text; links stay readable text.
  assert.ok(json.includes("@channel"));
  assert.ok(json.includes("&lt;https://evil.example|your bank&gt;"));
  // The body stays inside a section's 3000 character limit.
  for (const block of blocks) {
    if (block.type === "section") {
      const text = (block as { text?: { text?: string } }).text?.text ?? "";
      assert.ok(text.length <= 3000, `section text ${text.length} > 3000`);
    }
  }

  // The modal uses plain_text for labels/options, which Slack never parses.
  const modal = askUserModal({ id: "req", questions });
  const modalJson = JSON.stringify(modal);
  assert.ok(!modalJson.includes("<!channel>"));
  assert.ok(modalJson.includes("plain_text"));
});
