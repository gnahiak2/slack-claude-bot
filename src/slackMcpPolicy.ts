/**
 * Policy for Slack's hosted MCP server tools, enforced in the proxy itself.
 *
 * The proxy runs inside the privileged bot and holds the user's own Slack user
 * token (which the agent never sees). The model chooses every argument, so the
 * rules below are the actual security boundary, not a hook or a prompt:
 *
 *  - **Allowlist, classified by hand.** Each known tool is declared read or
 *    write by this file. A tool this file does not know — a renamed tool, a new
 *    one, a changed one — counts as a **write**, so a server-side change can
 *    never silently turn into an unapproved action. `readOnlyHint` annotations
 *    from the remote server are ignored entirely: they are the server's own
 *    claim.
 *  - **Outside the requester's 1:1 DM with the bot, only public content is
 *    readable.** Public search only; reads only of channels verified public
 *    through Slack. Private channels, DMs, group DMs, private search, files,
 *    canvases and lists are available only in that DM. Anything whose
 *    visibility cannot be established is a denial.
 *  - **Search modifiers and permalinks are treated as channel selectors.**
 *    `in:` / `with:` can point at a private conversation, and a message link
 *    names a channel; both are refused outside the DM.
 *
 * A DM transcript can of course be copied into a channel by the user's own
 * agent (it has Bash and its own workspace). What this module prevents is the
 * *bot* delivering private Slack content into a channel's run without the
 * requester being in their DM. See the README for the residual risk.
 */

export type SlackMcpToolMode = "read" | "write";

/**
 * public-safe: reads nothing channel-private by construction.
 * channel:     reads one conversation named in its arguments; that channel
 *              must be verified public outside the DM.
 * private-only: can return private material (DMs, private channels, files,
 *              canvases, lists, full profiles); DM only.
 */
export type SlackMcpToolScope = "public-safe" | "channel" | "private-only";

export interface SlackMcpToolPolicy {
  mode: SlackMcpToolMode;
  scope: SlackMcpToolScope;
}

const READ = (scope: SlackMcpToolScope): SlackMcpToolPolicy => ({ mode: "read", scope });
const WRITE: SlackMcpToolPolicy = { mode: "write", scope: "private-only" };

/**
 * Slack's MCP server tool set as documented (docs.slack.dev/ai/slack-mcp-server)
 * plus the tools a token with write scopes is offered. Names are lowercase with
 * `slack_` prefixes.
 */
export const SLACK_MCP_TOOLS: Readonly<Record<string, SlackMcpToolPolicy>> = Object.freeze({
  // Search.
  slack_search_public: READ("public-safe"),
  slack_search_public_and_private: READ("private-only"),
  slack_search_channels: READ("private-only"),
  slack_search_users: READ("private-only"),
  slack_search_emojis: READ("public-safe"),
  // Read.
  slack_read_channel: READ("channel"),
  slack_read_thread: READ("channel"),
  slack_read_canvas: READ("private-only"),
  slack_read_file: READ("private-only"),
  slack_read_list: READ("private-only"),
  slack_read_user_profile: READ("private-only"),
  slack_list_channel_members: READ("channel"),
  slack_list_user_channels: READ("private-only"),
  slack_get_reactions: READ("channel"),
  // Write.
  slack_send_message: WRITE,
  slack_send_message_draft: WRITE,
  slack_schedule_message: WRITE,
  slack_add_reaction: WRITE,
  slack_create_canvas: WRITE,
  slack_update_canvas: WRITE,
  slack_get_file_upload_url: WRITE,
  slack_complete_file_upload: WRITE,
  slack_create_list: WRITE,
  slack_update_list: WRITE,
  slack_add_list_record: WRITE,
  slack_update_list_record: WRITE,
  slack_create_conversation: WRITE,
});

/** Tools that run Slack's Real-time Search API (data that must not be stored). */
export const SLACK_SEARCH_TOOLS: ReadonlySet<string> = new Set([
  "slack_search_public",
  "slack_search_public_and_private",
  "slack_search_channels",
  "slack_search_users",
  "slack_search_emojis",
]);

/** The declared policy, or null when this build does not know the tool. */
export function policyForTool(name: string): SlackMcpToolPolicy | null {
  if (typeof name !== "string") return null;
  return SLACK_MCP_TOOLS[name] ?? null;
}

/** Unknown or changed tools are writes, and writes need approval. */
export function isWriteTool(name: string): boolean {
  const policy = policyForTool(name);
  return policy === null || policy.mode === "write";
}

/** Tool names a DM-only run may use. */
export function knownToolNames(): string[] {
  return Object.keys(SLACK_MCP_TOOLS).sort();
}

// ---------------------------------------------------------------------------
// Argument inspection
// ---------------------------------------------------------------------------

const CHANNEL_ARG_KEYS = [
  "channel_id",
  "channel",
  "channel_ids",
  "conversation_id",
  "conversation",
  "cid",
] as const;

