/**
 * Provider-neutral agent events.
 *
 * The Slack side of the bot renders *only* these events. Nothing in the Slack
 * layer imports an Agent SDK message type, so the model backend can be swapped
 * (for example when Mastra becomes the base framework and the Claude Agent SDK
 * is just one of several providers) without touching the rendering code.
 *
 * An adapter (see adapters/agentSdk.ts) is the only place that knows how a
 * particular provider reports thinking, tool calls, text and completion.
 */

import type { AgentErrorKind } from "./errors.js";

/**
 * Error buckets the Slack UI understands. `AgentErrorKind` is the classifier's
 * vocabulary; `aborted` and `unknown` only exist at the event boundary.
 */
export type AgentEventErrorKind = AgentErrorKind | "aborted" | "unknown";

export type AgentEvent =
  | { type: "thinking"; summary?: string }
  | { type: "tool_start"; id: string; name: string; input: unknown }
  | { type: "tool_end"; id: string; ok: boolean }
  | { type: "text_delta"; text: string }
  | {
      type: "done";
      text: string;
      model: string;
      costUsd?: number;
      sessionId?: string;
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
