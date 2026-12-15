/**
 * Claude Agent SDK -> provider-neutral events.
 *
 * This is the only module that imports Agent SDK message types. Everything
 * downstream (activity tracker, live renderer, Slack) consumes AgentEvent.
 *
 * Relevant SDK typings (sdk.d.ts, 0.3.346):
 *
 *   2077  Options.includePartialMessages   -> SDKPartialAssistantMessage
 *   2084  Options.forwardSubagentText      -> subagent text/thinking forwarding (left off)
 *   4145  SDKAssistantMessage { type: "assistant", message: BetaMessage, parent_tool_use_id }
 *   6477  SDKPartialAssistantMessage { type: "stream_event", event: BetaRawMessageStreamEvent }
 *   7458  SDKUserMessage      { type: "user", message: MessageParam }  // tool_result blocks
 *
 * Subagents (the Agent tool) are forwarded as nested progress: a tool_use named
 * `Agent` opens a lane whose id is the parent of every message the subagent
 * produces (`parent_tool_use_id`). Subagent *text* is never emitted as answer
 * text, and `forwardSubagentText` stays off, so the answer stream stays the
 * main conversation.
 *
 * Streaming shapes (Anthropic Messages API, beta):
 *
 *   content_block_start  { content_block: { type: "text" | "thinking" | "tool_use", ... } }
 *   content_block_delta  { delta: { type: "text_delta", text } | { type: "thinking_delta", thinking } }
 *   content_block_stop   { index }
 *
 * Usage (sdk.d.ts, 0.3.346; the API typings it re-exports):
 *
 *   1628  ModelUsage           { inputTokens, outputTokens, cacheReadInputTokens,
 *                                cacheCreationInputTokens, costUSD, ... }
 *   6684  SDKResultError       { usage: NonNullableUsage, modelUsage, duration_api_ms,
 *                                num_turns, total_cost_usd, ... }
 *   6788  SDKResultSuccess     { usage: NonNullableUsage, modelUsage, duration_api_ms,
 *                                num_turns, total_cost_usd, ... }
 *   6477  SDKPartialAssistantMessage { event: BetaRawMessageStreamEvent }
 *
 * ... and the raw stream events (@anthropic-ai/sdk, beta/messages/messages.d.ts):
 *
 *   4903  BetaRawMessageStartEvent { message, type: "message_start" }
 *   4836  BetaRawMessageDeltaEvent { delta, type: "message_delta", usage: BetaMessageDeltaUsage }
 *   4656  BetaMessageDeltaUsage    { output_tokens, input_tokens, cache_read_input_tokens, ... }
 *   4907  BetaRawMessageStopEvent  { type: "message_stop" }
 *
 * Tool input and thinking summaries are taken from the *complete* assistant
 * message, which follows the deltas: the complete block has the full JSON input
 * and the full (possibly summarized) thinking text, while a streamed block may
 * still be partial.
 *
 * Tokens per second is measured here, because only the stream carries the
 * timing: `message_start` opens a call, every `content_block_delta` advances it
 * and `message_delta` closes it with that call's cumulative `usage.output_tokens`.
 * See tps.ts for the rules and test/tps.test.ts for the behaviour.
 */

import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import type { AgentErrorKind } from "../errors.js";
import {
  type AgentEvent,
  type AgentModelUsage,
  type AgentUsage,
  type AgentUsageReport,
  eventErrorKind,
} from "../events.js";
import { TpsMeter, type TpsSummary } from "../tps.js";

export interface AgentSdkAdapterOptions {
  /** Emit text from stream_event deltas instead of complete assistant blocks. */
  textDeltas: boolean;
  /** Model requested for this run, used when the SDK never reports one. */
  fallbackModel: string | null;
  /** Clock for the tokens-per-second windows (injectable for tests). */
  now?: () => number;
  emit: (event: AgentEvent) => void;
}

