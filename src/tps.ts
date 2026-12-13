/**
 * Tokens-per-second, measured over *generation* time.
 *
 * For every streamed API call the meter records the first content delta and the
 * last one, and divides that call's output tokens (the cumulative
 * `output_tokens` of its final `message_delta`) by that window. Calls shorter
 * than MIN_CALL_MS or without tokens are ignored, so a one-word answer does not
 * read as 900 tok/s. The run rate is the sum over every usable call, which is
 * what a user means by "how fast was this".
 *
 * Everything here is pure apart from the injected clock, so the rules are
 * unit-tested (test/tps.test.ts). The adapter feeds it from real stream events;
 * LiveRun feeds it from the adapter's `api_call` events and from streamed text
 * for the live estimate (the live number is an estimate until real usage lands,
 * and is deliberately never labelled as one in Slack).
 */

import type { AgentUsage, AgentUsageReport } from "./events.js";

/** A call must stream for at least this long to count towards the rate. */
export const MIN_CALL_MS = 1000;
/** The live estimate needs at least this much streamed time to mean anything. */
export const MIN_ESTIMATE_MS = 500;
/** Roughly one token per four characters of streamed answer text. */
export const CHARS_PER_TOKEN = 4;

/** One measured window: tokens produced and the milliseconds they took. */
export interface TpsSummary {
  outputTokens: number;
  generationMs: number;
}

/**
 * Accumulates generation windows. Feed it `callStart` at `message_start`,
 * `delta` at every `content_block_delta` and `callEnd` at `message_delta`.
 */
export class TpsMeter {
  private open = false;
  private firstDeltaAt: number | null = null;
  private lastDeltaAt: number | null = null;

  private tokens = 0;
  private generationMs = 0;
  private lastCall: TpsSummary | null = null;

  /** Streamed answer characters of the call still in flight (live estimate). */
  private estimateChars = 0;
  private estimateStartAt: number | null = null;

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** A new API message started. */
  callStart(at: number = this.now()): void {
    this.open = true;
    this.firstDeltaAt = null;
    this.lastDeltaAt = null;
    // The estimate belongs to one call: a new call starts from zero.
    this.estimateChars = 0;
    this.estimateStartAt = null;
  }

  /** A content delta arrived (text, thinking or tool input: all generation). */
  delta(at: number = this.now()): void {
    // Deltas without a `message_start` cannot be timed; ignore them.
    if (!this.open) return;
    if (this.firstDeltaAt === null) this.firstDeltaAt = at;
    this.lastDeltaAt = at;
  }

  /**
   * The call finished. `outputTokens` is its cumulative token count from the
   * final `message_delta`, or null when the stream carried no usage.
   *
   * Returns the measured window when it counts towards the rate.
   */
  callEnd(outputTokens: number | null, at: number = this.now()): TpsSummary | null {
    const wasOpen = this.open;
    const first = this.firstDeltaAt;
    const last = this.lastDeltaAt;

    this.open = false;
    this.firstDeltaAt = null;
    this.lastDeltaAt = null;
    this.estimateChars = 0;
    this.estimateStartAt = null;

    if (!wasOpen || first === null || last === null) return null;
    if (outputTokens === null || outputTokens <= 0) return null;

    const generationMs = Math.max(0, last - first);
    if (generationMs < MIN_CALL_MS) return null;

    return this.addCall(outputTokens, generationMs);
  }

  /**
   * Record a window measured elsewhere (LiveRun receives one `api_call` event
   * per completed call). Returns the window when it counts, null otherwise.
   */
  addCall(outputTokens: number, generationMs: number): TpsSummary | null {
    if (!(outputTokens > 0) || !(generationMs >= MIN_CALL_MS)) return null;

    const call: TpsSummary = { outputTokens, generationMs };
    this.tokens += outputTokens;
    this.generationMs += generationMs;
    this.lastCall = call;

    // A completed call replaces its own estimate.
    this.estimateChars = 0;
    this.estimateStartAt = null;
    return call;
  }

  /** Note streamed answer text for the live estimate (~one token per 4 chars). */
  noteText(chars: number, at: number = this.now()): void {
    if (!(chars > 0)) return;
    if (this.estimateStartAt === null) this.estimateStartAt = at;
    this.estimateChars += chars;
  }

  /** Measured windows only: the rate over every usable call, or null. */
  get tps(): number | null {
    if (this.generationMs <= 0 || this.tokens <= 0) return null;
    return (this.tokens * 1000) / this.generationMs;
  }

  /** Sum of the measured windows, or null when nothing was measurable. */
  get summary(): TpsSummary | null {
    if (this.generationMs <= 0 || this.tokens <= 0) return null;
    return { outputTokens: this.tokens, generationMs: this.generationMs };
  }

  /**
   * The rate to show while the run is streaming: the in-flight estimate while a
   * call is being written, otherwise the last measured call (then the run rate).
   */
  get liveTps(): number | null {
    const inFlight = this.estimateTps();
    if (inFlight !== null) return inFlight;
    return this.lastCallTps() ?? this.tps;
  }

  private estimateTps(): number | null {
    if (this.estimateChars <= 0 || this.estimateStartAt === null) return null;
    const elapsed = this.now() - this.estimateStartAt;
    if (elapsed < MIN_ESTIMATE_MS) return null;
    const tokens = this.estimateChars / CHARS_PER_TOKEN;
    if (tokens <= 0) return null;
    return (tokens * 1000) / elapsed;
  }

  private lastCallTps(): number | null {
    if (this.lastCall === null || this.lastCall.generationMs <= 0) return null;
    return (this.lastCall.outputTokens * 1000) / this.lastCall.generationMs;
  }
}

/**
 * Attach the generation window to a provider's usage report.
 *
 * Measured stream windows win. Without them the provider's API time is the only
 * timing we have; it includes queueing, so the rate it yields reads a little
 * low. Documented fallback, never invented numbers.
 */
export function applyGeneration(
  report: AgentUsageReport,
  summary: TpsSummary | null,
): AgentUsage {
  const measured = summary ?? apiTimeSummary(report);
  return {
    ...report,
    generationMs: measured === null ? null : measured.generationMs,
    timedOutputTokens: measured === null ? null : measured.outputTokens,
  };
}

function apiTimeSummary(report: AgentUsageReport): TpsSummary | null {
  const ms = report.apiDurationMs;
  if (ms === null || !(ms > 0)) return null;
  if (!(report.outputTokens > 0)) return null;
  return { outputTokens: report.outputTokens, generationMs: ms };
}

/** Output tokens per second of generation time, or null when unmeasured. */
export function averageTps(
  usage: Pick<AgentUsage, "generationMs" | "timedOutputTokens"> | null | undefined,
): number | null {
  if (!usage) return null;
  const ms = usage.generationMs;
  const tokens = usage.timedOutputTokens;
  if (ms === null || tokens === null) return null;
  if (!(ms > 0) || !(tokens > 0)) return null;
  return (tokens * 1000) / ms;
}
