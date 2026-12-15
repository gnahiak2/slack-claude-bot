/**
 * Slack lookups behind the in-process Slack tools.
 *
 * The tool handlers run inside the privileged bot and use the bot token, so
 * this module is deliberately small, cached per run and bounded: every paged
 * call has a page cap, every tool result has a size cap, and a 429 is retried a
 * couple of times instead of turning into a failure the model might try to work
 * around.
 *
 * Nothing here returns email addresses, phone numbers, private file URLs or
 * tokens.
 */

import type { WebClient } from "@slack/web-api";

import { isWorkspaceAdmin as isAdminUser } from "./channelPolicy.js";
import type { AccessLookup, ChannelFacts, ChannelKind } from "./slackAccess.js";
import { MAX_MESSAGE_CHARS, truncateText } from "./slackText.js";

/** One page of a Slack cursor pagination. */
export interface SlackPage<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * conversations.members is no longer used for membership checks: a large
 * channel exceeds any bounded member page cap and fails closed. Instead we ask
 * users.conversations for one user's conversations (`user=<id>`), which Slack
 * bounds by that user's conversation count and supports with a bot token for
 * shared conversations (public membership is browsable; private/MPIM/IM only
 * where the bot shares membership, which the access rules require anyway).
 */
/** Page cap for per-user conversation listings: 20 × 200 = 4000 entries. */
export const USER_CONVERSATIONS_MAX_PAGES = 20;
/** Conversations listed by list_channels (2 pages of 200). */
export const CONVERSATIONS_PAGE_LIMIT = 200;
export const CONVERSATIONS_MAX_PAGES = 2;

/**
 * Follow a cursor until it ends or `maxPages` is reached. `complete` says
 * whether every page was seen; a partial listing is never treated as proof of
 * absence by the access rules.
 */
export async function collectPages<T>(
  fetchPage: (cursor: string | null) => Promise<SlackPage<T>>,
  maxPages: number,
): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  let cursor: string | null = null;

  for (let page = 0; page < Math.max(1, maxPages); page += 1) {
    const result = await fetchPage(cursor);
    items.push(...result.items);
    cursor = result.nextCursor;
    if (!cursor) return { items, complete: true };
  }

  return { items, complete: false };
}

/**
 * Search every page for a match, stopping at the first hit. A miss on an
 * incomplete walk is `{ found: false, complete: false }`: the caller must fail
 * closed instead of assuming the member is absent.
 */
export async function findInPages<T>(
  fetchPage: (cursor: string | null) => Promise<SlackPage<T>>,
  match: (item: T) => boolean,
  maxPages: number,
): Promise<{ found: boolean; complete: boolean }> {
  let cursor: string | null = null;

  for (let page = 0; page < Math.max(1, maxPages); page += 1) {
    const result = await fetchPage(cursor);
    if (result.items.some(match)) return { found: true, complete: true };
    cursor = result.nextCursor;
    if (!cursor) return { found: false, complete: true };
  }

  return { found: false, complete: false };
}

/** True when the error is Slack's rate-limit response, with its delay. */
export function retryAfterMs(error: unknown): number | null {
  const candidate = error as { code?: unknown; retryAfter?: unknown } | null;
  if (!candidate) return null;
  const code = typeof candidate.code === "string" ? candidate.code : "";
  if (code !== "slack_webapi_rate_limited_error") return null;
  const seconds = Number(candidate.retryAfter);
  if (!Number.isFinite(seconds) || seconds < 0) return 1000;
  // A tool call has a deadline; never sleep longer than two seconds here. The
  // WebClient's own retry policy covers the rest.
  return Math.min(seconds * 1000, 2000);
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });

/**
 * Run one Slack call, retrying a 429 with Slack's `retry_after`. Non-429 errors
 * propagate: the caller turns them into a denial or a tool error.
 */
export async function callWithRetry<T>(
  call: () => Promise<T>,
  options: {
    attempts?: number;
    signal?: AbortSignal;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 2);
  const sleep = options.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      const delay = retryAfterMs(error);
      if (delay === null || attempt >= attempts) throw error;
      if (options.signal?.aborted) throw error;
      await sleep(delay);
      if (options.signal?.aborted) throw error;
    }
  }
}

function kindFromInfo(channel: {
  is_im?: boolean;
  is_mpim?: boolean;
  is_private?: boolean;
}): ChannelKind {
  if (channel.is_im === true) return "im";
  if (channel.is_mpim === true) return "mpim";
  if (channel.is_private === true) return "private";
  return "public";
}