export interface AgentSdkFinish {
  ok: boolean;
  aborted?: boolean;
  text: string;
  model: string | null;
  costUsd: number | null;
  sessionId: string | null;
  errorKind: AgentErrorKind;
  /** Token usage for the run, when a result message carried it. */
  usage?: AgentUsage | null;
}

interface ContentBlockLike {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
}

interface MessageLike {
  content?: unknown;
}

/**
 * The subagent tool's name in this SDK (sdk.d.ts: "invoked via the Agent
 * tool"; sdk.mjs maps the old `Task` name onto `Agent`). Both are accepted so
 * an older CLI still reports its lanes.
 */
const AGENT_TOOL_NAMES: ReadonlySet<string> = new Set(["Agent", "Task"]);

export function isAgentTool(name: string): boolean {
  return AGENT_TOOL_NAMES.has(name);
}

/**
 * What the Agent tool call says about the subagent: the agent type and the
 * short description Claude wrote for it. Both are model-authored, so the
 * activity layer cleans them before rendering.
 */
function agentHints(input: unknown): { agent: string; description: string } {
  const record =
    input !== null && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};

  const agent =
    typeof record.subagent_type === "string" && record.subagent_type.trim().length > 0
      ? record.subagent_type.trim()
      : "subagent";
  const description =
    typeof record.description === "string" ? record.description.trim() : "";

  return { agent, description };
}

function blocksOf(message: { message?: unknown }): ContentBlockLike[] {
  const content = (message.message as MessageLike | undefined)?.content;
  if (!Array.isArray(content)) return [];
  return content as ContentBlockLike[];
}

export class AgentSdkEventAdapter {
  private readonly startedTools = new Set<string>();
  private readonly startedThinkingBlocks = new Set<number>();
  /** Tool calls made inside a subagent, keyed by their own tool_use id. */
  private readonly startedSubagentTools = new Set<string>();
  /** Agent tool calls, so their result becomes `subagent_end`. */
  private readonly startedAgents = new Set<string>();
  private readonly tps: TpsMeter;
  private session: string | null = null;
  private model: string | null;
  private terminal = false;

  constructor(private readonly options: AgentSdkAdapterOptions) {
    this.model = options.fallbackModel;
    this.tps = new TpsMeter(options.now ?? (() => Date.now()));
  }

  /** The session id seen in init/result messages (if any). */
  get sessionId(): string | null {
    return this.session;
  }

  /** The model the SDK actually used, when it reports one. */
  get effectiveModel(): string | null {
    return this.model;
  }

  /**
   * Measured generation windows for this run (sum over the streamed API calls
   * that were long enough to time). Null when nothing was measurable.
   */
  get generationSummary(): TpsSummary | null {
    return this.tps.summary;
  }

  /** Translate one SDK message. Unknown message types are ignored. */
  push(message: SDKMessage): void {
    switch (message.type) {
      case "system":
        this.handleSystem(message);
        return;
      case "assistant":
        this.handleAssistant(message);
        return;
      case "user":
        this.handleUser(message);
        return;
      case "stream_event":
        this.handleStreamEvent(message);
        return;
      default:
        return;
    }
  }

  /**
   * Emit exactly one terminal event from the runner's final outcome. The
   * runner owns retry/classification; the adapter only shapes the event.
   */
  finish(result: AgentSdkFinish): void {
    if (this.terminal) return;
    this.terminal = true;

    if (result.sessionId) this.session = result.sessionId;

    if (result.aborted) {
      this.emit({ type: "error", kind: "aborted", message: result.text || "Stopped." });
      return;
    }

    if (result.ok) {
      this.emit({
        type: "done",
        text: result.text,
        model: result.model ?? this.model ?? "unknown",
        ...(result.costUsd !== null ? { costUsd: result.costUsd } : {}),
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        ...(result.usage ? { usage: result.usage } : {}),
      });
      return;
    }

    this.emit({
      type: "error",
      kind: eventErrorKind(result.errorKind),
      message: result.text,
    });
  }

