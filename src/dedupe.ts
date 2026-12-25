import { Mutex, loadStoreData, readJsonFile, writeJsonAtomic } from "./store.js";

/**
 * Duplicate-delivery guard for Slack events.
 *
 * The same Slack message can reach the bot more than once: an @mention inside a
 * DM fires both `app_mention` and `message.im`, Slack resends a delivery
 * it got no timely answer to, and Bolt can replays events after an unclean shutdown. The
 * key is `<channel>:<message ts>`, which is identical for every one of those.
 *
 * Claims live in memory (synchronous, so two concurrent deliveries cannot both
 * win) and are mirrored to data/dedupe.json so a restart in the middle of a
 * retry storm does not run the message again. Entries are pruned by TTL and the
 * map is bounded, so the file stays tiny.
 */

export interface DedupeOptions {
  /** How long a key stays claimed. Slack retries land within minutes. */
  ttlMs?: number;
  /** Hard cap on remembered keys. */
  maxEntries?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

interface DedupeFile {
  version: 1;
  /** key -> epoch milliseconds when it was claimed */
  entries: Record<string, number>;
}

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 1000;

export class DedupeStore {
  private readonly mutex = new Mutex();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private entries = new Map<string, number>();

  constructor(
    private readonly filePath: string,
    options: DedupeOptions = {},
  ) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  async init(): Promise<void> {
    const data = loadStoreData<DedupeFile>(
      this.filePath,
      await readJsonFile<DedupeFile>(this.filePath),
      { required: ["entries"] },
    );
    this.entries = new Map();

    for (const [key, claimedAt] of Object.entries(data.entries ?? {})) {
      if (!Number.isFinite(claimedAt)) continue;
      this.entries.set(key, claimedAt);
    }

    this.prune();
  }

  /** True when this key was already handled (and has not expired). */
  has(key: string): boolean {
    const claimedAt = this.entries.get(key);
    if (claimedAt === undefined) return false;
    if (this.isExpired(claimedAt)) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Claim `key`. Returns true the first time, false for every repeat until the
   * entry expires. Persists the new claim before returning.
   */
  async claim(key: string): Promise<boolean> {
    if (this.has(key)) return false;

    // Set synchronously (before the await) so a concurrent delivery for the
    // same key loses even if the write below is still in flight.
    this.entries.set(key, this.now());
    this.prune();

    await this.mutex.run(() => this.persist());
    return true;
  }

  /** Current number of remembered keys (tests / logging). */
  size(): number {
    return this.entries.size;
  }

  private isExpired(claimedAt: number): boolean {
    return this.now() - claimedAt > this.ttlMs;
  }

  private prune(): void {
    const now = this.now();

    for (const [key, claimedAt] of this.entries) {
      if (now - claimedAt > this.ttlMs) this.entries.delete(key);
    }

    if (this.entries.size <= this.maxEntries) return;

    // Bounded: drop the oldest claims first. Map iteration is insertion order.
    const excess = this.entries.size - this.maxEntries;
    let dropped = 0;
    for (const key of this.entries.keys()) {
      if (dropped >= excess) break;
      this.entries.delete(key);
      dropped += 1;
    }
  }

  private persist(): Promise<void> {
    const payload: DedupeFile = {
      version: 1,
      entries: Object.fromEntries(this.entries),
    };
    return writeJsonAtomic(this.filePath, payload);
  }
}
