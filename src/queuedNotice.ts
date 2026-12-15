/**
 * Short "queued" notice while a thread is blocked on an approval card.
 *
 * When a run is waiting for the requester to approve something, later messages
 * in the same thread are queued by the serial queue. To keep the thread from
 * looking dead, the bot posts one short queued notice per pending-approval
 * episode (not once per message), and resets after the approval settles.
 */

import type { ApprovalRegistry } from "./approvals.js";

export const QUEUED_NOTICE_TEXT =
  "Queued — I'm waiting for an approval in this thread, and I'll pick this up once it's settled.";

/** Shown when a run is waiting for a free concurrency slot, once per episode. */
export const CAPACITY_QUEUED_NOTICE_TEXT =
  "Queued — I'll start this as soon as a run slot frees up.";

export class QueuedNoticeTracker {
  private readonly sent = new Set<string>();
  private readonly capacitySent = new Set<string>();
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly opts: {
      approvals: ApprovalRegistry;
      post: (channel: string, threadTs: string, text: string) => Promise<void> | void;
      log?: (message: string) => void;
    },
  ) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.opts.approvals.subscribePending((change) => {
      if (change.pending === 0) this.sent.delete(`${change.channel}:${change.threadTs}`);
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.sent.clear();
    this.capacitySent.clear();
  }

  /** Post the notice once for this thread if an approval is pending. */
  async notifyQueued(channel: string, threadTs: string): Promise<boolean> {
    if (this.opts.approvals.pendingCountForThread(channel, threadTs) <= 0) return false;
    const key = `${channel}:${threadTs}`;
    if (this.sent.has(key)) return false;
    this.sent.add(key);
    try {
      await this.opts.post(channel, threadTs, QUEUED_NOTICE_TEXT);
      return true;
    } catch (err) {
      this.sent.delete(key);
      this.opts.log?.(
        `could not post queued notice in ${key}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /**
   * One short notice per thread while its run waits for a concurrency slot.
   * Repeated messages in a queue only produce one notice, so a burst cannot
   * spam a busy channel.
   */
  async notifyCapacity(channel: string, threadTs: string): Promise<boolean> {
    const key = `${channel}:${threadTs}`;
    if (this.capacitySent.has(key)) return false;
    this.capacitySent.add(key);
    try {
      await this.opts.post(channel, threadTs, CAPACITY_QUEUED_NOTICE_TEXT);
      return true;
    } catch (err) {
      this.capacitySent.delete(key);
      this.opts.log?.(
        `could not post capacity notice in ${key}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /** Forget the capacity notice for a thread (its queued run started). */
  clearCapacity(channel: string, threadTs: string): void {
    this.capacitySent.delete(`${channel}:${threadTs}`);
  }
}
