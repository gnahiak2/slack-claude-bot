/**
 * The access rules for the Slack tools, in one place.
 *
 * Tool handlers run inside the privileged bot, and the model chooses every
 * argument (a Slack message or a web page can steer it). The rules below are
 * therefore written to fail closed: anything that cannot be verified is a
 * denial, and every decision is a plain value so it can be unit-tested without
 * Slack.
 *
 * The rules, in full:
 *
 *  - The conversation the run itself is happening in is always allowed. Slack
 *    delivered the trigger from it, so the requester is demonstrably there.
 *  - Public channel: the bot must be a member. A guest requester must also be a
 *    member (verified with users.conversations for that user, not assumed).
 *  - Private channel or group DM: the requester must be a current member
 *    (users.conversations with the user parameter, bounded pages), *and* the run must be happening in
 *    that conversation or in the requester's own 1:1 DM with the bot. The
 *    second half is what stops private content from being copied into a public
 *    channel by a model that was talked into it.
 *  - 1:1 DM: only the current one. A DM with somebody else is never readable.
 *  - Posting additionally requires the requester to be a member of the target,
 *    even for a public channel.
 *
 * Identity is never taken from tool arguments: `TrustedRun` comes from the
 * Slack event that started the run.
 */

import { missingScopeMessage } from "./slackErrors.js";

/** Slack conversation id: permissive but bounded (never a channel name). */
export function isConversationId(value: string): boolean {
  return /^[A-Za-z0-9]{1,32}$/.test(value);
}

/** Slack user id: bounded, never a name or an email. */
export function isUserId(value: string): boolean {
  return /^[A-Za-z0-9_]{1,64}$/.test(value);
}

export type ChannelKind = "public" | "private" | "mpim" | "im";

/** What conversations.info says about a conversation, as the bot sees it. */
export interface ChannelFacts {
  kind: ChannelKind;
  /** `is_member` for the bot token: is the bot itself in this conversation? */
  botIsMember: boolean;
  /** Channel name, when Slack reported one. */
  name?: string;
}

/**
 * The Slack lookups the rules need. Injected so the rules stay pure; the real
 * implementation is in slackApi.ts, the tests pass fakes.
 *
 * Every method may throw: callers treat a throw as a denial.
 */
export interface AccessLookup {
  facts(channel: string): Promise<ChannelFacts>;
  /**
   * `null` when the membership of this user could not be determined. Uses
   * users.conversations with the user parameter (bounded pages of the user's
   * conversations), which works for channels with any number of members.
   */
  isMember(channel: string, userId: string): Promise<boolean | null>;
  /** `null` when the account kind could not be determined. */
  isGuest(userId: string): Promise<boolean | null>;
  /** Workspace admin/owner check (`null` when it could not be determined). */
  isWorkspaceAdmin?(userId: string): Promise<boolean | null>;
}

/** The trusted identity of one run, taken from the triggering Slack event. */
export interface TrustedRun {
  /** The Slack user who asked for this run. */
  userId: string;
  /** The conversation the run started in. */
  channel: string;
  /** Slack's `channel_type` for that conversation. */
  channelType: string;
}

export type AccessDecision =
  | { allowed: true; kind: ChannelKind }
  | { allowed: false; reason: string };

export interface AccessRequest {
  /** The conversation the tool wants to touch. */
  channel: string;
  /**
   * Require the requester to be a member even for a public channel. Always true
   * for posting.
   */
  requireMembership?: boolean;
}

function deny(reason: string): AccessDecision {
  return { allowed: false, reason };
}

/**
 * True when the run is happening in a 1:1 DM, i.e. the bot's conversation with
 * the requester. Slack DM channel ids start with `D`; `channel_type` is the
 * authoritative signal when Slack supplied it.
 */
export function runIsDm(run: TrustedRun): boolean {
  return run.channelType === "im" || run.channel.startsWith("D");
}

function kindForRun(run: TrustedRun): ChannelKind {
  if (run.channelType === "mpim") return "mpim";
  if (run.channelType === "group") return "private";
  if (run.channelType === "im") return "im";
  return run.channel.startsWith("D") ? "im" : "public";
}

function kindOfFacts(facts: ChannelFacts): ChannelKind {
  return facts.kind;
}

/**
 * The one access decision every Slack tool goes through.
 *
 * Returns `{ allowed: true, kind }` or `{ allowed: false, reason }`; never
 * throws, never returns "unknown".
 */
