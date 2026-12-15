/**
 * A small, reusable approval registry.
 *
 * Phase 1 uses it for `post_message`: the requester sees the exact destination
 * and the full text, and nothing is sent until they press **Approve**. Phase 2
 * will use the same registry for clarifying questions, so it knows nothing
 * about Slack beyond the ids it carries: the caller posts the message, the
 * registry resolves the decision.
 *
 * The rules, all tested:
 *
 *  - only the user who owns the request can decide (`not-yours` otherwise);
 *  - one decision only: a second click is `duplicate`, not a second action;
 *  - a request expires after five minutes (`timeoutMs` overridable for tests);
 *  - aborting the run denies it immediately;
 *  - anything unresolved is a denial, never an approval.
 */

import { randomUUID } from "node:crypto";

import type { types } from "@slack/bolt";

export const APPROVE_ACTION_ID = "claude_approval_approve";
export const CANCEL_ACTION_ID = "claude_approval_cancel";
/** Third button on approvals that can be remembered ("always allow this tool"). */
export const ALWAYS_ACTION_ID = "claude_approval_always";
/** Five minutes, as specified for the post_message approval. */
export const APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;
/** Ten minutes for a clarifying question modal. */
export const CLARIFICATION_TIMEOUT_MS = 10 * 60 * 1000;
/** Maximum characters per plain_text section block (Slack's section limit is 3000). */
export const APPROVAL_BODY_LIMIT = 2_950;
/**
 * Maximum body blocks on one approval card. Slack allows 50 blocks per message;
 * header, context and actions take 3, leaving headroom for future additions.
 */
export const APPROVAL_BODY_MAX_BLOCKS = 45;
/** Largest body whose full text can be shown on one approval card. */
export const APPROVAL_BODY_MAX_CHARS = APPROVAL_BODY_LIMIT * APPROVAL_BODY_MAX_BLOCKS;

export class ApprovalBodyTooLongError extends Error {
  constructor(readonly length: number) {
    super(
      `The content to approve is ${length} characters, which cannot all be shown on one Slack approval card.`,
    );
    this.name = "ApprovalBodyTooLongError";
  }
}

/**
 * Split a body into approval-card sections without dropping a single character.
 * Returns null when the full text cannot fit on one card (callers must refuse
 * the action rather than approve something the requester cannot see).
 */
export function splitApprovalBody(body: string): string[] | null {
  if (body.length === 0) return ["(empty message)"];
  const chunks: string[] = [];
  let current = "";
  for (const char of body) {
    if (current.length + char.length > APPROVAL_BODY_LIMIT) {
      chunks.push(current);
      current = char;
    } else {
      current += char;
    }
  }
  if (current.length > 0) chunks.push(current);
  if (chunks.length > APPROVAL_BODY_MAX_BLOCKS) return null;
  return chunks;
}

/** True when the full body can be shown on one approval card. */
export function approvalBodyFits(body: string): boolean {
  return splitApprovalBody(body) !== null;
}

export type ApprovalOutcome =
  | { status: "approved"; always?: boolean }
  | { status: "denied"; by: "requester" | "timeout" | "abort" };

export type ApprovalChoice = "approve" | "cancel" | "always";

export interface ClarificationOutcome {
  status: "answered";
  answers: Record<string, unknown>;
}

export type ClarificationResult =
  | ClarificationOutcome
  | { status: "denied"; by: "requester" | "timeout" | "abort" };

export type ClarificationDecision =
  | "answered"
  | "duplicate"
  | "not-yours"
  | "unknown";

export type ApprovalDecision =
  | "approved"
  | "denied"
  /** A second click on an already-decided request. */
  | "duplicate"
  /** Somebody other than the requester clicked. */
  | "not-yours"
  /** Unknown id: expired, already cleaned up, or never existed. */
  | "unknown";

