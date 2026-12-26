/**
 * Live Slack rendering for one run: the activity plan, the assistant status,
 * streamed answer text, and run cancellation.
 *
 * This module consumes only AgentEvent (src/events.ts). It never imports an
 * Agent SDK type, so the model backend can change without touching Slack code.
 *
 * Rendering strategy, chosen after checking the Slack docs and SDK typings:
 *
 *  - The activity message is a Block Kit `plan` block, edited in place. It is not
 *    a stream, because Slack closes a stream after 10 minutes. If Slack rejects
 *    the block, the run falls back to a plain mrkdwn section. It is posted
 *    lazily, on the first real tool action: a pure chat answer gets no activity
 *    message at all, just the status line and the answer.
 *  - `assistant.threads.setStatus` is best effort. Slack documents it for
 *    assistant threads and returns `method_not_supported_for_channel_type` in
 *    other conversations; the first failure disables it process-wide.
 *  - Answer text streams through chat.startStream/appendStream/stopStream when
 *    Slack accepts it. `chat.startStream` only creates agent sessions for apps
 *    declared as agents, so a non-agent app may reject it; the first failure
 *    falls back to throttled chat.update. The final message is always rewritten
 *    with the exact non-streaming chunks (same mrkdwn, footer and redaction),
 *    so both paths end identical.
 */

import { randomUUID } from "node:crypto";

import type { WebClient } from "@slack/web-api";

import {
  ActivityTracker,
  type ActivityView,
  type PhaseAction,
  activityBlocks,
  activityFallbackText,
  truncate,
} from "./activity.js";
import { type AgentEvent } from "./events.js";
import { redact } from "./redact.js";
import { formatRate } from "./stats.js";
import { AnswerBuffer, appendedSince, planStreamChunks } from "./stream.js";
import { TpsMeter } from "./tps.js";
import {
  CoalescingThrottle,
  type Clock,
  systemClock,
} from "./throttle.js";