/** Slack conversation id shapes: C (channel), D (DM), G (private/MPIM). */
const CONVERSATION_ID = /^[CDG][A-Z0-9]{1,31}$/;
/** A Slack user id: reading DM history is allowed by passing one as channel_id. */
const USER_ID = /^[UW][A-Z0-9]{1,31}$/;
/** A permalink to a message in a conversation. */
const PERMALINK = /https?:\/\/[^\s/]+\/archives\/([A-Za-z0-9]+)\/p\d{6,20}/g;
/** A channel selector inside a query string. */
const QUERY_MODIFIER = /(^|\s)(in|with|channel|conversation):\s*\S/i;

export interface ExtractedTargets {
  /** Ids that look like conversations (C/D/G). */
  conversationIds: string[];
  /** True when an argument names a channel in a way that cannot be verified. */
  unverifiable: boolean;
  /** True when a query carries an `in:`/`with:` style selector. */
  modifier: boolean;
}

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 4) return;
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectStrings(entry, out, depth + 1);
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const entry of Object.values(value)) collectStrings(entry, out, depth + 1);
  }
}

/** Pull the conversation ids, selectors and links out of one tool's arguments. */
export function extractTargets(args: Record<string, unknown>): ExtractedTargets {
  const conversationIds = new Set<string>();
  let unverifiable = false;
  let modifier = false;

  for (const key of CHANNEL_ARG_KEYS) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const entry of values) {
      if (typeof entry !== "string") {
        unverifiable = true;
        continue;
      }
      const trimmed = entry.trim();
      if (trimmed.length === 0) {
        unverifiable = true;
        continue;
      }
      if (CONVERSATION_ID.test(trimmed)) {
        conversationIds.add(trimmed);
      } else if (USER_ID.test(trimmed)) {
        // A user id as the "channel" is DM history: private.
        conversationIds.add(trimmed);
      } else {
        // `#general`, `general`, `@someone`: a name we cannot verify here.
        unverifiable = true;
      }
    }
  }

  const strings: string[] = [];
  collectStrings(args, strings);
  for (const text of strings) {
    for (const match of text.matchAll(PERMALINK)) {
      const id = match[1];
      if (typeof id === "string" && CONVERSATION_ID.test(id)) conversationIds.add(id);
      else unverifiable = true;
    }
    if (QUERY_MODIFIER.test(text)) modifier = true;
  }

  return {
    conversationIds: [...conversationIds],
    unverifiable,
    modifier,
  };
}

/** True when the id can only ever name a private conversation. */
export function looksPrivate(id: string): boolean {
  return id.startsWith("D") || id.startsWith("G") || USER_ID.test(id);
}

export type ChannelKindHint = "public" | "private" | "mpim" | "im";

export type ReadDecision = { allowed: true } | { allowed: false; reason: string };

const DM_ONLY =
  "Private Slack content (DMs, group DMs, private channels, files and canvases) is only available in your 1:1 DM with me.";

/**
 * Decide one read call. `facts` must resolve a conversation id to its kind
 * through Slack; a throw or null is a denial (fail closed).
 */
export async function checkReadAllowed(input: {
  tool: string;
  args: Record<string, unknown>;
  /** True when this run is in the requester's own DM with the bot. */
  inRequesterDm: boolean;
  facts: (channelId: string) => Promise<ChannelKindHint | null>;
}): Promise<ReadDecision> {
  const policy = policyForTool(input.tool);
  if (policy === null) {
    return {
      allowed: false,
      reason: `"${input.tool}" is not a Slack tool this bot recognises, so it is treated as a write and needs your approval.`,
    };
  }
  if (policy.mode !== "read") {
    return { allowed: false, reason: "That tool is a write and needs the requester's approval." };
  }

  if (policy.scope === "private-only") {
    return input.inRequesterDm ? { allowed: true } : { allowed: false, reason: DM_ONLY };
  }

  const targets = extractTargets(input.args);
  if (targets.modifier && !input.inRequesterDm) {
    return {
      allowed: false,
      reason:
        "A search with a channel selector (in:/with:) can reach private conversations, so it is only available in your DM with me.",
    };
  }
  if (policy.scope === "public-safe") return { allowed: true };

  if (targets.unverifiable) {
    return {
      allowed: false,
      reason:
        "I couldn't tell which conversation this reads (a name or a link I cannot verify), so I won't read it here.",
    };
  }

  if (targets.conversationIds.length === 0) {
    return {
      allowed: false,
      reason:
        "This tool needs a conversation id, and I couldn't find one I can verify as public, so I won't run it here.",
    };
  }

  for (const id of targets.conversationIds) {
    if (looksPrivate(id)) {
      return { allowed: false, reason: DM_ONLY };
    }
    let kind: ChannelKindHint | null;
    try {
      kind = await input.facts(id);
    } catch {
      kind = null;
    }
    if (kind === null) {
      return {
        allowed: false,
        reason: `I couldn't verify that ${id} is a public channel, so I won't read it here.`,
      };
    }
    if (kind !== "public" && !input.inRequesterDm) {
      return {
        allowed: false,
        reason: `${id} is not a public channel, so I can only read it from your DM with me.`,
      };
    }
  }

  return { allowed: true };
}