interface ChannelInfoLike {
  id?: string;
  name?: string;
  is_im?: boolean;
  is_mpim?: boolean;
  is_private?: boolean;
  is_member?: boolean;
}

/** A conversation as list_channels shows it. */
export interface ToolConversation {
  id: string;
  name: string;
  kind: ChannelKind;
  /** True for the conversation the run is happening in. */
  current: boolean;
}

interface BotIdentity {
  teamId: string | null;
  enterpriseId: string | null;
}

interface UserInfoLike {
  is_restricted?: boolean;
  is_ultra_restricted?: boolean;
  is_stranger?: boolean;
  team_id?: string;
  enterprise_user?: { enterprise_id?: string };
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * Whether this account is external to the bot's organisation.
 *
 * Restricted/ultra-restricted accounts and Slack Connect strangers are guests.
 * A user whose `team_id` differs from the bot's team is also a guest, unless
 * both sides belong to the same Enterprise Grid organisation (`enterprise_id`
 * matches), where users from another workspace in the same org are ordinary
 * members. Anything that cannot be established is treated as a guest, so the
 * stricter membership rule applies instead of failing open.
 */
export function isExternalAccount(
  user: UserInfoLike,
  bot: BotIdentity,
): boolean {
  if (
    user.is_restricted === true ||
    user.is_ultra_restricted === true ||
    user.is_stranger === true
  ) {
    return true;
  }

  const userTeam = nonEmpty(user.team_id);
  const botTeam = nonEmpty(bot.teamId);
  const userEnterprise = nonEmpty(user.enterprise_user?.enterprise_id);
  const botEnterprise = nonEmpty(bot.enterpriseId);

  if (userTeam !== null && botTeam !== null && userTeam === botTeam) {
    return false;
  }

  if (userEnterprise !== null && botEnterprise !== null) {
    // Same Enterprise Grid org: another workspace in the same org is not an
    // external Slack Connect guest. A different enterprise is.
    return userEnterprise !== botEnterprise;
  }

  if (userTeam !== null && botTeam !== null) {
    return userTeam !== botTeam;
  }

  // Team and enterprise are both unknown on at least one side: fail closed.
  return true;
}

/**
 * The Slack-backed `AccessLookup`: conversations.info, users.conversations
 * (with the user parameter, bounded pages) and users.info, each cached for the
 * lifetime of one run.
 */
export class SlackAccessLookup implements AccessLookup {
  private readonly factsCache = new Map<string, Promise<ChannelFacts>>();
  private readonly memberCache = new Map<string, boolean | null>();
  private readonly guestCache = new Map<string, boolean | null>();
  private readonly adminCache = new Map<string, boolean | null>();
  private readonly signal?: AbortSignal;
  private readonly explicitTeamId: string | null;
  private readonly explicitEnterpriseId: string | null;
  private readonly hasEnterpriseOption: boolean;
  private identityPromise: Promise<BotIdentity> | null = null;

  constructor(
    private readonly client: WebClient,
    options: {
      signal?: AbortSignal;
      /** Bot workspace id (auth.test team_id), when already known. */
      teamId?: string;
      /** Bot Enterprise Grid org id (auth.test enterprise_id), when known. */
      enterpriseId?: string;
    } = {},
  ) {
    this.signal = options.signal;
    this.explicitTeamId = nonEmpty(options.teamId);
    this.explicitEnterpriseId = nonEmpty(options.enterpriseId);
    this.hasEnterpriseOption = options.enterpriseId !== undefined;
  }

  /** A new lookup with empty caches, for re-checking access after approval. */
  fresh(): SlackAccessLookup {
    return new SlackAccessLookup(this.client, {
      ...(this.signal ? { signal: this.signal } : {}),
      ...(this.explicitTeamId !== null ? { teamId: this.explicitTeamId } : {}),
      ...(this.explicitEnterpriseId !== null
        ? { enterpriseId: this.explicitEnterpriseId }
        : {}),
    });
  }