export interface ApprovalRequest {
  /** The trusted requester (from the Slack event, never from tool input). */
  userId: string;
  channel: string;
  threadTs: string;
  /** Overrides the registry default (tests use a few milliseconds). */
  timeoutMs?: number;
  /** Aborting denies the request. */
  signal?: AbortSignal;
  /** Show the "always allow" third button (used by connector tool approvals). */
  allowAlways?: boolean;
}

interface Pending {
  id: string;
  userId: string;
  channel: string;
  threadTs: string;
  settled: boolean;
  allowAlways: boolean;
  resolve: (outcome: ApprovalOutcome) => void;
  timer: ReturnType<typeof setTimeout> | null;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export interface ClarificationRequest extends ApprovalRequest {
  /** Opaque caller payload (for ask_user: validated questions). */
  payload?: unknown;
}

interface PendingClarification {
  id: string;
  userId: string;
  channel: string;
  threadTs: string;
  settled: boolean;
  payload: unknown;
  resolve: (outcome: ClarificationResult) => void;
  timer: ReturnType<typeof setTimeout> | null;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export class ApprovalRegistry {
  private readonly pending = new Map<string, Pending>();
  private readonly clarifications = new Map<string, PendingClarification>();
  /** Recently settled ids, so a double click reads as `duplicate`, not `unknown`. */
  private readonly settled = new Set<string>();
  private readonly settledOrder: string[] = [];
  private readonly signalWatchers = new Map<AbortSignal, Set<(count: number) => void>>();
  private readonly pendingListeners = new Set<
    (change: { channel: string; threadTs: string; pending: number }) => void
  >();
  private readonly timeoutMs: number;
  private readonly idFactory: () => string;
  private readonly log: (message: string) => void;

  constructor(
    options: {
      timeoutMs?: number;
      idFactory?: () => string;
      log?: (message: string) => void;
    } = {},
  ) {
    this.timeoutMs = Math.max(1, options.timeoutMs ?? APPROVAL_TIMEOUT_MS);
    this.idFactory = options.idFactory ?? (() => randomUUID());
    this.log = options.log ?? (() => undefined);
  }

  get size(): number {
    return this.pending.size + this.clarifications.size;
  }

  /**
   * Register a request. The caller posts the approval message and awaits
   * `outcome`; the promise always resolves (never rejects) so a caller cannot
   * be stuck by a Slack failure.
   */
  create(request: ApprovalRequest): { id: string; outcome: Promise<ApprovalOutcome> } {
    const id = this.idFactory();

    let resolve!: (outcome: ApprovalOutcome) => void;
    const outcome = new Promise<ApprovalOutcome>((settle) => {
      resolve = settle;
    });

    const entry: Pending = {
      id,
      userId: request.userId,
      channel: request.channel,
      threadTs: request.threadTs,
      settled: false,
      allowAlways: request.allowAlways === true,
      resolve,
      timer: null,
      ...(request.signal ? { signal: request.signal } : {}),
    };

    const timeoutMs = Math.max(1, request.timeoutMs ?? this.timeoutMs);
    entry.timer = setTimeout(() => {
      this.settle(entry, { status: "denied", by: "timeout" });
    }, timeoutMs);
    entry.timer.unref?.();

    if (request.signal) {
      if (request.signal.aborted) {
        // Already aborted: settle on the next tick so the caller can attach.
        queueMicrotask(() => this.settle(entry, { status: "denied", by: "abort" }));
      } else {
        entry.onAbort = () => this.settle(entry, { status: "denied", by: "abort" });
        request.signal.addEventListener("abort", entry.onAbort, { once: true });
      }
    }

    this.pending.set(id, entry);
    this.notifyPending(entry.channel, entry.threadTs, entry.signal);
    return { id, outcome };
  }

  /**
   * Apply one click. The first decision wins; the requester is the only person
   * whose click counts.
   */
  decide(id: string, userId: string, choice: ApprovalChoice): ApprovalDecision {
    const entry = this.pending.get(id);
    if (!entry) return this.settled.has(id) ? "duplicate" : "unknown";
    if (entry.userId !== userId) return "not-yours";
    if (entry.settled) return "duplicate";

    if (choice === "always" && !entry.allowAlways) {
      // A client cannot turn a plain approval into an always-allow.
      choice = "approve";
    }
    this.settle(
      entry,
      choice === "approve"
        ? { status: "approved" }
        : choice === "always"
          ? { status: "approved", always: true }
          : { status: "denied", by: "requester" },
    );
    return choice === "cancel" ? "denied" : "approved";
  }

  /**
   * Register a clarifying-question request. Same requester-only, single-use,
   * timeout and abort rules as approvals; the outcome carries the modal answers.
   */
  createClarification(
    request: ClarificationRequest,
  ): { id: string; outcome: Promise<ClarificationResult> } {
    const id = this.idFactory();
    let resolve!: (outcome: ClarificationResult) => void;
    const outcome = new Promise<ClarificationResult>((settle) => {
      resolve = settle;
    });

    const entry: PendingClarification = {
      id,
      userId: request.userId,
      channel: request.channel,
      threadTs: request.threadTs,
      settled: false,
      payload: request.payload,
      resolve,
      timer: null,
      ...(request.signal ? { signal: request.signal } : {}),
    };

    const timeoutMs = Math.max(1, request.timeoutMs ?? CLARIFICATION_TIMEOUT_MS);
    entry.timer = setTimeout(() => {
      this.settleClarification(entry, { status: "denied", by: "timeout" });
    }, timeoutMs);
    entry.timer.unref?.();

    if (request.signal) {
      if (request.signal.aborted) {
        queueMicrotask(() =>
          this.settleClarification(entry, { status: "denied", by: "abort" }),
        );
      } else {
        entry.onAbort = () =>
          this.settleClarification(entry, { status: "denied", by: "abort" });
        request.signal.addEventListener("abort", entry.onAbort, { once: true });
      }
    }

    this.clarifications.set(id, entry);
    this.notifyPending(entry.channel, entry.threadTs, entry.signal);
    return { id, outcome };
  }

  /** Pending question payload for the owner only (used to open the modal). */
  getClarification(
    id: string,
    userId: string,
  ): { ok: true; payload: unknown } | { ok: false; outcome: "not-yours" | "unknown" | "duplicate" } {
    const entry = this.clarifications.get(id);
    if (!entry) return { ok: false, outcome: this.settled.has(id) ? "duplicate" : "unknown" };
    if (entry.userId !== userId) return { ok: false, outcome: "not-yours" };
    return { ok: true, payload: entry.payload };
  }

  /** Submit modal answers. Only the requester can answer, once. */
  answerClarification(
    id: string,
    userId: string,
    answers: Record<string, unknown>,
  ): ClarificationDecision {
    const entry = this.clarifications.get(id);
    if (!entry) return this.settled.has(id) ? "duplicate" : "unknown";
    if (entry.userId !== userId) return "not-yours";
    if (entry.settled) return "duplicate";
    this.settleClarification(entry, { status: "answered", answers });
    return "answered";
  }

  /** Cancel a pending clarification (e.g. the requester pressed Cancel). */
  cancelClarification(id: string, userId: string): ClarificationDecision {
    const entry = this.clarifications.get(id);
    if (!entry) return this.settled.has(id) ? "duplicate" : "unknown";
    if (entry.userId !== userId) return "not-yours";
    if (entry.settled) return "duplicate";
    this.settleClarification(entry, { status: "denied", by: "requester" });
    return "answered";
  }

  /** Deny every pending request owned by `userId` (used when a run ends or logs out). */
  denyAllFor(userId: string): number {
    let denied = 0;
    for (const entry of [...this.pending.values()]) {
      if (entry.userId !== userId) continue;
      if (this.settle(entry, { status: "denied", by: "abort" })) denied += 1;
    }
    for (const entry of [...this.clarifications.values()]) {
      if (entry.userId !== userId) continue;
      if (this.settleClarification(entry, { status: "denied", by: "abort" })) denied += 1;
    }
    return denied;
  }

  /** Deny every pending request and clarification (used on shutdown). */
  denyAll(): number {
    let denied = 0;
    for (const entry of [...this.pending.values()]) {
      if (this.settle(entry, { status: "denied", by: "abort" })) denied += 1;
    }
    for (const entry of [...this.clarifications.values()]) {
      if (this.settleClarification(entry, { status: "denied", by: "abort" })) denied += 1;
    }
    return denied;
  }

  /**
   * Watch how many approval/clarification waits are pending for one run's
   * AbortSignal. The callback gets the current count immediately and whenever
   * it changes; returns an unsubscribe function.
   */
  watch(signal: AbortSignal, listener: (count: number) => void): () => void {
    let set = this.signalWatchers.get(signal);
    if (!set) {
      set = new Set();
      this.signalWatchers.set(signal, set);
    }
    set.add(listener);
    listener(this.countForSignal(signal));
    return () => {
      const current = this.signalWatchers.get(signal);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.signalWatchers.delete(signal);
    };
  }

  /** Subscribe to per-thread pending counts (used for queued-message notices). */
  subscribePending(
    listener: (change: { channel: string; threadTs: string; pending: number }) => void,
  ): () => void {
    this.pendingListeners.add(listener);
    return () => this.pendingListeners.delete(listener);
  }

  /** Pending approvals + clarifications posted in this thread. */
  pendingCountForThread(channel: string, threadTs: string): number {
    let count = 0;
    for (const entry of this.pending.values()) {
      if (entry.channel === channel && entry.threadTs === threadTs) count += 1;
    }
    for (const entry of this.clarifications.values()) {
      if (entry.channel === channel && entry.threadTs === threadTs) count += 1;
    }
    return count;
  }

  private countForSignal(signal: AbortSignal): number {
    let count = 0;
    for (const entry of this.pending.values()) if (entry.signal === signal) count += 1;
    for (const entry of this.clarifications.values()) {
      if (entry.signal === signal) count += 1;
    }
    return count;
  }

  private notifyPending(
    channel: string,
    threadTs: string,
    signal: AbortSignal | undefined,
  ): void {
    if (signal) {
      const watchers = this.signalWatchers.get(signal);
      if (watchers && watchers.size > 0) {
        const count = this.countForSignal(signal);
        for (const watcher of [...watchers]) {
          try {
            watcher(count);
          } catch {
            /* a watcher must never break approvals */
          }
        }
      }
    }
    if (this.pendingListeners.size > 0) {
      const pending = this.pendingCountForThread(channel, threadTs);
      for (const listener of [...this.pendingListeners]) {
        try {
          listener({ channel, threadTs, pending });
        } catch {
          /* ignore */
        }
      }
    }
  }

  private settleClarification(
    entry: PendingClarification,
    outcome: ClarificationResult,
  ): boolean {
    if (entry.settled) return false;
    entry.settled = true;

    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
      entry.onAbort = undefined;
    }
    if (this.clarifications.get(entry.id) === entry) {
      this.clarifications.delete(entry.id);
    }
    this.rememberSettled(entry.id);
    this.notifyPending(entry.channel, entry.threadTs, entry.signal);

    this.log(
      `clarification ${entry.id.slice(0, 8)} ${
        outcome.status === "answered" ? "answered" : `denied (${outcome.by})`
      } user=${entry.userId}`,
    );
    entry.resolve(outcome);
    return true;
  }