export const STOP_ACTION_ID = "claude_stop";
/** At most one plan edit every 2 seconds: a plan is not a stopwatch. */
export const ACTIVITY_MIN_INTERVAL_MS = 2000;
export const ANSWER_MIN_INTERVAL_MS = 1200;
export const STATUS_MIN_INTERVAL_MS = 2000;
/** `assistant.threads.setStatus` accepts at most 50 characters. */
export const STATUS_LIMIT = 50;
/** A live tokens-per-second rate is only shown this soon after streamed text. */
export const LIVE_RATE_WINDOW_MS = 5000;

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** `ACTIVITY_STEPS`: action lines per phase, 1..20, default 8. */
export function parseActivitySteps(raw: string | undefined, fallback = 8): number {
  const value = Number.parseInt((raw ?? "").trim(), 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(20, Math.max(1, value));
}

/** Accept the usual true/false spellings; anything else keeps the default. */
export function parseBooleanFlag(raw: string | undefined, fallback: boolean): boolean {
  const value = (raw ?? "").trim().toLowerCase();
  if (["0", "false", "no", "off", "disabled"].includes(value)) return false;
  if (["1", "true", "yes", "on", "enabled"].includes(value)) return true;
  return fallback;
}

/**
 * Short `assistant.threads.setStatus` text for the current action (≤50 chars).
 * It reads as the end of "Claude …": "is thinking…", "is running `npm test`…".
 *
 * While answer text is streaming, a tokens-per-second rate replaces the action:
 * "is writing… 84 tok/s". The rate itself is whatever the caller measured; this
 * function never invents one.
 */
export function statusText(
  action: PhaseAction | undefined,
  tokensPerSecond: number | null = null,
): string {
  const rate = formatRate(tokensPerSecond);
  if (rate !== null) return truncate(`is writing… ${rate}`, STATUS_LIMIT);

  if (!action) return "is thinking…";
  const plain = action.label.replace(/`/g, "");
  if (plain.length === 0) return "is thinking…";
  const lower = plain.charAt(0).toLowerCase() + plain.slice(1);
  return truncate(`is ${lower}…`, STATUS_LIMIT);
}

// ---------------------------------------------------------------------------
// Run registry and stop authorization
// ---------------------------------------------------------------------------

export interface ActiveRun {
  id: string;
  userId: string;
  channel: string;
  threadTs: string;
  controller: AbortController;
  stopped: boolean;
  onStop?: () => void;
}

export type StopOutcome =
  | "stopped"
  | "already-stopped"
  | "not-running"
  | "not-owner";

/**
 * The currently active run per thread. Only the user who started a run may stop
 * it: this is the whole authorization rule for both the Stop button and !stop.
 */
export class RunRegistry {
  private readonly byId = new Map<string, ActiveRun>();
  private readonly idByThread = new Map<string, string>();

  create(args: {
    userId: string;
    channel: string;
    threadTs: string;
  }): ActiveRun {
    const run: ActiveRun = {
      id: randomUUID(),
      userId: args.userId,
      channel: args.channel,
      threadTs: args.threadTs,
      controller: new AbortController(),
      stopped: false,
    };

    const key = threadKey(args.channel, args.threadTs);
    const previousId = this.idByThread.get(key);
    if (previousId) this.byId.delete(previousId);

    this.byId.set(run.id, run);
    this.idByThread.set(key, run.id);
    return run;
  }

  getByThread(channel: string, threadTs: string): ActiveRun | undefined {
    const id = this.idByThread.get(threadKey(channel, threadTs));
    return id ? this.byId.get(id) : undefined;
  }

  /** Stop by button value (run id). */
  stopById(runId: string, userId: string): StopOutcome {
    const run = this.byId.get(runId);
    if (!run) return "not-running";
    return this.requestStop(run, userId);
  }

  /** Stop by `!stop` in the thread. */
  stopByThread(channel: string, threadTs: string, userId: string): StopOutcome {
    const run = this.getByThread(channel, threadTs);
    if (!run) return "not-running";
    return this.requestStop(run, userId);
  }

  /** Stop every running job owned by `userId` (used by /claude-logout). */
  stopAllForUser(userId: string): number {
    let stopped = 0;
    for (const run of [...this.byId.values()]) {
      if (run.userId !== userId) continue;
      if (this.forceStop(run)) stopped += 1;
    }
    return stopped;
  }

  /** Stop every running job (used on shutdown). */
  stopAll(): number {
    let stopped = 0;
    for (const run of [...this.byId.values()]) {
      if (this.forceStop(run)) stopped += 1;
    }
    return stopped;
  }

  private forceStop(run: ActiveRun): boolean {
    if (run.stopped) {
      run.controller.abort();
      return false;
    }
    run.stopped = true;
    run.onStop?.();
    run.controller.abort();
    return true;
  }

  remove(run: ActiveRun): void {
    this.byId.delete(run.id);
    const key = threadKey(run.channel, run.threadTs);
    if (this.idByThread.get(key) === run.id) this.idByThread.delete(key);
  }

  get size(): number {
    return this.byId.size;
  }

  private requestStop(run: ActiveRun, userId: string): StopOutcome {
    if (run.userId !== userId) return "not-owner";
    if (run.stopped) return "already-stopped";
    run.stopped = true;
    run.onStop?.();
    run.controller.abort();
    return "stopped";
  }
}

function threadKey(channel: string, threadTs: string): string {
  return `${channel}:${threadTs}`;
}

// ---------------------------------------------------------------------------
// Assistant status (best effort)
// ---------------------------------------------------------------------------

interface StatusState {
  lastAt: number;
  lastText: string;
}

/**
 * Wraps `assistant.threads.setStatus`. The method is documented for AI
 * assistant threads; in a normal DM/thread Slack may reject it with
 * `method_not_supported_for_channel_type` or `missing_scope`. That is expected,
 * so it is logged once and the method is never called again for that
 * conversation kind. The answer and plan are the always-available fallback.
 */
export class StatusSetter {
  private readonly clock: Clock;
  /** Missing scope / auth failures disable the method for every conversation. */
  private disabledAll = false;
  /** Conversation kinds that rejected it (C/G/D). */
  private readonly unsupported = new Set<string>();
  private readonly states = new Map<string, StatusState>();
  private chain: Promise<void> = Promise.resolve();

  constructor(
    private readonly client: WebClient,
    private readonly log: (message: string) => void,
    clock: Clock = systemClock,
  ) {
    this.clock = clock;
  }

  get supported(): boolean {
    return !this.disabledAll;
  }

  async set(
    channel: string,
    threadTs: string,
    status: string,
    force = false,
  ): Promise<void> {
    if (this.disabledFor(channel)) return;
    const text = truncate(status, STATUS_LIMIT);
    if (text.length === 0) return;

    const key = threadKey(channel, threadTs);
    const now = this.clock.now();
    const state = this.states.get(key);
    if (!force && state) {
      if (text === state.lastText) return;
      if (now - state.lastAt < STATUS_MIN_INTERVAL_MS) return;
    }

    this.chain = this.chain.then(async () => {
      if (this.disabledFor(channel)) return;
      try {
        await this.client.assistant.threads.setStatus({
          channel_id: channel,
          thread_ts: threadTs,
          status: text,
          loading_messages: ["Thinking…", text],
        });
        this.states.set(key, { lastAt: this.clock.now(), lastText: text });
      } catch (error) {
        this.disableFor(error, channel);
      }
    });

    await this.chain;
  }

  /** Clear the status (empty `status`, per the compatibility bridge). */
  async clear(channel: string, threadTs: string): Promise<void> {
    if (this.disabledFor(channel)) return;
    const key = threadKey(channel, threadTs);
    this.chain = this.chain.then(async () => {
      if (this.disabledFor(channel)) return;
      try {
        await this.client.assistant.threads.setStatus({
          channel_id: channel,
          thread_ts: threadTs,
          status: "",
        });
        this.states.delete(key);
      } catch (error) {
        this.disableFor(error, channel);
      }
    });
    await this.chain;
  }

  private disabledFor(channel: string): boolean {
    return this.disabledAll || this.unsupported.has(channelKind(channel));
  }

  private disableFor(error: unknown, channel: string): void {
    const code =
      (error as { data?: { error?: unknown } } | null)?.data?.error;
    const reason = typeof code === "string" ? code : "";
    if (/missing_scope|not_allowed_token_type|invalid_auth|account_inactive/.test(reason)) {
      this.disabledAll = true;
    } else {
      this.unsupported.add(channelKind(channel));
    }
    this.log(
      `assistant status unavailable for ${channelKind(channel)} conversations, using the answer and plan only: ${shortError(error)}`,
    );
  }
}

function channelKind(channel: string): string {
  return channel.charAt(0) || "?";
}

// ---------------------------------------------------------------------------
// Live run
// ---------------------------------------------------------------------------

export interface LiveRunDeps {
  client: WebClient;
  channel: string;
  threadTs: string;
  userId: string;
  teamId: string;
  isDm: boolean;
  model: string;
  workspaceDir: string;
  activitySteps: number;
  streamResponses: boolean;
  nativeStreaming: boolean;
  registry: RunRegistry;
  status: StatusSetter;
  log: (message: string) => void;
  /**
   * A registry entry created before this LiveRun existed (so a run that is
   * still preparing can be stopped). When absent, the constructor registers.
   */
  preparedRun?: ActiveRun;
}

export interface LiveRunFinish {
  state: "ok" | "failed" | "stopped";
  /** Exact chunks to show as the answer (streaming and non-streaming agree). */
  chunks: string[];
  /** Model that actually ran, for the collapsed plan header. */
  model?: string;
  /**
   * Text to append when closing a native stream (the footer), so the streamed
   * message is complete even if the final chat.update is rejected.
   */
  tail?: string;
}

export class LiveRun {
  readonly controller: AbortController;
  private readonly run: ActiveRun;
  private readonly tracker: ActivityTracker;
  private readonly tps = new TpsMeter();
  private readonly startedAt = Date.now();
  private readonly answer = new AnswerBuffer();
  private readonly activityThrottle: CoalescingThrottle;
  private readonly answerThrottle: CoalescingThrottle;

  private activityTs: string | null = null;
  /** Serialized last render, so an identical edit is never sent. */
  private lastActivityRender = "";
  /** Becomes `text` for the rest of the run once Slack rejects a plan block. */
  private activityLayout: "plan" | "text" = "plan";
  private lastTextAt = 0;
  private finished = false;
  private stopRequested = false;

  private nativeActive = false;
  private nativeDisabled = false;
  private nativeTs: string | null = null;
  private nativeShown = "";
  /** ts of a legacy update-backed final message. */
  private answerTs: string | null = null;

  private updateTs: string[] = [];
  private updateStarted = false;

  constructor(private readonly deps: LiveRunDeps) {
    this.run =
      deps.preparedRun ??
      deps.registry.create({
        userId: deps.userId,
        channel: deps.channel,
        threadTs: deps.threadTs,
      });
    this.controller = this.run.controller;
    this.run.onStop = () => {
      this.stopRequested = true;
      this.activityThrottle.schedule();
      void deps.status.set(deps.channel, deps.threadTs, "is stopping…", true);
    };

    this.tracker = new ActivityTracker({
      workspaceDir: deps.workspaceDir,
      maxActions: deps.activitySteps,
    });

    this.activityThrottle = new CoalescingThrottle(() => this.renderActivity(), {
      minIntervalMs: ACTIVITY_MIN_INTERVAL_MS,
      onError: (error) => deps.log(`activity update failed: ${shortError(error)}`),
    });
    this.answerThrottle = new CoalescingThrottle(() => this.renderAnswerProgress(), {
      minIntervalMs: ANSWER_MIN_INTERVAL_MS,
      onError: (error) => deps.log(`answer update failed: ${shortError(error)}`),
    });
  }

  get runId(): string {
    return this.run.id;
  }

  /** Milliseconds since this run started (used for the answer's footer). */
  get elapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  /** True when the user pressed Stop or typed `!stop` for this run. */
  get stoppedByUser(): boolean {
    return this.stopRequested;
  }

  /** The raw answer text received so far (for a stopped run's partial reply). */
  get answerText(): string {
    return this.answer.text;
  }

  /** Slack ts values of the final answer messages posted in this thread. */
  get answerMessageTs(): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    for (const ts of this.updateTs) {
      if (ts && !seen.has(ts)) {
        seen.add(ts);
        result.push(ts);
      }
    }
    if (this.nativeTs && !seen.has(this.nativeTs)) result.push(this.nativeTs);
    if (this.answerTs && !seen.has(this.answerTs)) result.push(this.answerTs);
    return result;
  }

  /**
   * Apply the initial status. The plan message is deliberately not posted
   * here: a run that only chats should leave no activity behind.
   */
  async start(): Promise<void> {
    await this.deps.status.set(this.deps.channel, this.deps.threadTs, "is thinking…", true);
  }

  /** Feed one neutral event. Never throws (Slack failures are logged). */
  onEvent(event: AgentEvent): void {
    if (this.finished) return;

    const changed = this.tracker.apply(event);

    if (event.type === "text_delta") {
      this.lastTextAt = Date.now();
      // The live rate is an estimate from streamed text until the call's real
      // usage arrives (tps.ts); it is never labelled as one in Slack.
      this.tps.noteText(event.text.length);
      this.answer.push(event.text);
      this.scheduleAnswer();
    }

    if (event.type === "api_call") {
      // A real measured window replaces the estimate for the call it closed.
      this.tps.addCall(event.outputTokens, event.generationMs);
      void this.pushStatus();
    }

    // Before the first real tool call there is nothing to show, so nothing is
    // scheduled (and no message exists yet).
    if (changed) this.activityThrottle.schedule();
  }

  /**
   * The current tokens-per-second rate, or null when no answer text is
   * streaming right now (no rate while a tool runs, or after a pause).
   */
  private liveRate(): number | null {
    if (this.finished) return null;
    if (this.tracker.running) return null;
    if (Date.now() - this.lastTextAt > LIVE_RATE_WINDOW_MS) return null;
    return this.tps.liveTps;
  }

  /**
   * Re-apply the status line with the current rate. StatusSetter dedupes and
   * throttles internally (one update per 2s), so this rides along with edits
   * that happen anyway instead of adding its own cadence.
   */
  private pushStatus(): Promise<void> {
    return this.deps.status
      .set(
        this.deps.channel,
        this.deps.threadTs,
        statusText(this.tracker.currentAction, this.liveRate()),
      )
      .catch(() => undefined);
  }

  /** Finalize the answer, settle the plan, clear the status. */
  async finish(outcome: LiveRunFinish): Promise<void> {
    if (this.finished) return;
    this.finished = true;

    // In-flight throttled edits are cancelled by `finished`; their tasks return
    // immediately, so they cannot overwrite the final state.
    await this.answerThrottle.flush();
    await this.activityThrottle.flush();
    this.answerThrottle.dispose();
    this.activityThrottle.dispose();

    this.tracker.finishAll(outcome.state);

    try {
      await this.applyFinalAnswer(outcome.chunks, outcome.tail ?? "");
    } catch (error) {
      this.deps.log(`could not finalize the answer: ${shortError(error)}`);
    }

    await this.settleActivity(outcome.state);

    this.deps.registry.remove(this.run);
    await this.deps.status.clear(this.deps.channel, this.deps.threadTs);
  }

  // -- activity -------------------------------------------------------------

  /** Post the final plan, update it, or remove it when nothing ever ran. */
  private async settleActivity(state: "ok" | "failed" | "stopped"): Promise<void> {
    const outcome = state;

    if (!this.tracker.hasActions) {
      // Pure chat answer: no plan was ever posted. If one exists anyway (e.g. a
      // provider emitted and then retracted all actions), remove it.
      if (this.activityTs) {
        const ts = this.activityTs;
        this.activityTs = null;
        try {
          await this.deps.client.chat.delete({ channel: this.deps.channel, ts });
        } catch (error) {
          this.deps.log(`could not remove the empty activity message: ${shortError(error)}`);
        }
      }
      return;
    }

    await this.writeActivity({
      tracker: this.tracker,
      outcome,
      elapsedMs: this.elapsedMs,
    });
  }

  private async renderActivity(): Promise<void> {
    if (this.finished) return;
    if (!this.tracker.hasActions) return;

    await this.writeActivity({
      tracker: this.tracker,
      outcome: "running",
      // While stopping, drop the button but keep the plan visible.
      ...(this.stopRequested ? {} : { stopValue: this.run.id }),
    });

    // Keep the short status line on the current action. It dedupes and
    // throttles internally; Slack also clears it whenever we post, which
    // `updateBackend` re-applies.
    await this.deps.status.set(
      this.deps.channel,
      this.deps.threadTs,
      statusText(this.tracker.currentAction, this.liveRate()),
    );
  }

  /** Update the plan message, or post it the first time. True when posted. */
  private async writeActivity(view: ActivityView): Promise<boolean> {
    const blocks = activityBlocks({ ...view, layout: this.activityLayout });
    if (blocks.length === 0) return false;
    const text = activityFallbackText(view.tracker, view.outcome);
    const render = `${text}\u0000${JSON.stringify(blocks)}`;
    if (render === this.lastActivityRender) return false;
    this.lastActivityRender = render;

    if (this.activityTs) {
      try {
        await this.deps.client.chat.update({
          channel: this.deps.channel,
          ts: this.activityTs,
          text,
          blocks,
        });
      } catch (error) {
        // Let the next scheduled render try again.
        this.lastActivityRender = "";
        if (this.fallBackToText(error)) return this.writeActivity(view);
        this.deps.log(`could not update the activity message: ${shortError(error)}`);
      }
      return false;
    }

    try {
      const response = await this.deps.client.chat.postMessage({
        channel: this.deps.channel,
        thread_ts: this.deps.threadTs,
        text,
        blocks,
      });
      this.activityTs = response.ts ?? null;
      return this.activityTs !== null;
    } catch (error) {
      // A missing activity message must not take the run down: the answer can
      // still be posted normally.
      this.lastActivityRender = "";
      if (this.fallBackToText(error)) return this.writeActivity(view);
      this.deps.log(`could not post the activity message: ${shortError(error)}`);
      return false;
    }
  }

  /** Switch to the text layout when Slack rejected the plan block itself. */
  private fallBackToText(error: unknown): boolean {
    if (this.activityLayout === "text") return false;
    const code = (error as { data?: { error?: unknown } } | null)?.data?.error;
    if (code !== "invalid_blocks" && code !== "invalid_blocks_format") return false;
    this.activityLayout = "text";
    this.deps.log(`plan block rejected, using text instead: ${shortError(error)}`);
    return true;
  }

  // -- answer ---------------------------------------------------------------

  private scheduleAnswer(): void {
    if (!this.deps.streamResponses) return;
    this.answerThrottle.schedule();
  }

  private async renderAnswerProgress(): Promise<void> {
    if (this.finished || !this.deps.streamResponses) return;
    const shown = this.answer.partial();
    if (shown.trim().length === 0) return;

    const chunks = planStreamChunks(shown);
    await this.applyChunks(chunks, shown);

    // The rate rides along with an answer edit: status updates are throttled to
    // one per 2 seconds, so this never adds its own edit cadence.
    void this.pushStatus();
  }

  private async applyFinalAnswer(chunks: string[], tail: string): Promise<void> {
    if (chunks.length === 0) return;

    if (this.nativeActive) {
      // A one-message answer can take the footer right now; a split answer's
      // streamed message is only its first chunk, so the footer belongs in the
      // final chat.update below.
      await this.stopNative(chunks.length === 1 ? tail : "");
      if (this.nativeTs) {
        this.updateTs[0] = this.nativeTs;
        this.updateStarted = true;
      }
    }

    await this.updateBackend(chunks, true);
  }

  private async applyChunks(chunks: string[], shown: string): Promise<void> {
    if (chunks.length === 0) return;

    if (this.useNative() && !this.updateStarted) {
      if (chunks.length === 1) {
        const started = await this.ensureNative(shown);
        if (started) {
          await this.appendNative(shown, chunks);
          return;
        }
      } else {
        // The answer outgrew one Slack message. Finalize the stream at the
        // first chunk and let chat.update own the remaining messages.
        await this.switchToUpdateBackend(chunks);
        return;
      }
    }

    await this.updateBackend(chunks, false);
  }

  private useNative(): boolean {
    return (
      this.deps.streamResponses &&
      this.deps.nativeStreaming &&
      !this.nativeDisabled
    );
  }

  private async ensureNative(initial: string): Promise<boolean> {
    if (this.nativeActive) return true;
    if (this.nativeTs) return false;
    if (initial.length === 0) return false;
    if (!this.deps.isDm && this.deps.teamId.length === 0) {
      // chat.startStream requires recipient_team_id outside a DM; without it,
      // stay on the universally supported chat.update path.
      this.nativeDisabled = true;
      return false;
    }

    try {
      const response = await this.deps.client.chat.startStream({
        channel: this.deps.channel,
        thread_ts: this.deps.threadTs,
        markdown_text: initial,
        ...(this.deps.isDm
          ? {}
          : {
              recipient_user_id: this.deps.userId,
              recipient_team_id: this.deps.teamId,
            }),
      });
      if (!response.ts) throw new Error("startStream returned no ts");
      this.nativeTs = response.ts;
      this.nativeActive = true;
      this.nativeShown = initial;
      return true;
    } catch (error) {
      this.nativeDisabled = true;
      this.deps.log(
        `native text streaming unavailable, using chat.update instead: ${shortError(error)}`,
      );
      return false;
    }
  }

  private async appendNative(shown: string, chunks: string[]): Promise<void> {
    if (!this.nativeTs) return;
    const suffix = appendedSince(this.nativeShown, shown);
    if (suffix === null) {
      // Redaction rewrote earlier text, so a suffix append would be wrong.
      // Switch to chat.update, which can replace the whole message.
      await this.switchToUpdateBackend(chunks);
      return;
    }
    if (suffix.length === 0) return;

    await this.deps.client.chat.appendStream({
      channel: this.deps.channel,
      ts: this.nativeTs,
      markdown_text: suffix,
    });
    this.nativeShown = shown;
  }

  private async switchToUpdateBackend(chunks: string[]): Promise<void> {
    await this.stopNative();
    if (this.nativeTs) this.updateTs[0] = this.nativeTs;
    this.updateStarted = true;
    await this.updateBackend(chunks, false);
  }

  private async stopNative(text = ""): Promise<void> {
    if (!this.nativeActive) return;
    this.nativeActive = false;
    if (!this.nativeTs) return;
    try {
      await this.deps.client.chat.stopStream({
        channel: this.deps.channel,
        ts: this.nativeTs,
        ...(text.length > 0 ? { markdown_text: text } : {}),
      });
    } catch (error) {
      // Finalizing the message with chat.update still works if stop fails.
      this.deps.log(`chat.stopStream failed: ${shortError(error)}`);
    }
  }

  private async updateBackend(chunks: string[], final: boolean): Promise<void> {
    this.updateStarted = true;
    let posted = false;

    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      if (chunk === undefined) continue;
      const ts = this.updateTs[index];

      if (ts) {
        await this.deps.client.chat.update({
          channel: this.deps.channel,
          ts,
          text: chunk,
        });
        continue;
      }

      const response = await this.deps.client.chat.postMessage({
        channel: this.deps.channel,
        thread_ts: this.deps.threadTs,
        text: chunk,
      });
      if (response.ts) {
        this.updateTs[index] = response.ts;
        if (!this.answerTs) this.answerTs = response.ts;
      }
      posted = true;
    }

    // The final answer can be shorter than the live transcript (the result
    // carries the last assistant message, not intermediate narration). Drop any
    // message that is no longer part of the answer.
    if (final && this.updateTs.length > chunks.length) {
      for (let index = chunks.length; index < this.updateTs.length; index += 1) {
        const ts = this.updateTs[index];
        if (!ts) continue;
        try {
          await this.deps.client.chat.delete({ channel: this.deps.channel, ts });
        } catch (error) {
          this.deps.log(`could not remove a stale streamed message: ${shortError(error)}`);
        }
      }
      this.updateTs = this.updateTs.slice(0, chunks.length);
    }

    // Posting a message can clear the assistant status; put it back so the
    // thread still shows what is happening (and clear it at the very end).
    if (posted && !final) {
      await this.deps.status.set(
        this.deps.channel,
        this.deps.threadTs,
        statusText(this.tracker.currentAction, this.liveRate()),
        true,
      );
    }
  }
}

function shortError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const clean = text.replace(/\s+/g, " ").trim();
  return truncate(redact(clean), 200);
}