  private botIdentity(): Promise<BotIdentity> {
    if (this.identityPromise) return this.identityPromise;

    if (
      this.explicitTeamId !== null &&
      (this.hasEnterpriseOption || this.explicitEnterpriseId !== null)
    ) {
      this.identityPromise = Promise.resolve({
        teamId: this.explicitTeamId,
        enterpriseId: this.explicitEnterpriseId,
      });
      return this.identityPromise;
    }

    if (this.explicitTeamId !== null || this.explicitEnterpriseId !== null) {
      // One half was supplied: ask Slack for the missing Grid id, but keep the
      // explicit value if the call fails.
      this.identityPromise = callWithRetry(() => this.client.auth.test(), {
        signal: this.signal,
      })
        .then((response) => ({
          teamId:
            this.explicitTeamId ??
            nonEmpty((response as { team_id?: unknown }).team_id),
          enterpriseId:
            this.explicitEnterpriseId ??
            nonEmpty((response as { enterprise_id?: unknown }).enterprise_id),
        }))
        .catch(() => ({
          teamId: this.explicitTeamId,
          enterpriseId: this.explicitEnterpriseId,
        }));
      return this.identityPromise;
    }

    // No identity was handed in: ask Slack once per lookup. A failure leaves
    // both ids unknown, which makes isExternalAccount fail closed (guest).
    this.identityPromise = callWithRetry(() => this.client.auth.test(), {
      signal: this.signal,
    })
      .then((response) => ({
        teamId: nonEmpty((response as { team_id?: unknown }).team_id),
        enterpriseId: nonEmpty(
          (response as { enterprise_id?: unknown }).enterprise_id,
        ),
      }))
      .catch(() => ({ teamId: null, enterpriseId: null }));
    return this.identityPromise;
  }

  facts(channel: string): Promise<ChannelFacts> {
    const cached = this.factsCache.get(channel);
    if (cached) return cached;

    const pending = callWithRetry(
      () => this.client.conversations.info({ channel }),
      { signal: this.signal },
    ).then((response) => {
      const info = (response as { channel?: ChannelInfoLike }).channel;
      if (!info || typeof info.id !== "string") {
        throw new Error("conversations.info returned no channel");
      }
      return {
        kind: kindFromInfo(info),
        botIsMember: info.is_member === true,
        ...(typeof info.name === "string" && info.name.length > 0
          ? { name: info.name }
          : {}),
      };
    });

    // A failed lookup must not be cached: a rate-limited or temporary failure
    // has to be re-asked on the next attempt (a scheduled run retries and then
    // skips the slot). In-flight callers still share the one promise.
    pending.catch(() => {
      if (this.factsCache.get(channel) === pending) this.factsCache.delete(channel);
    });
    this.factsCache.set(channel, pending);
    return pending;
  }

  async isMember(channel: string, userId: string): Promise<boolean | null> {
    const key = `${channel}:${userId}`;
    if (this.memberCache.has(key)) return this.memberCache.get(key) ?? null;

    let result: { found: boolean; complete: boolean };
    try {
      result = await findInPages(
        (cursor) =>
          callWithRetry(
            () =>
              this.client.users.conversations({
                user: userId,
                types: "public_channel,private_channel,mpim,im",
                exclude_archived: true,
                limit: CONVERSATIONS_PAGE_LIMIT,
                ...(cursor ? { cursor } : {}),
              }),
            { signal: this.signal },
          ).then((response) => {
            const channels = (response as { channels?: unknown }).channels;
            return {
              items: Array.isArray(channels)
                ? (channels as ChannelInfoLike[])
                    .map((entry) => entry.id)
                    .filter((id): id is string => typeof id === "string")
                : [],
              nextCursor:
                (response as { response_metadata?: { next_cursor?: string } })
                  .response_metadata?.next_cursor || null,
            };
          }),
        (conversationId) => conversationId === channel,
        USER_CONVERSATIONS_MAX_PAGES,
      );
    } catch {
      this.memberCache.set(key, null);
      return null;
    }

    // A hit is proof; a miss only counts when every page was read.
    const value = result.found ? true : result.complete ? false : null;
    this.memberCache.set(key, value);
    return value;
  }

  async isWorkspaceAdmin(userId: string): Promise<boolean | null> {
    if (this.adminCache.has(userId)) return this.adminCache.get(userId) ?? null;
    try {
      const response = await callWithRetry(
        () => this.client.users.info({ user: userId }),
        { signal: this.signal },
      );
      const user = (response as { user?: Record<string, unknown> }).user;
      if (!user) throw new Error("users.info returned no user");
      const admin = isAdminUser(user as Parameters<typeof isAdminUser>[0]);
      this.adminCache.set(userId, admin);
      return admin;
    } catch {
      this.adminCache.set(userId, null);
      return null;
    }
  }

