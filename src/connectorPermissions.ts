/**
 * Per-user "always allow this tool" choices for connector tools:
 * `data/connector-permissions.json`.
 *
 * A connector tool is approved before every call unless the remote server
 * declares `readOnlyHint` (untrusted metadata: see connectorApproval.ts) or the
 * requester explicitly chose "always allow this tool" for that user, connector
 * and tool. Scheduled runs may use only these always-allowed tools.
 *
 * This is an authorisation store keyed by the trusted Slack user id from the
 * run context, never by a tool argument.
 */

import { Mutex, isSafeSlackId, loadStoreData, readJsonFile, writeJsonAtomic } from "./store.js";

export const CONNECTOR_SERVER_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const CONNECTOR_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;

interface PermissionsFile {
  version: 1;
  users: Record<string, Record<string, string[]>>;
}

export class ConnectorPermissionStore {
  private readonly mutex = new Mutex();
  private users: Record<string, Record<string, string[]>> = {};

  constructor(private readonly filePath: string) {}

  async init(): Promise<void> {
    const data = loadStoreData<PermissionsFile>(
      this.filePath,
      await readJsonFile<PermissionsFile>(this.filePath),
      { required: ["users"] },
    );
    const users: Record<string, Record<string, string[]>> = {};
    {
      for (const [userId, servers] of Object.entries(data.users ?? {})) {
        if (!isSafeSlackId(userId) || typeof servers !== "object" || servers === null) continue;
        const kept: Record<string, string[]> = {};
        for (const [server, tools] of Object.entries(servers)) {
          if (!CONNECTOR_SERVER_PATTERN.test(server) || !Array.isArray(tools)) continue;
          const clean = Array.from(
            new Set(
              tools.filter(
                (tool): tool is string =>
                  typeof tool === "string" && CONNECTOR_TOOL_NAME_PATTERN.test(tool),
              ),
            ),
          ).slice(0, 200);
          if (clean.length > 0) kept[server] = clean;
        }
        if (Object.keys(kept).length > 0) users[userId] = kept;
      }
    }
    this.users = users;
  }

  isAllowed(userId: string, server: string, tool: string): boolean {
    if (!isSafeSlackId(userId)) return false;
    if (!CONNECTOR_SERVER_PATTERN.test(server) || !CONNECTOR_TOOL_NAME_PATTERN.test(tool)) {
      return false;
    }
    return this.users[userId]?.[server]?.includes(tool) === true;
  }

  /** All tools this user permanently allowed, per server. */
  list(userId: string): Record<string, string[]> {
    if (!isSafeSlackId(userId)) return {};
    const servers = this.users[userId] ?? {};
    const copy: Record<string, string[]> = {};
    for (const [server, tools] of Object.entries(servers)) copy[server] = [...tools];
    return copy;
  }

  async allowTool(userId: string, server: string, tool: string): Promise<void> {
    if (!isSafeSlackId(userId)) throw new Error("Invalid Slack user id");
    if (!CONNECTOR_SERVER_PATTERN.test(server)) throw new Error("Invalid connector name");
    if (!CONNECTOR_TOOL_NAME_PATTERN.test(tool)) throw new Error("Invalid tool name");
    await this.mutex.run(async () => {
      const existing = this.users[userId] ?? {};
      const existingTools = existing[server] ?? [];
      if (existingTools.includes(tool)) return;
      const nextTools = [...existingTools, tool].slice(-200);
      this.users = {
        ...this.users,
        [userId]: { ...existing, [server]: nextTools },
      };
      await this.persist();
    });
  }

  /** Forget every always-allow for one connector (e.g. when it is removed). */
  async removeServer(userId: string, server: string): Promise<void> {
    if (!isSafeSlackId(userId) || !CONNECTOR_SERVER_PATTERN.test(server)) return;
    await this.mutex.run(async () => {
      const existing = this.users[userId];
      if (!existing || existing[server] === undefined) return;
      const nextUser = { ...existing };
      delete nextUser[server];
      const next = { ...this.users };
      if (Object.keys(nextUser).length === 0) delete next[userId];
      else next[userId] = nextUser;
      this.users = next;
      await this.persist();
    });
  }

  private persist(): Promise<void> {
    const payload: PermissionsFile = { version: 1, users: this.users };
    return writeJsonAtomic(this.filePath, payload);
  }
}
