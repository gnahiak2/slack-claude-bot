import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import {
  AgentSdkEventAdapter,
  usageFromResult,
  type AgentSdkAdapterOptions,
} from "../src/adapters/agentSdk.ts";
import type { AgentEvent, AgentUsage } from "../src/events.ts";

function make(
  events: AgentEvent[],
  overrides: Partial<AgentSdkAdapterOptions> = {},
): AgentSdkEventAdapter {
  return new AgentSdkEventAdapter({
    textDeltas: true,
    fallbackModel: "fallback-model",
    emit: (event) => events.push(event),
    ...overrides,
  });
}

function push(adapter: AgentSdkEventAdapter, message: unknown): void {
  adapter.push(message as SDKMessage);
}

function assistant(content: unknown[], parent: string | null = null): unknown {
  return {
    type: "assistant",
    message: { role: "assistant", content },
    parent_tool_use_id: parent,
    uuid: "uuid",
    session_id: "s1",
  };
}

function user(content: unknown[], parent: string | null = null): unknown {
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: parent,
  };
}

test("adapter: init carries the session id and the effective model", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events);

  push(adapter, {
    type: "system",
    subtype: "init",
    session_id: "session-123",
    model: "claude-opus-5-5",
  });

  assert.equal(adapter.sessionId, "session-123");
  assert.equal(adapter.effectiveModel, "claude-opus-5-5");
  assert.deepEqual(events, []);
});

test("adapter: a complete tool_use becomes tool_start with its full input", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events);

  push(
    adapter,
    assistant([
      {
        type: "tool_use",
        id: "tool-1",
        name: "Read",
        input: { file_path: "src/index.ts" },
      },
    ]),
  );

  assert.deepEqual(events, [
    {
      type: "tool_start",
      id: "tool-1",
      name: "Read",
      input: { file_path: "src/index.ts" },
    },
  ]);
});

test("adapter: the same tool_use is never started twice", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events);
  const block = { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "ls" } };

  push(adapter, assistant([block]));
  push(adapter, assistant([block]));

  assert.equal(events.filter((event) => event.type === "tool_start").length, 1);
});

test("adapter: tool_result blocks become tool_end and keep success/failure", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events);

  push(
    adapter,
    user([
      { type: "tool_result", tool_use_id: "tool-1", is_error: false, content: "ok" },
      { type: "tool_result", tool_use_id: "tool-2", is_error: true, content: "bad" },
    ]),
  );

  assert.deepEqual(events, [
    { type: "tool_end", id: "tool-1", ok: true },
    { type: "tool_end", id: "tool-2", ok: false },
  ]);
});

test("adapter: streamed text deltas are emitted once, complete text is ignored", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events);

  push(adapter, {
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Hel" },
    },
    parent_tool_use_id: null,
    uuid: "u",
    session_id: "s1",
  });
  push(adapter, {
    type: "stream_event",
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "lo" },
    },
    parent_tool_use_id: null,
    uuid: "u",
    session_id: "s1",
  });
  push(adapter, assistant([{ type: "text", text: "Hello" }]));

  assert.deepEqual(events, [
    { type: "text_delta", text: "Hel" },
    { type: "text_delta", text: "lo" },
  ]);
});

test("adapter: without deltas, complete assistant text is emitted as one delta", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events, { textDeltas: false });

  push(adapter, assistant([{ type: "text", text: "Hello there" }]));

  assert.deepEqual(events, [{ type: "text_delta", text: "Hello there" }]);
});

test("adapter: thinking starts immediately and the summary arrives with the block", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events);

  push(adapter, {
    type: "stream_event",
    event: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    },
    parent_tool_use_id: null,
    uuid: "u",
    session_id: "s1",
  });
  push(adapter, assistant([{ type: "thinking", thinking: "Checking the files first" }]));

  assert.deepEqual(events, [
    { type: "thinking" },
    { type: "thinking", summary: "Checking the files first" },
  ]);
});

test("adapter: a new API message gets a fresh thinking indicator", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events);
  const start = {
    type: "stream_event",
    event: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    },
    parent_tool_use_id: null,
    uuid: "u",
    session_id: "s1",
  };
  const messageStart = {
    type: "stream_event",
    event: { type: "message_start", message: {} },
    parent_tool_use_id: null,
    uuid: "u",
    session_id: "s1",
  };

  push(adapter, start);
  push(adapter, messageStart);
  push(adapter, start);

  assert.deepEqual(events, [
    { type: "thinking" },
    { type: "thinking" },
  ]);
});

