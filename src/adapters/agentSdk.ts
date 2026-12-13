/**
 * Claude Agent SDK -> provider-neutral events.
 *
 * This is the only module that imports Agent SDK message types. Everything
 * downstream (activity tracker, live renderer, Slack) consumes AgentEvent.
 *
 * Relevant SDK typings (sdk.d.ts, 0.3.346):
 *
 *   2077  Options.includePartialMessages   -> SDKPartialAssistantMessage
 *   4145  SDKAssistantMessage { type: "assistant", message: BetaMessage, parent_tool_use_id }
 *   6477  SDKPartialAssistantMessage { type: "stream_event", event: BetaRawMessageStreamEvent }
 *   7458  SDKUserMessage      { type: "user", message: MessageParam }  // tool_result blocks
 *
 * Streaming shapes (Anthropic Messages API, beta):
 *
 *   content_block_start  { content_block: { type: "text" | "thinking" | "tool_use", ... } }
 *   content_block_delta  { delta: { type: "text_delta", text } | { type: "thinking_delta", thinking } }
 *   content_block_stop   { index }
 *
 * Tool input and thinking summaries are taken from the *complete* assistant
 * message, which follows the deltas: the complete block has the full JSON input
 * and the full (possibly summarized) thinking text, while a streamed block may
 * still be partial.
 */

import type {
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

import type { AgentErrorKind } from "../errors.js";
import { type AgentEvent, eventErrorKind } from "../events.js";

export interface AgentSdkAdapterOptions {
  /** Emit text from stream_event deltas instead of complete assistant blocks. */
  textDeltas: boolean;
  /** Model requested for this run, used when the SDK never reports one. */
  fallbackModel: string | null;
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

function blocksOf(message: { message?: unknown }): ContentBlockLike[] {
  const content = (message.message as MessageLike | undefined)?.content;
  if (!Array.isArray(content)) return [];
  return content as ContentBlockLike[];
}

export class AgentSdkEventAdapter {
  private readonly startedTools = new Set<string>();
  private readonly startedThinkingBlocks = new Set<number>();
  private session: string | null = null;
  private model: string | null;
  private terminal = false;

  constructor(private readonly options: AgentSdkAdapterOptions) {
    this.model = options.fallbackModel;
  }

  /** The session id seen in init/result messages (if any). */
  get sessionId(): string | null {
    return this.session;
  }

  /** The model the SDK actually used, when it reports one. */
  get effectiveModel(): string | null {
    return this.model;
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
    // Subagent traffic is ignored: the Slack view is one conversation, not a
    // nested transcript. (forwardSubagentText is off, so this only filters the
    // tool_use/tool_result blocks the SDK forwards by default.)
    if (message.parent_tool_use_id) return;

    for (const block of blocksOf(message)) {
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

      if (block.type === "tool_use" && typeof block.id === "string") {
        if (this.startedTools.has(block.id)) continue;
        this.startedTools.add(block.id);
        this.emit({
          type: "tool_start",
          id: block.id,
          name: typeof block.name === "string" && block.name.length > 0 ? block.name : "tool",
          input: block.input ?? {},
        });
      }
    }
  }

  private handleUser(message: SDKUserMessage): void {
    if (message.parent_tool_use_id) return;

    for (const block of blocksOf(message)) {
      if (block.type !== "tool_result") continue;
      if (typeof block.tool_use_id !== "string") continue;
      this.emit({
        type: "tool_end",
        id: block.tool_use_id,
        ok: block.is_error !== true,
      });
    }
  }

  private handleStreamEvent(message: SDKPartialAssistantMessage): void {
    if (message.parent_tool_use_id) return;

    const event = message.event;

    if (event.type === "message_start") {
      // Block indices restart with every API message (and every tool round).
      this.startedThinkingBlocks.clear();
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
      if (!this.options.textDeltas) return;
      const delta = event.delta;
      if (delta.type === "text_delta" && delta.text.length > 0) {
        this.emit({ type: "text_delta", text: delta.text });
      }
    }
  }
}
