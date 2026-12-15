/** Bounded in-memory map of recent Claude answer messages -> requester/thread. */

export interface ReplyRecord {
  channel: string;
  threadTs: string;
  userId: string;
}

export class ReplyRegistry {
  private readonly entries = new Map<string, ReplyRecord>();
  private readonly order: string[] = [];

  constructor(private readonly maxEntries = 1000) {}

  private key(channel: string, ts: string): string {
    return `${channel}:${ts}`;
  }

  record(channel: string, ts: string, record: ReplyRecord): void {
    if (!channel || !ts) return;
    const key = this.key(channel, ts);
    if (!this.entries.has(key)) this.order.push(key);
    this.entries.set(key, record);
    while (this.order.length > this.maxEntries) {
      const oldest = this.order.shift();
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  /** The requester whose reply this message is, or null. */
  lookup(channel: string, ts: string): ReplyRecord | null {
    return this.entries.get(this.key(channel, ts)) ?? null;
  }

  /** True when Claude answered a request from this user in this thread. */
  hasAnswerFrom(channel: string, threadTs: string, userId: string): boolean {
    for (const record of this.entries.values()) {
      if (
        record.channel === channel &&
        record.threadTs === threadTs &&
        record.userId === userId
      ) {
        return true;
      }
    }
    return false;
  }

  get size(): number {
    return this.entries.size;
  }
}