export async function checkChannelAccess(
  run: TrustedRun,
  request: AccessRequest,
  lookup: AccessLookup,
): Promise<AccessDecision> {
  const channel = request.channel.trim();

  if (!isConversationId(channel)) {
    return deny("That is not a Slack conversation id, so I won't touch it.");
  }

  // The conversation this run is happening in: Slack delivered the trigger
  // from it, so the requester is in it and the bot is in it.
  if (channel === run.channel) {
    return { allowed: true, kind: kindForRun(run) };
  }

  let facts: ChannelFacts;
  try {
    facts = await lookup.facts(channel);
  } catch (error) {
    return deny(
      missingScopeMessage(error) ??
        "I couldn't check that conversation, so I won't use it.",
    );
  }

  const kind = kindOfFacts(facts);

  if (kind === "im") {
    return deny("I can only read the DM this run is in.");
  }

  if (!facts.botIsMember) {
    return deny("I'm not in that conversation, so I can't use it.");
  }

  if (kind === "public") {
    let needsMember = request.requireMembership === true;

    if (!needsMember) {
      let guest: boolean | null;
      try {
        guest = await lookup.isGuest(run.userId);
      } catch (error) {
        const scope = missingScopeMessage(error);
        if (scope !== null) return deny(scope);
        guest = null;
      }
      if (guest === null) {
        return deny("I couldn't verify your account, so I won't read that channel.");
      }
      needsMember = guest;
    }

    if (needsMember) {
      const member = await memberResult(lookup, channel, run.userId);
      if (member.value !== true) {
        return deny(
          member.reason ??
            "You're not a member of that channel, so I won't use it on your behalf.",
        );
      }
    }

    return { allowed: true, kind };
  }

  // Private channel or group DM: membership is checked against the full member
  // list, and the run must be somewhere the requester already trusts.
  const member = await memberResult(lookup, channel, run.userId);
  if (member.value !== true) {
    return deny(
      member.reason ?? "You're not a member of that conversation, so I won't use it.",
    );
  }

  if (!runIsDm(run)) {
    return deny(
      "Private conversations can only be used from that conversation itself or from your DM with me.",
    );
  }

  return { allowed: true, kind };
}

/**
 * `isMember` where a thrown lookup is a denial, not an exception, and a
 * missing-scope failure keeps its operator-facing explanation.
 */
async function memberResult(
  lookup: AccessLookup,
  channel: string,
  userId: string,
): Promise<{ value: boolean | null; reason: string | null }> {
  try {
    return { value: await lookup.isMember(channel, userId), reason: null };
  } catch (error) {
    return { value: null, reason: missingScopeMessage(error) };
  }
}

/** The membership value only, for callers that just skip on failure. */
async function memberOrFalse(
  lookup: AccessLookup,
  channel: string,
  userId: string,
): Promise<boolean | null> {
  return (await memberResult(lookup, channel, userId)).value;
}

/** How many membership probes list_channels will make for one run. */
export const LIST_PROBE_LIMIT = 25;

/** One conversation exactly as the bot's own lister reported it. */
export interface ListableConversation {
  id: string;
  kind: ChannelKind;
}

/**
 * The listing rule: which conversations may even be *named* to the model.
 *
 * Same reasoning as `checkChannelAccess`, with one difference: the lister
 * (users.conversations) already guarantees the bot is in each of them, and
 * probing every member list would be a lot of API calls, so the scan is capped.
 * Anything not proven is left out, and `complete: false` says the list is
 * partial rather than empty.
 */
export async function filterListable(
  run: TrustedRun,
  conversations: readonly ListableConversation[],
  lookup: AccessLookup,
  options: { maxProbes?: number } = {},
): Promise<{ items: ListableConversation[]; complete: boolean }> {
  const maxProbes = Math.max(1, options.maxProbes ?? LIST_PROBE_LIMIT);
  const items: ListableConversation[] = [];

  let probes = 0;
  let complete = true;
  let guest: boolean | null | undefined;

  const guestKind = async (): Promise<boolean | null> => {
    if (guest === undefined) {
      try {
        guest = await lookup.isGuest(run.userId);
      } catch {
        guest = null;
      }
    }
    return guest;
  };

  for (const conversation of conversations) {
    if (!isConversationId(conversation.id)) continue;

    // The conversation this run is happening in is always allowed: Slack
    // delivered the trigger from it, even when it is a private channel.
    if (conversation.id === run.channel) {
      items.push(conversation);
      continue;
    }

    if (conversation.kind === "im") {
      // Only the DM this run is happening in: never somebody else's.
      if (conversation.id === run.channel) items.push(conversation);
      continue;
    }

    if (conversation.kind === "public") {
      const isGuest = await guestKind();
      if (isGuest === null) continue;
      if (isGuest) {
        if (probes >= maxProbes) {
          complete = false;
          break;
        }
        probes += 1;
        if ((await memberOrFalse(lookup, conversation.id, run.userId)) !== true) continue;
      }
      items.push(conversation);
      continue;
    }

    // Private channel or group DM: a member, and only from that conversation or
    // the requester's own DM. Otherwise even the name would leak.
    if (!runIsDm(run)) continue;
    if (probes >= maxProbes) {
      complete = false;
      break;
    }
    probes += 1;
    if ((await memberOrFalse(lookup, conversation.id, run.userId)) !== true) continue;
    items.push(conversation);
  }

  return { items, complete };
}
