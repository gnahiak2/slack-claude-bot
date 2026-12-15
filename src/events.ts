/**
 * Provider-neutral agent events.
 *
 * The Slack side of the bot renders *only* these events. Nothing in the Slack
 * layer imports an Agent SDK message type, so the model backend can be swapped
 * (for example when Mastra becomes the base framework and the Claude Agent SDK
 * is just one of several providers) without touching the rendering code.
 *
 * An adapter (see adapters/agentSdk.ts) is the only place that knows how a
 * particular provider reports thinking, tool calls, text, usage and completion.
 */

import type { AgentErrorKind } from "./errors.js";

/**
 * Error buckets the Slack UI understands. `AgentErrorKind` is the classifier's
 * vocabulary; `aborted` and `unknown` only exist at the event boundary.
 */
export type AgentEventErrorKind = AgentErrorKind | "aborted" | "unknown";

/** Token usage of one model within a run. */
export interface AgentModelUsage {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Cost attributed to this model, when the provider reports one. */
  costUsd: number | null;
}

/**
 * What a run cost, in the provider's own numbers. Every field is a plain number
 * or null: no SDK type crosses this boundary.
 */
export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Estimated cost of the whole run in USD, when the provider reports one. */
  costUsd: number | null;
  /** Model round-trips in the run. */
  turns: number | null;
  /** API time reported by the provider, in ms (includes queueing). */
  apiDurationMs: number | null;
  /** Generation time covered by `timedOutputTokens`, in ms. */
  generationMs: number | null;
  /** Output tokens produced during `generationMs`. */
  timedOutputTokens: number | null;
  /** Per-model totals, when the provider reports them (subagents included). */
  models: AgentModelUsage[];
}

/**
 * What a provider's result message can report on its own: the token and timing
 * totals, before any stream-derived generation window is applied (the adapter
 * measures that, see tps.ts).
 */
export type AgentUsageReport = Omit<AgentUsage, "generationMs" | "timedOutputTokens">;

export type AgentEvent =
  | { type: "thinking"; summary?: string }
  | { type: "tool_start"; id: string; name: string; input: unknown }
  | { type: "tool_end"; id: string; ok: boolean }
  | { type: "text_delta"; text: string }
  /**
   * A subagent started. `id` is the Agent tool call that spawned it, which is
   * also the `parentId` of every event the subagent produces.
   */
  | { type: "subagent_start"; id: string; agent: string; description: string }
  /** A tool call made inside a subagent (`parentId` = its Agent tool call). */
  | { type: "subagent_action"; parentId: string; id: string; name: string; input: unknown }
  | { type: "subagent_action_end"; parentId: string; id: string; ok: boolean }
  /** The subagent finished (`parentId` = its Agent tool call). */
  | { type: "subagent_end"; parentId: string; ok: boolean }
  /**
   * One streamed API call finished, with the generation window it was measured
   * over. Feeds the live tokens-per-second counter; the run totals arrive with
   * `done`.
   */
  | { type: "api_call"; outputTokens: number; generationMs: number }
  | {
      type: "done";
      text: string;
      model: string;
      costUsd?: number;
      sessionId?: string;
      usage?: AgentUsage;
    }
  | { type: "error"; kind: AgentEventErrorKind; message: string };

/** Narrowing helper used by the activity tracker. */
export function isTerminalEvent(event: AgentEvent): boolean {
  return event.type === "done" || event.type === "error";
}

/** Map a classifier result onto the event vocabulary. */
export function eventErrorKind(kind: AgentErrorKind): AgentEventErrorKind {
  return kind === "none" ? "unknown" : kind;
}
