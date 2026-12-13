/**
 * Streaming helpers: accumulate text deltas safely and split what is shown into
 * Slack-sized messages without breaking code fences.
 */

import { SLACK_SAFE_LIMIT, splitForSlack } from "./slackFormat.js";
import { redact } from "./redact.js";

/**
 * While a run is live, the last few characters are held back before display.
 * A credential or token that is split across two deltas is then usually
 * complete inside the held-back text and is redacted before it is ever shown.
 * The full redacted text is rendered at the end.
 */
export const STREAM_HOLDBACK = 32;

/** Raw answer accumulator; redaction happens on read. */
export class AnswerBuffer {
  private raw = "";

  push(text: string): void {
    this.raw += text;
  }

  get length(): number {
    return this.raw.length;
  }

  get text(): string {
    return this.raw;
  }

  /** Redacted text for the live view, minus the safety holdback. */
  partial(): string {
    return holdbackText(redact(this.raw));
  }

  /** Redacted full text for the final render. */
  final(): string {
    return redact(this.raw);
  }
}

/** Drop the last `holdback` characters (but never more than the text length). */
export function holdbackText(text: string, holdback: number = STREAM_HOLDBACK): string {
  if (holdback <= 0) return text;
  if (text.length <= holdback) return "";
  return text.slice(0, text.length - holdback);
}

/**
 * The part of `next` that is new relative to `previous`, or null when `next`
 * does not extend `previous` (redaction can rewrite earlier characters when a
 * secret completes). A null answer means the caller must re-render, not append.
 */
export function appendedSince(previous: string, next: string): string | null {
  if (!next.startsWith(previous)) return null;
  return next.slice(previous.length);
}

/**
 * Split the cumulative answer into Slack messages. `splitForSlack` closes and
 * reopens fenced code blocks at chunk boundaries, so a fence that crosses the
 * limit is still valid in both messages.
 */
export function planStreamChunks(
  text: string,
  limit: number = SLACK_SAFE_LIMIT,
): string[] {
  return splitForSlack(text, limit);
}
