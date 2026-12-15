import { isEffortLevel, type EffortLevel } from "./effort.js";
import type { FooterMode } from "./stats.js";
import { Mutex, isSafeSlackId, loadStoreData, readJsonFile, writeJsonAtomic } from "./store.js";

/**
 * Per-user preferences: `data/prefs.json`.
 *
 * Two settings live here, one record per user:
 *
 *   model    the model their messages run on (a model id)
 *   footer   their stats-footer preference (`!stats on|off|full`, App Home)
 *
 * Neither is secret, but the file lives next to the credential store, so it
 * uses the same atomic write path: temp file + fsync + rename, mode 0600, read
 * and write both repairing the mode. Mutations are serialized per store, and
 * each setter only touches its own field (a model change never drops the
 * footer choice, and the reverse).
 */

export interface PrefRecord {
  /** Saved model id. Absent when the user never picked one. */
  model?: string;
  /** Saved effort level. Absent means "no preference". */
  effort?: EffortLevel;
  /** Stats-footer preference. Absent means "use STATS_FOOTER". */
  footer?: FooterMode;
  updatedAt: string;
}

interface PrefsFile {
  version: 1;
  users: Record<string, PrefRecord>;
}

export class PrefsStore {
  private readonly mutex = new Mutex();
  private users: Record<string, PrefRecord> = {};

  constructor(private readonly filePath: string) {}

  async init(): Promise<void> {
    const data = loadStoreData<PrefsFile>(
      this.filePath,
      await readJsonFile<PrefsFile>(this.filePath),
      { required: ["users"] },
    );
    this.users = data.users ?? {};
  }

  /** The saved model for this user, or null when they never chose one. */
  getModel(userId: string): string | null {
    const record = this.users[userId];
    if (!record || typeof record.model !== "string" || record.model.length === 0) {
      return null;
    }
    return record.model;
  }

  async setModel(userId: string, model: string): Promise<void> {
    if (!isSafeSlackId(userId)) throw new Error("Invalid Slack user id");
    await this.mutex.run(async () => {
      await this.patch(userId, { model });
    });
  }

  /** Forget this user's model choice (back to the server default). */
  async clearModel(userId: string): Promise<boolean> {
    return this.mutex.run(async () => {
      const record = this.users[userId];
      if (!record || record.model === undefined) return false;

      const next = { ...this.users };
      const remaining: PrefRecord = {
        ...(record.effort !== undefined ? { effort: record.effort } : {}),
        ...(record.footer !== undefined ? { footer: record.footer } : {}),
        updatedAt: new Date().toISOString(),
      };
      if (remaining.effort === undefined && remaining.footer === undefined) {
        delete next[userId];
      } else {
        next[userId] = remaining;
      }
      this.users = next;
      await this.persist();
      return true;
    });
  }

  /** The saved effort level for this user, or null when not set. */
  getEffort(userId: string): EffortLevel | null {
    const record = this.users[userId];
    const value = record?.effort;
    return isEffortLevel(value) ? value : null;
  }

  async setEffort(userId: string, effort: EffortLevel): Promise<void> {
    if (!isSafeSlackId(userId)) throw new Error("Invalid Slack user id");
    if (!isEffortLevel(effort)) throw new Error("Invalid effort level");
    await this.mutex.run(async () => {
      await this.patch(userId, { effort });
    });
  }

  /** Forget this user's effort choice (back to the channel/server default). */
  async clearEffort(userId: string): Promise<boolean> {
    return this.mutex.run(async () => {
      const record = this.users[userId];
      if (!record || record.effort === undefined) return false;
      const nextUsers = { ...this.users };
      const remaining: PrefRecord = {
        ...(record.model !== undefined ? { model: record.model } : {}),
        ...(record.footer !== undefined ? { footer: record.footer } : {}),
        updatedAt: new Date().toISOString(),
      };
      if (
        remaining.model === undefined &&
        remaining.footer === undefined
      ) {
        delete nextUsers[userId];
      } else {
        nextUsers[userId] = remaining;
      }
      this.users = nextUsers;
      await this.persist();
      return true;
    });
  }

  /** The saved stats-footer preference, or null when they never picked one. */
  getFooter(userId: string): FooterMode | null {
    const record = this.users[userId];
    const value = record?.footer;
    if (value !== "compact" && value !== "full" && value !== "off") return null;
    return value;
  }

  async setFooter(userId: string, footer: FooterMode): Promise<void> {
    if (!isSafeSlackId(userId)) throw new Error("Invalid Slack user id");
    await this.mutex.run(async () => {
      await this.patch(userId, { footer });
    });
  }

  /** Merge one field into this user's record, keeping the other settings. */
  private async patch(userId: string, change: Partial<PrefRecord>): Promise<void> {
    const previous = this.users[userId];
    this.users = {
      ...this.users,
      [userId]: {
        ...previous,
        ...change,
        updatedAt: new Date().toISOString(),
      },
    };
    await this.persist();
  }

  private persist(): Promise<void> {
    const payload: PrefsFile = { version: 1, users: this.users };
    return writeJsonAtomic(this.filePath, payload);
  }
}
