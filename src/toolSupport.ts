/** Shared result helpers for the in-process Slack tools. */

import { redact } from "./redact.js";
import { missingScopeMessage } from "./slackErrors.js";
import { MAX_TOOL_CHARS, truncateText } from "./slackText.js";

export interface SlackToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  /** The SDK's CallToolResult carries arbitrary extra keys; keep it assignable. */
  [key: string]: unknown;
}

export function textResult(text: string): SlackToolResult {
  return { content: [{ type: "text", text: truncateText(text, MAX_TOOL_CHARS) }] };
}

export function jsonResult(value: unknown): SlackToolResult {
  return textResult(JSON.stringify(value, null, 2));
}

export function errorResult(reason: string): SlackToolResult {
  return { content: [{ type: "text", text: reason }], isError: true };
}

/** A short, redacted, URL-free error line. Never a stack trace. */
export function toolErrorText(error: unknown): string {
  // A missing scope is an operator problem, not a request problem: say exactly
  // that the Slack app has to be reinstalled instead of echoing an API code.
  const scope = missingScopeMessage(error);
  if (scope !== null) return scope;

  const raw = error instanceof Error ? error.message : String(error);
  const clean = raw.replace(/https?:\/\/\S+/g, "[url]").replace(/\s+/g, " ").trim();
  return truncateText(redact(clean), 300) || "That failed.";
}

export function clamp(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}
