import { Mutex, isSafeSlackId, readJsonFile, writeJsonAtomic } from "./store.js";

/**
 * Per-user model preference: `data/prefs.json`.
 *
 * Not secret (a model name), but it lives next to the credential store, so it
 * uses the same atomic write path: temp file + fsync + rename, mode 0600, read
 * and write both repairing the mode. Mutations are serialized per store.
 */

export interface PrefRecord {
  model: string;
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
    const parsed = await readJsonFile<PrefsFile>(this.filePath);
    if (parsed && parsed.version === 1 && parsed.users) {
      this.users = parsed.users;
    } else {
      this.users = {};
    }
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
      this.users = {
        ...this.users,
        [userId]: { model, updatedAt: new Date().toISOString() },
      };
      await this.persist();
    });
  }

  /** Forget this user's choice (back to the server default). True when removed. */
  async clearModel(userId: string): Promise<boolean> {
    return this.mutex.run(async () => {
      if (!Object.prototype.hasOwnProperty.call(this.users, userId)) return false;
      const next = { ...this.users };
      delete next[userId];
      this.users = next;
      await this.persist();
      return true;
    });
  }

  private persist(): Promise<void> {
    const payload: PrefsFile = { version: 1, users: this.users };
    return writeJsonAtomic(this.filePath, payload);
  }
}