test("adapter: subagent traffic is nested, never a main-loop event", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events);

  push(
    adapter,
    assistant(
      [{ type: "tool_use", id: "sub-1", name: "Grep", input: { pattern: "x" } }],
      "parent-tool",
    ),
  );
  push(
    adapter,
    user([{ type: "tool_result", tool_use_id: "sub-1", is_error: false }], "parent-tool"),
  );

  // The Slack plan gets a nested line for the subagent; the answer stream and
  // the main action list stay untouched (see test/subagents.test.ts).
  assert.deepEqual(events, [
    {
      type: "subagent_action",
      parentId: "parent-tool",
      id: "sub-1",
      name: "Grep",
      input: { pattern: "x" },
    },
    { type: "subagent_action_end", parentId: "parent-tool", id: "sub-1", ok: true },
  ]);
});

test("adapter: finish emits done with cost and session", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events);

  adapter.finish({
    ok: true,
    text: "The answer",
    model: "claude-opus-5-5",
    costUsd: 0.0123,
    sessionId: "s1",
    errorKind: "none",
  });

  assert.deepEqual(events, [
    {
      type: "done",
      text: "The answer",
      model: "claude-opus-5-5",
      costUsd: 0.0123,
      sessionId: "s1",
    },
  ]);
});

test("adapter: finish emits one classified error, and only once", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events);

  adapter.finish({
    ok: false,
    text: "401 unauthorized",
    model: "claude-opus-5-5",
    costUsd: null,
    sessionId: null,
    errorKind: "auth",
  });
  adapter.finish({
    ok: true,
    text: "late",
    model: "m",
    costUsd: null,
    sessionId: null,
    errorKind: "none",
  });

  assert.deepEqual(events, [
    { type: "error", kind: "auth", message: "401 unauthorized" },
  ]);
});

test("adapter: an aborted run is reported as aborted, not as a failure", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events);

  adapter.finish({
    ok: false,
    aborted: true,
    text: "Stopped.",
    model: "m",
    costUsd: null,
    sessionId: "s1",
    errorKind: "none",
  });

  assert.deepEqual(events, [
    { type: "error", kind: "aborted", message: "Stopped." },
  ]);
  assert.equal(adapter.sessionId, "s1");
});

// ---------------------------------------------------------------------------
// Usage and tokens per second
// ---------------------------------------------------------------------------

function streamEvent(event: unknown): unknown {
  return {
    type: "stream_event",
    event,
    parent_tool_use_id: null,
    uuid: "u",
    session_id: "s1",
  };
}

function textDelta(text: string): unknown {
  return streamEvent({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text },
  });
}

function messageDelta(outputTokens: number): unknown {
  return streamEvent({
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: {
      output_tokens: outputTokens,
      input_tokens: 100,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  });
}

test("adapter: a streamed call reports its measured generation window", () => {
  const events: AgentEvent[] = [];
  let now = 0;
  const adapter = make(events, { now: () => now });

  push(adapter, streamEvent({ type: "message_start", message: {} }));
  now = 100;
  push(adapter, textDelta("Hel"));
  now = 2_100;
  push(adapter, textDelta("lo"));
  push(adapter, messageDelta(42));
  // The call already closed on message_delta; message_stop adds nothing.
  push(adapter, streamEvent({ type: "message_stop" }));

  const calls = events.filter((event) => event.type === "api_call");
  assert.deepEqual(calls, [{ type: "api_call", outputTokens: 42, generationMs: 2_000 }]);
  assert.deepEqual(adapter.generationSummary, { outputTokens: 42, generationMs: 2_000 });
  // Streaming still emits the answer text itself.
  assert.deepEqual(
    events.filter((event) => event.type === "text_delta"),
    [{ type: "text_delta", text: "Hel" }, { type: "text_delta", text: "lo" }],
  );
});

test("adapter: short calls and calls without usage never reach the meter", () => {
  const events: AgentEvent[] = [];
  let now = 0;
  const adapter = make(events, { now: () => now });

  push(adapter, streamEvent({ type: "message_start", message: {} }));
  now = 50;
  push(adapter, textDelta("ok"));
  now = 300;
  push(adapter, textDelta("!"));
  push(adapter, messageDelta(9)); // 250ms window: ignored
  push(adapter, streamEvent({ type: "message_stop" }));

  assert.deepEqual(events.filter((event) => event.type === "api_call"), []);
  assert.equal(adapter.generationSummary, null);
});

test("adapter: thinking and tool-input deltas count as generation time", () => {
  const events: AgentEvent[] = [];
  let now = 0;
  const adapter = make(events, { now: () => now });

  push(adapter, streamEvent({ type: "message_start", message: {} }));
  now = 10;
  push(
    adapter,
    streamEvent({
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "hm" },
    }),
  );
  now = 1_510;
  push(
    adapter,
    streamEvent({
      type: "content_block_delta",
      index: 1,
      delta: { type: "input_json_delta", partial_json: "{}" },
    }),
  );
  push(adapter, messageDelta(30));

  assert.deepEqual(
    events.filter((event) => event.type === "api_call"),
    [{ type: "api_call", outputTokens: 30, generationMs: 1_500 }],
  );
});