  private rememberSettled(id: string): void {
    if (this.settled.has(id)) return;
    this.settled.add(id);
    this.settledOrder.push(id);
    while (this.settledOrder.length > 200) {
      const oldest = this.settledOrder.shift();
      if (oldest !== undefined) this.settled.delete(oldest);
    }
  }

  private settle(entry: Pending, outcome: ApprovalOutcome): boolean {
    if (entry.settled) return false;
    entry.settled = true;

    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
      entry.onAbort = undefined;
    }

    if (this.pending.get(entry.id) === entry) this.pending.delete(entry.id);

    // Remember the id briefly: a second click must read as a duplicate, not as
    // a request that never existed.
    this.rememberSettled(entry.id);
    this.notifyPending(entry.channel, entry.threadTs, entry.signal);

    this.log(
      `approval ${entry.id.slice(0, 8)} ${outcome.status}${
        outcome.status === "denied" ? ` (${outcome.by})` : ""
      } user=${entry.userId}`,
    );
    entry.resolve(outcome);
    return true;
  }
}

// ---------------------------------------------------------------------------
// Block Kit
// ---------------------------------------------------------------------------

export interface ApprovalView {
  id: string;
  /** Slack user id of the requester. */
  requesterId: string;
  /** What is being approved, e.g. "Post a message". */
  title: string;
  /** Where it would go, already human-readable ("#general (C123)"). */
  destination: string;
  /** The exact text that would be sent. */
  body: string;
  /** Optional extra line (for example "mentions were neutralised"). */
  note?: string;
  /** Offer a third "Always allow this tool" button (connector approvals). */
  allowAlways?: boolean;
  /** Label for the third button; defaults to "Always allow this tool". */
  alwaysLabel?: string;
}

