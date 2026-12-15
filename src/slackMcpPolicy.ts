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
 *  - **Public search is allow-listed by tokenizer, not by pattern.** Only
 *    `from:`, `before:`, `after:`, `on:`, `during:` and `has:` may appear as
 *    modifiers outside the DM; anything else (`in:`, `with:`, `to:`, `is:`, an
 *    invented one) is refused however it is quoted, bracketed, negated or
 *    cased, and every separate filter argument is checked the same way.
 *  - **Returned results are re-checked.** A search result whose channel type or
 *    id shows it is not public is dropped, and one that cannot be determined is
 *    dropped as well, so nothing private is relayed into a channel.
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
  slack_read_list_comments: READ("private-only"),
  slack_read_user_profile: READ("private-only"),
  slack_list_channel_members: READ("channel"),
  slack_list_user_channels: READ("private-only"),
  slack_list_todos: READ("private-only"),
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

/**
 * Tools that run Slack's Real-time Search API (data that must not be stored).
 *
 * Checked against Slack's docs, not assumed:
 *
 *  - `slack_search_public`, `slack_search_public_and_private` and
 *    `slack_search_channels` search messages/files/channels through
 *    `assistant.search.context`, which the Real-time Search API page says must
 *    not be stored or copied.
 *  - `slack_search_users` is **also** the Real-time Search API: the RTS page
 *    documents `content_types: ["users"]` on the same `assistant.search.context`
 *    call (its "user and channel discovery" pattern) and lists
 *    `search:read.users` in the RTS scope table.
 *  - `slack_search_emojis` is **not**: it lists the workspace's custom emoji
 *    through `emoji:read` (`emoji.list`), returns no messages, files, channels
 *    or people, and is not part of the Real-time Search API. It therefore does
 *    not force a session to be dropped (see `runService`).
 */
export const SLACK_SEARCH_TOOLS: ReadonlySet<string> = new Set([
  "slack_search_public",
  "slack_search_public_and_private",
  "slack_search_channels",
  "slack_search_users",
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

/**
 * Search modifiers that only *narrow* a search inside the workspace's public
 * data. `from` names an author, the rest are dates and "has" flags.
 *
 * Everything else (`in`, `with`, `to`, `is`, `channel`, `conversation`, any
 * invention) can name a conversation or a membership and therefore select
 * private data, so it is refused outside the requester's DM.
 */
export const SAFE_SEARCH_MODIFIERS: ReadonlySet<string> = new Set([
  "from",
  "before",
  "after",
  "on",
  "during",
  "has",
]);

/**
 * The tokenizer behind that rule.
 *
 * A modifier is a word directly followed by a colon. Slack search accepts them
 * quoted (`"in:#x"`), bracketed (`(in:#x)`, `[in:#x]`), negated (`-in:#x`,
 * `NOT in:#x`) and in any case (`IN:#x`), so the pattern accepts any of those
 * shapes: a word boundary that is a start-of-string, whitespace or one of the
 * punctuation characters Slack treats as a token separator.
 *
 * A URL scheme (`https:`) is not a modifier: a colon followed by `//` is
 * skipped. Nothing else is special-cased, so an unknown modifier shaped any
 * other way still ends up in this list and is refused.
 */
const MODIFIER_TOKEN = /(^|[\s"'`(\[{}<*_~!+,;|\\-])([A-Za-z][A-Za-z0-9_]*)\s*:/g;

/** Every search modifier found in a query, lowercased, in order. */
export function searchModifiers(query: string): string[] {
  const found: string[] = [];
  if (typeof query !== "string" || query.length === 0) return found;
  for (const match of query.matchAll(MODIFIER_TOKEN)) {
    const word = match[2];
    if (typeof word !== "string") continue;
    const after = query.slice((match.index ?? 0) + match[0].length);
    if (after.startsWith("//")) continue;
    found.push(word.toLowerCase());
  }
  return found;
}

/**
 * Arguments a public search may carry outside the DM. Everything a search can
 * use to *select* conversations, users or private content is absent on purpose:
 * `channel_types` and `content_types` are here only because their values are
 * checked against a public-only list.
 */
const SAFE_SEARCH_ARGS: ReadonlySet<string> = new Set([
  "query",
  "after",
  "before",
  "on",
  "during",
  "has",
  "from",
  "sort",
  "sort_dir",
  "limit",
  "cursor",
  "page",
  "per_page",
  "include_context_messages",
  "response_format",
  "content_types",
  "channel_types",
]);
const SAFE_CONTENT_TYPES: ReadonlySet<string> = new Set(["messages", "files"]);
const SAFE_CHANNEL_TYPES: ReadonlySet<string> = new Set(["public_channel", "public"]);

/** Argument keys are matched case-insensitively, exactly like the policy does. */
function normalizedArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    const normalized = key.trim().toLowerCase();
    if (normalized.length === 0) continue;
    if (!Object.prototype.hasOwnProperty.call(out, normalized)) out[normalized] = value;
  }
  return out;
}

/** One string, or every string inside a (shallow) array. */
function stringValues(value: unknown): string[] | null {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const entry of value) {
      if (typeof entry !== "string") return null;
      out.push(entry);
    }
    return out;
  }
  return null;
}

