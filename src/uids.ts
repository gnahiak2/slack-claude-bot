import { Mutex, isSafeSlackId, loadStoreData, readJsonFile, writeJsonAtomic } from "./store.js";

/**
 * Stable per-Slack-user numeric uids.
 *
 * Every Slack user gets their own uid in [AGENT_UID_BASE, AGENT_UID_MAX], so one
 * user's Claude cannot read another user's workspace, CLAUDE_CONFIG_DIR, home
 * or temp files. The mapping is persisted in data/uids.json:
 *
 *     { "version": 1, "nextUid": 20003, "users": { "U123": 20001, ... } }
 *
 * `nextUid` only ever grows, so a uid is never reused (a deleted user's uid
 * cannot be inherited by someone else). Numeric ids need no passwd/group
 * entries; setpriv(1) accepts them directly.
 */

export const AGENT_UID_BASE = 20000;
export const AGENT_UID_MAX = 59999;

export function isValidAgentUid(uid: number): boolean {
  return (
    Number.isInteger(uid) && uid >= AGENT_UID_BASE && uid <= AGENT_UID_MAX
  );
}

interface UidsFile {
  version: 1;
  nextUid: number;
  users: Record<string, number>;
}

export class UidStore {
  private readonly mutex = new Mutex();
  private nextUid = AGENT_UID_BASE;
  private users: Record<string, number> = {};

  constructor(private readonly filePath: string) {}

  async init(): Promise<void> {
    // An unknown version or shape refuses to start (loadStoreData throws); a
    // missing file is a fresh deployment.
    const data = loadStoreData<UidsFile>(
      this.filePath,
      await readJsonFile<UidsFile>(this.filePath),
      { required: ["users"] },
    );

    const users: Record<string, number> = {};
    let highest = AGENT_UID_BASE - 1;

    for (const [userId, uid] of Object.entries(data.users ?? {})) {
      if (!isSafeSlackId(userId)) continue;
      if (!Number.isInteger(uid) || uid < AGENT_UID_BASE || uid > AGENT_UID_MAX) {
        continue;
      }
      users[userId] = uid;
      if (uid > highest) highest = uid;
    }

    // Never trust a corrupted/rewound counter to hand out a uid again.
    const storedNext =
      typeof data.nextUid === "number" && Number.isInteger(data.nextUid)
        ? data.nextUid
        : AGENT_UID_BASE;
    this.nextUid = Math.max(storedNext, highest + 1, AGENT_UID_BASE);
    this.users = users;
  }

  /** Existing uid, or null when the user has never had one. */
  get(userId: string): number | null {
    return this.users[userId] ?? null;
  }

  /** Existing uid, or a freshly allocated (and persisted) one. */
  async uidFor(userId: string): Promise<number> {
    if (!isSafeSlackId(userId)) throw new Error("Invalid Slack user id");

    const existing = this.users[userId];
    if (existing !== undefined) return existing;

    return this.mutex.run(async () => {
      const already = this.users[userId];
      if (already !== undefined) return already;

      if (this.nextUid > AGENT_UID_MAX) {
        throw new Error(
          `Out of agent uids: no free uid between ${AGENT_UID_BASE} and ${AGENT_UID_MAX}`,
        );
      }

      const uid = this.nextUid;
      this.nextUid = uid + 1;
      this.users = { ...this.users, [userId]: uid };
      await this.persist();
      return uid;
    });
  }

  private persist(): Promise<void> {
    const payload: UidsFile = {
      version: 1,
      nextUid: this.nextUid,
      users: this.users,
    };
    return writeJsonAtomic(this.filePath, payload);
  }
}