  private emit(event: AgentEvent): void {
    this.options.emit(event);
  }

  private handleSystem(message: Extract<SDKMessage, { type: "system" }>): void {
    if (message.subtype !== "init") return;
    if (typeof message.session_id === "string" && message.session_id.length > 0) {
      this.session = message.session_id;
    }
    if (typeof message.model === "string" && message.model.length > 0) {
      this.model = message.model;
    }
  }

  private handleAssistant(message: SDKAssistantMessage): void {
    // A subagent's conversation is forwarded as messages with
    // `parent_tool_use_id` set (text/thinking only when forwardSubagentText is
    // on; tool calls always). Its text must never be mistaken for the answer,
    // so it only produces nested progress events.
    const parent = message.parent_tool_use_id ?? null;

    for (const block of blocksOf(message)) {
      if (block.type === "tool_use" && typeof block.id === "string") {
        const name =
          typeof block.name === "string" && block.name.length > 0 ? block.name : "tool";

        if (parent !== null) {
          if (!this.startedSubagentTools.has(block.id)) {
            this.startedSubagentTools.add(block.id);
            this.emit({
              type: "subagent_action",
              parentId: parent,
              id: block.id,
              name,
              input: block.input ?? {},
            });
          }
        } else if (!this.startedTools.has(block.id)) {
          this.startedTools.add(block.id);
          this.emit({ type: "tool_start", id: block.id, name, input: block.input ?? {} });
        }

        // The Agent tool call itself opens a subagent lane; every child event
        // carries this id as its parent.
        if (isAgentTool(name) && !this.startedAgents.has(block.id)) {
          this.startedAgents.add(block.id);
          const hints = agentHints(block.input);
          this.emit({
            type: "subagent_start",
            id: block.id,
            agent: hints.agent,
            description: hints.description,
          });
        }
        continue;
      }

      // Anything else from a subagent (text, thinking) is dropped: the Slack
      // answer stream is the main conversation only.
      if (parent !== null) continue;

      if (block.type === "text" && !this.options.textDeltas) {
        if (typeof block.text === "string" && block.text.length > 0) {
          this.emit({ type: "text_delta", text: block.text });
        }
        continue;
      }

      if (block.type === "thinking") {
        // The complete block carries the readable (summarized) thinking text,
        // when the account/CLI exposes it. A bare "thinking" may already have
        // been emitted from the stream event; the activity tracker coalesces
        // consecutive thinking steps instead of adding a second line.
        const summary = typeof block.thinking === "string" ? block.thinking.trim() : "";
        this.emit(summary.length > 0 ? { type: "thinking", summary } : { type: "thinking" });
        continue;
      }
    }
  }

  private handleUser(message: SDKUserMessage): void {
    const parent = message.parent_tool_use_id ?? null;

    for (const block of blocksOf(message)) {
      if (block.type !== "tool_result") continue;
      if (typeof block.tool_use_id !== "string") continue;

      const ok = block.is_error !== true;

      if (parent !== null) {
        this.emit({
          type: "subagent_action_end",
          parentId: parent,
          id: block.tool_use_id,
          ok,
        });
      } else {
        this.emit({ type: "tool_end", id: block.tool_use_id, ok });
      }

      // The Agent call's own result ends the subagent lane (this covers both a
      // top-level Agent call and a nested one).
      if (this.startedAgents.has(block.tool_use_id)) {
        this.emit({ type: "subagent_end", parentId: block.tool_use_id, ok });
      }
    }
  }