/**
 * The public-search rule for one tool's arguments, outside the requester's DM.
 * Returns the refusal reason, or null when the arguments only reach public data.
 */
export function checkPublicSearchArgs(args: Record<string, unknown>): string | null {
  const normalized = normalizedArgs(args);
  for (const [key, value] of Object.entries(normalized)) {
    if (key === "query") {
      if (typeof value !== "string") {
        return "A Slack search without a text query cannot be checked for private filters, so I won't run it here.";
      }
      for (const modifier of searchModifiers(value)) {
        if (SAFE_SEARCH_MODIFIERS.has(modifier)) continue;
        return `A Slack search with the \`${modifier}:\` filter can reach private conversations, so it is only available in your DM with me. I only allow ${[...SAFE_SEARCH_MODIFIERS].map((name) => `${name}:`).join(", ")} here.`;
      }
      continue;
    }
    if (!SAFE_SEARCH_ARGS.has(key)) {
      return `\`${key}\` is a Slack search filter this bot cannot verify selects only public content, so it is only available in your DM with me.`;
    }
    if (key === "content_types") {
      const values = stringValues(value);
      if (values === null || values.length === 0) {
        return "The `content_types` filter could not be read, so I won't run this search here.";
      }
      for (const entry of values) {
        if (!SAFE_CONTENT_TYPES.has(entry.trim().toLowerCase())) {
          return "Outside your DM I only search public messages and files, so `content_types` may only be messages or files here.";
        }
      }
      continue;
    }
    if (key === "channel_types") {
      const values = stringValues(value);
      if (values === null || values.length === 0) {
        return "The `channel_types` filter could not be read, so I won't run this search here.";
      }
      for (const entry of values) {
        if (!SAFE_CHANNEL_TYPES.has(entry.trim().toLowerCase())) {
          return "Outside your DM I only search public channels, so `channel_types` may only be `public_channel` here.";
        }
      }
    }
  }
  return null;
}

export interface ExtractedTargets {
  /** Ids that look like conversations (C/D/G). */
  conversationIds: string[];
  /** True when an argument names a channel in a way that cannot be verified. */
  unverifiable: boolean;
  /** True when a query carries a modifier that is not on the safe list. */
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
  const normalized = normalizedArgs(args);
  const conversationIds = new Set<string>();
  let unverifiable = false;
  let modifier = false;