test("adapter: done carries the run usage when the result reported it", () => {
  const events: AgentEvent[] = [];
  const adapter = make(events);
  const usage: AgentUsage = {
    inputTokens: 12_345,
    outputTokens: 2_100,
    cacheReadTokens: 9_800,
    cacheWriteTokens: 120,
    costUsd: 0.04,
    turns: 3,
    apiDurationMs: 12_000,
    generationMs: 2_000,
    timedOutputTokens: 168,
    models: [
      {
        model: "claude-opus-5-5",
        inputTokens: 12_345,
        outputTokens: 2_100,
        cacheReadTokens: 9_800,
        cacheWriteTokens: 120,
        costUsd: 0.04,
      },
    ],
  };

  adapter.finish({
    ok: true,
    text: "The answer",
    model: "claude-opus-5-5",
    costUsd: 0.04,
    sessionId: "s1",
    errorKind: "none",
    usage,
  });

  assert.deepEqual(events, [
    {
      type: "done",
      text: "The answer",
      model: "claude-opus-5-5",
      costUsd: 0.04,
      sessionId: "s1",
      usage,
    },
  ]);
});

// ---------------------------------------------------------------------------
// Result message -> neutral usage
// ---------------------------------------------------------------------------

/** A fixture shaped exactly like sdk.d.ts:6788 (SDKResultSuccess). */
function resultFixture(overrides: Record<string, unknown> = {}): never {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 63_000,
    duration_api_ms: 12_000,
    is_error: false,
    num_turns: 3,
    result: "Done.",
    stop_reason: "end_turn",
    total_cost_usd: 0.0421,
    usage: {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {
      "claude-opus-5-5": {
        inputTokens: 12_345,
        outputTokens: 2_100,
        cacheReadInputTokens: 9_800,
        cacheCreationInputTokens: 120,
        webSearchRequests: 0,
        costUSD: 0.04,
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
      },
      "claude-haiku-5-5": {
        inputTokens: 800,
        outputTokens: 400,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        webSearchRequests: 0,
        costUSD: 0.0021,
        contextWindow: 200_000,
        maxOutputTokens: 64_000,
      },
    },
    permission_denials: [],
    uuid: "uuid",
    session_id: "s1",
    ...overrides,
  } as never;
}

test("adapter usage: modelUsage is summed, largest output first, cost from the result", () => {
  const usage = usageFromResult(resultFixture());
  assert.ok(usage !== null);

  // modelUsage covers subagents too, so it wins over the main-loop `usage`.
  assert.equal(usage.inputTokens, 13_145);
  assert.equal(usage.outputTokens, 2_500);
  assert.equal(usage.cacheReadTokens, 9_800);
  assert.equal(usage.cacheWriteTokens, 120);
  assert.equal(usage.costUsd, 0.0421);
  assert.equal(usage.turns, 3);
  assert.equal(usage.apiDurationMs, 12_000);

  assert.deepEqual(
    usage.models.map((model) => model.model),
    ["claude-opus-5-5", "claude-haiku-5-5"],
  );
  assert.equal(usage.models[0]?.costUsd, 0.04);
});

test("adapter usage: without modelUsage the top-level usage is used", () => {
  const usage = usageFromResult(
    resultFixture({
      modelUsage: {},
      usage: {
        input_tokens: 950,
        output_tokens: 120,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 7,
      },
    }),
  );
  assert.ok(usage !== null);
  assert.equal(usage.inputTokens, 950);
  assert.equal(usage.outputTokens, 120);
  assert.equal(usage.cacheReadTokens, 40);
  assert.equal(usage.cacheWriteTokens, 7);
  assert.deepEqual(usage.models, []);
});

test("adapter usage: an error result keeps whatever numbers it has", () => {
  const usage = usageFromResult(
    resultFixture({
      subtype: "error_during_execution",
      is_error: true,
      result: undefined,
      modelUsage: {},
      usage: {},
      total_cost_usd: 0,
      num_turns: 0,
    }),
  );
  assert.ok(usage !== null);
  assert.equal(usage.inputTokens, 0);
  assert.equal(usage.outputTokens, 0);
  assert.equal(usage.costUsd, 0);
  assert.equal(usage.turns, 0);
});