/** Header text: what happens and where. */
export function approvalHeader(view: ApprovalView): string {
  const destination = view.destination.replace(/[<>`]/g, "").trim();
  return (
    `*${view.title.replace(/[*<>`]/g, "").trim() || "Approve this action"}?*\n` +
    `Destination: \`${destination || "unknown"}\`\n` +
    `Asked for by <@${view.requesterId}>. Nothing is sent until they approve.`
  );
}

/** Fallback `text` (notifications, screen readers). */
export function approvalFallbackText(view: ApprovalView): string {
  return `${view.title} → ${view.destination} (approval needed)`;
}

/**
 * The approval card: header, the exact body as `plain_text` (so a mention in
 * the body can never ping anyone), a note, and the two buttons.
 */
export function approvalBlocks(view: ApprovalView): types.KnownBlock[] {
  const chunks = splitApprovalBody(view.body);
  if (chunks === null) throw new ApprovalBodyTooLongError(view.body.length);

  const blocks: types.KnownBlock[] = [
    {
      type: "section",
      text: { type: "mrkdwn", text: approvalHeader(view) },
    },
    ...chunks.map((chunk): types.KnownBlock => ({
      type: "section",
      text: { type: "plain_text", text: chunk },
    })),
  ];

  const contextLines = [
    view.note ?? "",
    "Approving expires after 5 minutes, and works once.",
  ].filter((line) => line.length > 0);

  if (contextLines.length > 0) {
    blocks.push({
      type: "context",
      elements: contextLines.map((line) => ({ type: "mrkdwn" as const, text: line })),
    });
  }

  blocks.push({
    type: "actions",
    block_id: `claude_approval_actions_${view.id.slice(0, 8)}`,
    elements: [
      {
        type: "button",
        action_id: APPROVE_ACTION_ID,
        style: "primary",
        text: { type: "plain_text", text: "Approve" },
        value: view.id,
      },
      {
        type: "button",
        action_id: CANCEL_ACTION_ID,
        style: "danger",
        text: { type: "plain_text", text: "Cancel" },
        value: view.id,
      },
      ...(view.allowAlways
        ? [
            {
              type: "button" as const,
              action_id: ALWAYS_ACTION_ID,
              text: {
                type: "plain_text" as const,
                text: (view.alwaysLabel ?? "Always allow this tool").slice(0, 30),
              },
              value: view.id,
            },
          ]
        : []),
    ],
  });

  return blocks;
}

/** The settled line that replaces the card, so the buttons disappear. */
export function approvalResultText(outcome: ApprovalOutcome): string {
  if (outcome.status === "approved") {
    return outcome.always
      ? ":white_check_mark: Approved — this tool is now always allowed for you."
      : ":white_check_mark: Approved.";
  }
  switch (outcome.by) {
    case "requester":
      return ":x: Cancelled.";
    case "timeout":
      return ":hourglass: Expired without a decision.";
    default:
      return ":octagonal_sign: The run stopped, so this was not approved.";
  }
}
