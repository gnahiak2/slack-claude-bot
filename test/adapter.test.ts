import test from "node:test";
import assert from "node:assert/strict";

import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

import {
  AgentSdkEventAdapter,
  type AgentSdkAdapterOptions,
} from "../src/adapters/agentSdk.ts";
import type { AgentEvent } from "../src/events.ts";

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

test("adapter: subagent traffic is ignored", () => {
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

  assert.deepEqual(events, []);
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