  for (const key of CHANNEL_ARG_KEYS) {
    const value = normalized[key];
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
    for (const name of searchModifiers(text)) {
      if (!SAFE_SEARCH_MODIFIERS.has(name)) modifier = true;
    }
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
  if (!input.inRequesterDm && (targets.modifier || policy.scope === "public-safe")) {
    const problem = checkPublicSearchArgs(input.args);
    if (problem !== null) return { allowed: false, reason: problem };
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
      // Reading a DM or group DM by id is private content. In the requester's
      // own DM with the bot that is exactly where private content belongs; in a
      // channel it can never be shown.
      if (input.inRequesterDm) continue;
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

// ---------------------------------------------------------------------------
// Returned search results
// ---------------------------------------------------------------------------

export interface FilteredSearchResults {
  /** The results that survived, in the same shape (JSON or text). */
  text: string;
  /** How many individual results were dropped. */
  dropped: number;
  kept: number;
  /** True when nothing could be verified, so the caller must withhold everything. */
  withheldAll: boolean;
}

const RESULT_ID_FIELDS = [
  "channel_id",
  "channelid",
  "conversation_id",
  "conversationid",
  "channel",
] as const;
const RESULT_TYPE_FIELDS = ["channel_type", "channeltype", "conversation_type"] as const;
const PRIVATE_TYPES: ReadonlySet<string> = new Set([
  "private_channel",
  "private",
  "mpim",
  "im",
  "dm",
  "group",
  "group_dm",
  "multiparty",
]);
const PUBLIC_TYPES: ReadonlySet<string> = new Set(["public_channel", "public"]);
/** An id that appears inside free text (a permalink, a mention, an id field). */
const ID_IN_TEXT = /(?<![A-Za-z0-9])([CDGUW][A-Z0-9]{1,31})(?![A-Za-z0-9])/g;

type Verdict = "public" | "private" | "unknown";

/**
 * Filter the results of a search made outside the requester's DM so nothing
 * from a private conversation is shown there.
 *
 * The rule, per result: a public channel type or a channel id Slack confirms is
 * public is kept; a private type or a DM/group-DM id is dropped; anything that
 * cannot be determined is dropped too. When nothing at all can be verified the
 * whole result is withheld (`withheldAll`) rather than guessed at.
 *
 * Both shapes are handled: Slack's tools usually return JSON (per-result
 * `channel_id` / `channel_type`), and a Markdown rendering is filtered line by
 * line using the ids it contains.
 */
export async function filterPublicSearchResults(input: {
  text: string;
  facts: (channelId: string) => Promise<ChannelKindHint | null>;
}): Promise<FilteredSearchResults> {
  const cache = new Map<string, Verdict>();

  const kindOfId = async (id: string): Promise<Verdict> => {
    const cached = cache.get(id);
    if (cached !== undefined) return cached;
    let verdict: Verdict;
    if (id.startsWith("D") || id.startsWith("G") || id.startsWith("U") || id.startsWith("W")) {
      verdict = "private";
    } else if (!id.startsWith("C")) {
      verdict = "unknown";
    } else {
      try {
        const kind = await input.facts(id);
        verdict = kind === "public" ? "public" : "unknown";
      } catch {
        verdict = "unknown";
      }
    }
    cache.set(id, verdict);
    return verdict;
  };

  const verdictOfEntry = async (entry: Record<string, unknown>): Promise<Verdict> => {
    for (const field of RESULT_TYPE_FIELDS) {
      const value = entry[field];
      if (typeof value !== "string") continue;
      const normalized = value.trim().toLowerCase();
      if (PUBLIC_TYPES.has(normalized)) return "public";
      if (PRIVATE_TYPES.has(normalized)) return "private";
      return "unknown";
    }
    for (const field of RESULT_ID_FIELDS) {
      const value = entry[field];
      const match =
        typeof value === "string" ? /^([CDGUW][A-Z0-9]{1,31})$/.exec(value.trim()) : null;
      if (match?.[1] !== undefined) return kindOfId(match[1]);
    }
    return "unknown";
  };

  const isEntry = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

  // 1. JSON: filter every array of result objects, keep everything else.
  let parsed: unknown;
  let isJson = false;
  if (input.text.trim().startsWith("{") || input.text.trim().startsWith("[")) {
    try {
      parsed = JSON.parse(input.text);
      isJson = true;
    } catch {
      isJson = false;
    }
  }

  if (isJson) {
    let dropped = 0;
    let kept = 0;
    const walk = async (value: unknown, depth: number): Promise<unknown> => {
      if (depth > 12) return value;
      if (Array.isArray(value)) {
        const objects = value.filter(isEntry);
        if (objects.length === 0) {
          const out: unknown[] = [];
          for (const entry of value) out.push(await walk(entry, depth + 1));
          return out;
        }
        const out: unknown[] = [];
        for (const entry of value) {
          if (!isEntry(entry)) {
            out.push(await walk(entry, depth + 1));
            continue;
          }
          const verdict = await verdictOfEntry(entry);
          if (verdict === "public") {
            kept += 1;
            out.push(await walk(entry, depth + 1));
          } else {
            dropped += 1;
          }
        }
        return out;
      }
      if (isEntry(value)) {
        const out: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(value)) {
          out[key] = await walk(entry, depth + 1);
        }
        return out;
      }
      return value;
    };

    const filtered = await walk(parsed, 0);
    if (dropped + kept === 0) {
      // Valid JSON but no results at all (an empty search): nothing to withhold.
      return { text: input.text, dropped: 0, kept: 0, withheldAll: false };
    }
    return {
      text: JSON.stringify(filtered),
      dropped,
      kept,
      withheldAll: kept === 0,
    };
  }

  // 2. Text/Markdown: keep only lines whose channel ids are all public.
  const lines = input.text.split("\n");
  const keptLines: string[] = [];
  let dropped = 0;
  let kept = 0;
  for (const line of lines) {
    if (line.trim().length === 0) {
      keptLines.push(line);
      continue;
    }
    const ids = [...line.matchAll(ID_IN_TEXT)].map((match) => match[1] as string);
    if (ids.length === 0) {
      dropped += 1;
      continue;
    }
    let isPublic = true;
    for (const id of ids) {
      if ((await kindOfId(id)) !== "public") {
        isPublic = false;
        break;
      }
    }
    if (isPublic) {
      kept += 1;
      keptLines.push(line);
    } else {
      dropped += 1;
    }
  }

  return {
    text: keptLines.join("\n").trim(),
    dropped,
    kept,
    withheldAll: kept === 0 && dropped > 0,
  };
}