  async isGuest(userId: string): Promise<boolean | null> {
    if (this.guestCache.has(userId)) return this.guestCache.get(userId) ?? null;

    try {
      const response = await callWithRetry(
        () => this.client.users.info({ user: userId }),
        { signal: this.signal },
      );
      const user = (response as { user?: UserInfoLike }).user;
      if (!user) throw new Error("users.info returned no user");
      const guest = isExternalAccount(user, await this.botIdentity());
      this.guestCache.set(userId, guest);
      return guest;
    } catch {
      this.guestCache.set(userId, null);
      return null;
    }
  }

  /** Every conversation the bot is in, for list_channels. Bounded. */
  async conversations(): Promise<{ items: ToolConversation[]; complete: boolean }> {
    const { items, complete } = await collectPages(
      (cursor) =>
        callWithRetry(
          () =>
            this.client.users.conversations({
              types: "public_channel,private_channel,mpim,im",
              exclude_archived: true,
              limit: CONVERSATIONS_PAGE_LIMIT,
              ...(cursor ? { cursor } : {}),
            }),
          { signal: this.signal },
        ).then((response) => {
          const channels = (response as { channels?: unknown }).channels;
          return {
            items: Array.isArray(channels) ? (channels as ChannelInfoLike[]) : [],
            nextCursor:
              (response as { response_metadata?: { next_cursor?: string } })
                .response_metadata?.next_cursor || null,
          };
        }),
      CONVERSATIONS_MAX_PAGES,
    );

    return {
      items: items
        .filter((channel) => typeof channel.id === "string")
        .map((channel) => ({
          id: channel.id as string,
          name: channel.name ?? channel.id ?? "conversation",
          kind: kindFromInfo(channel),
          current: false,
        })),
      complete,
    };
  }
}

/** A Slack message as a tool returns it. No URLs, no tokens. */
export interface ToolMessage {
  ts: string;
  user: string;
  text: string;
  files?: string[];
}

interface RawMessage {
  ts?: unknown;
  user?: unknown;
  bot_id?: unknown;
  subtype?: unknown;
  text?: unknown;
  files?: unknown;
}

/**
 * Map raw Slack messages to the tool's shape. Edits, joins and other subtypes
 * are dropped (they are noise, not conversation); `file_share` is kept because
 * it carries the attachment list.
 */
export function mapMessages(raw: unknown[]): ToolMessage[] {
  const messages: ToolMessage[] = [];

  for (const entry of raw) {
    const message = entry as RawMessage;
    if (typeof message.ts !== "string") continue;
    if (message.subtype !== undefined && message.subtype !== "file_share") continue;

    const text = typeof message.text === "string" ? message.text : "";
    const files = Array.isArray(message.files)
      ? message.files
          .map((file) =>
            file && typeof file === "object"
              ? String(
                  (file as { name?: unknown; title?: unknown }).name ??
                    (file as { title?: unknown }).title ??
                    "file",
                )
              : "file",
          )
          .slice(0, 10)
      : [];

    messages.push({
      ts: message.ts,
      user:
        typeof message.user === "string"
          ? message.user
          : typeof message.bot_id === "string"
            ? `bot:${message.bot_id}`
            : "unknown",
      text: truncateText(text, MAX_MESSAGE_CHARS),
      ...(files.length > 0 ? { files } : {}),
    });
  }

  return messages;
}

/** A Slack user as get_user returns them: display name, title, timezone only. */
export interface ToolUser {
  id: string;
  display_name: string;
  title: string;
  timezone: string;
  timezone_label: string;
}

export async function getUserSummary(
  client: WebClient,
  userId: string,
  signal?: AbortSignal,
): Promise<ToolUser> {
  const response = await callWithRetry(() => client.users.info({ user: userId }), {
    signal,
  });
  const user = (response as {
    user?: {
      id?: string;
      name?: string;
      tz?: string;
      tz_label?: string;
      profile?: {
        display_name?: string;
        real_name?: string;
        title?: string;
      };
    };
  }).user;

  if (!user || typeof user.id !== "string") {
    throw new Error("users.info returned no user");
  }

  const profile = user.profile ?? {};
  return {
    id: user.id,
    display_name:
      (profile.display_name || profile.real_name || user.name || "").trim() || user.id,
    title: (profile.title ?? "").trim(),
    timezone: (user.tz ?? "").trim(),
    timezone_label: (user.tz_label ?? "").trim(),
  };
}