  private handleStreamEvent(message: SDKPartialAssistantMessage): void {
    if (message.parent_tool_use_id) return;

    const event = message.event;

    if (event.type === "message_start") {
      // Block indices restart with every API message (and every tool round).
      this.startedThinkingBlocks.clear();
      // Tokens per second is measured per API call, between first and last
      // content delta (tps.ts).
      this.tps.callStart();
      return;
    }

    if (event.type === "content_block_start") {
      const block = event.content_block;
      if (block.type === "thinking" && !this.startedThinkingBlocks.has(event.index)) {
        this.startedThinkingBlocks.add(event.index);
        this.emit({ type: "thinking" });
      }
      return;
    }

    if (event.type === "content_block_delta") {
      // Thinking and tool-input deltas are generation time too, so the window
      // is advanced before anything is filtered out.
      this.tps.delta();

      if (!this.options.textDeltas) return;
      const delta = event.delta;
      if (delta.type === "text_delta" && delta.text.length > 0) {
        this.emit({ type: "text_delta", text: delta.text });
      }
      return;
    }

    if (event.type === "message_delta") {
      // The final message_delta carries the call's cumulative output tokens.
      const output = event.usage?.output_tokens;
      this.finishCall(typeof output === "number" ? output : null);
      return;
    }

    if (event.type === "message_stop") {
      // The call usually closed on message_delta already; this covers a stream
      // that ended without one, and is ignored when nothing is open.
      this.finishCall(null);
    }
  }

  /** Close the current API call and report its generation window, if usable. */
  private finishCall(outputTokens: number | null): void {
    const call = this.tps.callEnd(outputTokens);
    if (call === null) return;
    this.emit({
      type: "api_call",
      outputTokens: call.outputTokens,
      generationMs: call.generationMs,
    });
  }
}
function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

/**
 * Token usage from one result message. Pure, and exported so the field mapping
 * is tested against a fixture result (test/adapter.test.ts).
 *
 * `modelUsage` is the SDK's accounting field (sdk.d.ts:6694: "MAIN AGENT LOOP
 * ONLY ... prefer modelUsage for token/cost accounting"): it covers subagents,
 * sidechains and internal calls, so the run totals are the sum over its models.
 * The top-level `usage` is only used when no per-model entry is present.
 * Nothing here is invented: a missing number stays null or zero.
 */
export function usageFromResult(message: SDKResultMessage): AgentUsageReport | null {
  const models: AgentModelUsage[] = Object.entries(message.modelUsage ?? {})
    .map(([model, entry]) => ({
      model,
      inputTokens: count(entry.inputTokens),
      outputTokens: count(entry.outputTokens),
      cacheReadTokens: count(entry.cacheReadInputTokens),
      cacheWriteTokens: count(entry.cacheCreationInputTokens),
      costUsd:
        typeof entry.costUSD === "number" && Number.isFinite(entry.costUSD)
          ? entry.costUSD
          : null,
    }))
    .filter(
      (entry) =>
        entry.inputTokens + entry.outputTokens + entry.cacheReadTokens > 0,
    )
    .sort((a, b) => b.outputTokens - a.outputTokens || b.inputTokens - a.inputTokens);

  const totals =
    models.length > 0
      ? {
          inputTokens: models.reduce((total, model) => total + model.inputTokens, 0),
          outputTokens: models.reduce((total, model) => total + model.outputTokens, 0),
          cacheReadTokens: models.reduce((total, model) => total + model.cacheReadTokens, 0),
          cacheWriteTokens: models.reduce((total, model) => total + model.cacheWriteTokens, 0),
        }
      : {
          inputTokens: count(message.usage?.input_tokens),
          outputTokens: count(message.usage?.output_tokens),
          cacheReadTokens: count(message.usage?.cache_read_input_tokens),
          cacheWriteTokens: count(message.usage?.cache_creation_input_tokens),
        };

  return {
    ...totals,
    costUsd:
      typeof message.total_cost_usd === "number" &&
      Number.isFinite(message.total_cost_usd)
        ? message.total_cost_usd
        : null,
    turns: typeof message.num_turns === "number" ? count(message.num_turns) : null,
    apiDurationMs:
      typeof message.duration_api_ms === "number" && message.duration_api_ms >= 0
        ? message.duration_api_ms
        : null,
    models,
  };
}

