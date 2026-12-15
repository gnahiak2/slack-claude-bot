/**
 * Keeping the useful part of a long Slack thread.
 *
 * `conversations.replies` pages *forward* (oldest first) when `oldest` is used,
 * and a cursor loop is both limited (the old code stopped after 20 × 200 = 4000
 * replies) and can drop a reply at page boundaries. What a reader (and the
 * model) actually needs is the message that started the thread plus the most
 * recent replies.
 *
 * Time pagination is the tool Slack documents for reaching the tail:
 * `oldest` / `latest` bound the messages returned, and the parent message
 * carries `latest_reply` (the newest reply's timestamp). We start from that
 * anchor, widen the window until it holds enough replies (or proves the whole
 * thread fits), and binary-search the boundary when a window is too large. The
 * search is capped; if the cap is hit the result is returned with
 * `complete: false` so callers can label it incomplete instead of pretending
 * they have the newest messages.
 *
 * Pure helpers (`threadWindow`) stay synchronous so the paging shape is tested
 * without Slack.
 */

import type { WebClient } from "@slack/web-api";

import { callWithRetry } from "./slackApi.js";
import type { SlackThreadMessage } from "./threadContext.js";

/** Replies requested per page. */
export const THREAD_PAGE_LIMIT = 200;
/** Pages followed before giving up on the very end of the thread. */
export const THREAD_PAGE_MAX = 20;
/** Newest messages kept, on top of the thread's first message. */
export const THREAD_KEEP_NEWEST = 50;
/** Upper bound on Slack calls used to find the tail of a very long thread. */
export const THREAD_TAIL_PROBE_MAX = 32;

/** A reply as Slack returns it, with the parent metadata we rely on. */
export interface ReplyMessage extends SlackThreadMessage {
  reply_count?: number;
  latest_reply?: string;
}

export interface RepliesRequest {
  channel: string;
  ts: string;
  limit?: number;
  oldest?: string;
  latest?: string;
  inclusive?: boolean;
  cursor?: string;
}

export interface RepliesResponseLike {
  messages?: unknown;
  has_more?: boolean;
  response_metadata?: { next_cursor?: string };
}

export type FetchReplies = (request: RepliesRequest) => Promise<RepliesResponseLike>;

export interface FetchThreadOptions {
  channel: string;
  threadTs: string;
  /** How many newest replies to keep (default THREAD_KEEP_NEWEST). */
  keepNewest?: number;
  /** Inject a fake for tests. */
  fetchReplies?: FetchReplies;
  /** Slack client, used when fetchReplies is not supplied. */
  client?: WebClient;
  signal?: AbortSignal;
  /** Maximum Slack calls spent finding the tail (bounded). */
  maxProbes?: number;
  /** Injectable clock for the tail anchor when latest_reply is absent. */
  now?: () => number;
}

export interface ThreadFetchResult {
  /** The thread's first message plus the truly newest replies, oldest first. */
  messages: SlackThreadMessage[];
  /** False when the probe budget ran out before the real tail was reached. */
  complete: boolean;
  /** Total messages in the thread (first included), when Slack told us. */
  total: number | null;
}

const MICROS_PER_SECOND = 1_000_000;
const INITIAL_WINDOW_MICROS = 60 * MICROS_PER_SECOND;

/** `1700000000.000100` -> integer microseconds, or null. */
export function parseSlackTs(ts: string): number | null {
  const match = /^(\d{1,12})(?:\.(\d{1,9}))?$/.exec(ts);
  if (!match) return null;
  const seconds = Number(match[1]);
  if (!Number.isSafeInteger(seconds)) return null;
  const fraction = (match[2] ?? "").padEnd(6, "0").slice(0, 6);
  const micros = seconds * MICROS_PER_SECOND + Number(fraction || "0");
  return Number.isSafeInteger(micros) ? micros : null;
}

/** Integer microseconds -> `1700000000.000100`. */
export function formatSlackTs(micros: number): string {
  const whole = Math.floor(micros / MICROS_PER_SECOND);
  const fraction = Math.max(0, Math.floor(micros % MICROS_PER_SECOND));
  return `${whole}.${String(fraction).padStart(6, "0")}`;
}

function tsOf(message: SlackThreadMessage): string | null {
  return typeof message.ts === "string" && message.ts.length > 0 ? message.ts : null;
}

function asMessages(raw: unknown): SlackThreadMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is SlackThreadMessage =>
      entry !== null && typeof entry === "object" && typeof (entry as SlackThreadMessage).ts === "string",
  );
}

/** Sort oldest first and drop duplicates by ts. */
function normalize(messages: SlackThreadMessage[]): SlackThreadMessage[] {
  const byTs = new Map<string, SlackThreadMessage>();
  const unkeyed: SlackThreadMessage[] = [];
  for (const message of messages) {
    const ts = tsOf(message);
    if (ts === null) unkeyed.push(message);
    else if (!byTs.has(ts)) byTs.set(ts, message);
  }
  const keyed = [...byTs.entries()].sort(([a], [b]) => Number(a) - Number(b)).map(([, m]) => m);
  return [...keyed, ...unkeyed];
}

/** Build the window from the pages that were fetched, in order. */
export function threadWindow(
  pages: ReadonlyArray<ReadonlyArray<SlackThreadMessage>>,
  keepNewest: number = THREAD_KEEP_NEWEST,
): SlackThreadMessage[] {
  const first = pages[0]?.[0];
  if (!first) return [];

  const newest: SlackThreadMessage[] = [];
  for (const page of pages) {
    for (const message of page) newest.push(message);
  }

  const keep = Math.max(0, Math.trunc(keepNewest));
  const window = keep === 0 ? [] : newest.slice(-keep);

  // Slack repeats the thread's parent inside the reply list on some responses,
  // so duplicates are dropped by ts. A message without a ts is simply kept.
  const seen = new Set<string>();
  if (typeof first.ts === "string" && first.ts.length > 0) seen.add(first.ts);

  const result: SlackThreadMessage[] = [first];
  for (const message of window) {
    if (typeof message.ts === "string" && message.ts.length > 0) {
      if (seen.has(message.ts)) continue;
      seen.add(message.ts);
    }
    result.push(message);
  }

  return result;
}

/** Compose the final window from a parent and already-sorted replies. */
function composeWindow(
  parent: SlackThreadMessage | undefined,
  replies: SlackThreadMessage[],
  keepNewest: number,
): SlackThreadMessage[] {
  const keep = Math.max(0, Math.trunc(keepNewest));
  const parentTs = parent ? tsOf(parent) : null;
  const clean = normalize(replies).filter(
    (message) => (parentTs === null ? true : tsOf(message) !== parentTs),
  );
  const kept = keep === 0 ? [] : clean.slice(-keep);
  return parent ? [parent, ...kept] : kept;
}

/** Default fetcher backed by the Slack WebClient. */
export function slackRepliesFetcher(
  client: WebClient,
  signal?: AbortSignal,
): FetchReplies {
  return (request) =>
    callWithRetry(
      () =>
        client.conversations.replies(request as Parameters<WebClient["conversations"]["replies"]>[0]),
      { signal },
    ) as Promise<RepliesResponseLike>;
}

interface Probe {
  /** Replies in the requested window, sorted oldest first, parent excluded. */
  replies: SlackThreadMessage[];
  hasMore: boolean;
}

/**
 * Fetch a thread as its opening message plus the truly newest replies.
 *
 * Shared by the pre-run thread context and the `read_thread` Slack tool.
 */
export async function fetchThreadWindow(
  options: FetchThreadOptions,
): Promise<ThreadFetchResult> {
  const keepNewest = Math.max(0, Math.trunc(options.keepNewest ?? THREAD_KEEP_NEWEST));
  const fetchReplies =
    options.fetchReplies ??
    (options.client ? slackRepliesFetcher(options.client, options.signal) : null);
  if (!fetchReplies) throw new Error("fetchThreadWindow needs a client or fetchReplies");

  const maxProbes = Math.max(1, options.maxProbes ?? THREAD_TAIL_PROBE_MAX);
  let calls = 0;

  const call = async (request: RepliesRequest): Promise<RepliesResponseLike> => {
    calls += 1;
    return fetchReplies(request);
  };

  const parentTsMicros = parseSlackTs(options.threadTs);

  // First call: from the thread parent to now. For ordinary threads this is
  // the entire thread in one page, so no tail search is needed at all.
  const firstResponse = await call({
    channel: options.channel,
    ts: options.threadTs,
    limit: THREAD_PAGE_LIMIT,
    ...(parentTsMicros === null
      ? {}
      : { oldest: formatSlackTs(parentTsMicros), inclusive: true }),
  });
  const firstRaw = asMessages(firstResponse.messages);
  const parent = firstRaw[0];
  const parentTs = parent ? tsOf(parent) : null;
  const parentRecord = parent as ReplyMessage | undefined;
  const parentReplyCount =
    typeof parentRecord?.reply_count === "number" &&
    Number.isFinite(parentRecord.reply_count) &&
    parentRecord.reply_count >= 0
      ? parentRecord.reply_count
      : null;
  const totalFromParent = parentReplyCount === null ? null : parentReplyCount + 1;

  const repliesOf = (raw: SlackThreadMessage[]): SlackThreadMessage[] =>
    normalize(raw).filter((message) => {
      const ts = tsOf(message);
      return ts !== null && ts !== parentTs;
    });

  const hasMoreOf = (response: RepliesResponseLike): boolean =>
    response.has_more === true ||
    (response.response_metadata?.next_cursor ?? "").length > 0;

  const firstReplies = repliesOf(firstRaw);
  const firstHasMore = hasMoreOf(firstResponse);

  if (!firstHasMore) {
    // We saw every reply (or there are none). The whole thread fits.
    const messages = composeWindow(parent, firstReplies, keepNewest);
    return {
      messages,
      complete: true,
      total: totalFromParent ?? (parent ? firstReplies.length + 1 : firstReplies.length),
    };
  }

  // The thread has more replies than one page. Find the newest window using
  // time pagination (`oldest`/`latest`), anchored to the newest reply.
  const anchorCandidate =
    parentRecord && typeof parentRecord.latest_reply === "string"
      ? parseSlackTs(parentRecord.latest_reply)
      : null;
  const anchor =
    anchorCandidate ??
    Math.floor((options.now ?? Date.now)() * 1000); // ms -> microseconds
  // `latest` is exclusive unless `inclusive` is true; step one microsecond
  // past the newest known reply so probe pages never drop that last message.
  const anchorEnd = anchor + 1;
  const earliest = parentTsMicros ?? (parentTs === null ? 0 : parseSlackTs(parentTs) ?? 0);

  const probe = async (oldestMicros: number): Promise<Probe> => {
    const response = await call({
      channel: options.channel,
      ts: options.threadTs,
      limit: THREAD_PAGE_LIMIT,
      oldest: formatSlackTs(oldestMicros),
      latest: formatSlackTs(anchorEnd),
      inclusive: true,
    });
    return {
      replies: repliesOf(asMessages(response.messages)),
      hasMore: hasMoreOf(response),
    };
  };

  const finishTail = (
    windowReplies: SlackThreadMessage[],
    complete: boolean,
    totalOverride?: number | null,
  ): ThreadFetchResult => ({
    messages: composeWindow(parent, windowReplies, keepNewest),
    complete,
    total: totalOverride ?? totalFromParent,
  });

  const search: {
    lowerHasMore: number | null;
    upperNoMore: number | null;
    bestNoMore: { at: number; probe: Probe } | null;
  } = { lowerHasMore: null, upperNoMore: anchorEnd, bestNoMore: null };

  const consider = (at: number, result: Probe): ThreadFetchResult | null => {
    if (result.hasMore) {
      search.lowerHasMore = at;
      return null;
    }
    search.upperNoMore = at;
    if (
      search.bestNoMore === null ||
      result.replies.length > search.bestNoMore.probe.replies.length
    ) {
      search.bestNoMore = { at, probe: result };
    }
    if (result.replies.length >= keepNewest) {
      // The window reaches the newest reply and fits in one response: we have
      // the true tail.
      return finishTail(result.replies, true);
    }
    return null;
  };

  // Widen from the tail until the window is large enough to be truncated by
  // Slack (hasMore) or contains the whole tail. When Slack gave us
  // `latest_reply` we can start at the tail; without it, jump straight to the
  // binary search over the whole thread range.
  if (anchorCandidate !== null) {
    let duration = INITIAL_WINDOW_MICROS;
    let cursorAt = Math.max(earliest, anchor - duration);
    while (calls < maxProbes) {
      const result = await probe(cursorAt);
      const done = consider(cursorAt, result);
      if (done) return done;

      if (result.hasMore) break; // bracketed: [cursorAt hasMore, upperNoMore noMore]

      if (cursorAt <= earliest) {
        // Reached the thread's start with room to spare: this is the whole
        // thread, even though the first page was reported truncated.
        return finishTail(
          result.replies,
          true,
          parent ? result.replies.length + 1 : result.replies.length,
        );
      }

      duration *= 2;
      cursorAt = Math.max(earliest, anchor - duration);
    }
  } else {
    // The first page already proved there are more replies after `earliest`.
    search.lowerHasMore = earliest;
  }

  // Binary-search the boundary between "too many replies" (hasMore) and "all
  // replies in the window" (noMore). The first noMore window with enough
  // replies is the tail. Keep a few calls in reserve for the forward-page
  // fallback when Slack's page cap is smaller than keepNewest.
  const fallbackReserve = 6;
  const binaryBudget = Math.max(1, maxProbes - fallbackReserve);
  while (
    calls < binaryBudget &&
    search.lowerHasMore !== null &&
    search.upperNoMore !== null &&
    search.upperNoMore - search.lowerHasMore > 1
  ) {
    const mid = Math.floor((search.lowerHasMore + search.upperNoMore) / 2);
    if (mid <= search.lowerHasMore || mid >= search.upperNoMore) break;
    const result = await probe(mid);
    const done = consider(mid, result);
    if (done) return done;
  }

  // If Slack's page cap is smaller than keepNewest, a noMore window may still
  // have fewer than keepNewest replies. Forward-page from the nearest hasMore
  // boundary (bounded) to collect them all, or from the thread start when the
  // probe budget never even bracketed the tail.
  // Timestamp to start collecting the newest replies from. When Slack's page
  // cap is below keepNewest, the nearest noMore window is smaller than the
  // requested window; estimate an earlier boundary from its density.
  let fallbackStart = search.lowerHasMore ?? earliest;
  const best = search.bestNoMore;
  if (best !== null && best.probe.replies.length > 0 && best.probe.replies.length < keepNewest) {
    const count = best.probe.replies.length;
    const span = Math.max(1, anchorEnd - best.at);
    const need = keepNewest - count;
    const extra = Math.ceil((need / count) * span * 1.2);
    fallbackStart = Math.max(earliest, best.at - extra);
  }

  let attempts = 0;
  while (calls < maxProbes && attempts < 3) {
    attempts += 1;
    const collected: SlackThreadMessage[] = [];
    const seen = new Set<string>();
    let oldest = fallbackStart;
    let pages = 0;
    let reachedEnd = false;

    while (pages < THREAD_PAGE_MAX && calls < maxProbes) {
      const response = await call({
        channel: options.channel,
        ts: options.threadTs,
        limit: THREAD_PAGE_LIMIT,
        oldest: formatSlackTs(oldest),
        latest: formatSlackTs(anchorEnd),
        inclusive: pages === 0,
      });
      pages += 1;
      const batch = repliesOf(asMessages(response.messages));
      for (const message of batch) {
        const ts = tsOf(message);
        if (ts === null || seen.has(ts)) continue;
        seen.add(ts);
        collected.push(message);
        const micros = parseSlackTs(ts);
        if (micros !== null && micros + 1 > oldest) oldest = micros + 1;
      }
      if (!hasMoreOf(response)) {
        reachedEnd = true;
        break;
      }
      if (batch.length === 0) break;
    }

    if (reachedEnd) {
      if (collected.length >= keepNewest || fallbackStart <= earliest || best === null) {
        const messages = composeWindow(parent, collected, keepNewest);
        return {
          messages,
          complete: true,
          total: totalFromParent ?? (parent ? collected.length + 1 : collected.length),
        };
      }

      // Still short of keepNewest: widen the estimate using the observed
      // density and try once more while budget remains.
      if (collected.length === 0) break;
      const span = Math.max(1, anchorEnd - fallbackStart);
      const extra = Math.ceil(((keepNewest - collected.length) / collected.length) * span * 1.5);
      const nextStart = Math.max(earliest, fallbackStart - extra);
      if (nextStart >= fallbackStart) break;
      fallbackStart = nextStart;
      continue;
    }
    break;
  }

  if (best !== null) {
    // We reached the newest replies, but could not collect a full window.
    // Returning the tail is useful; mark incomplete unless it is the whole
    // thread (which the first page already ruled out).
    return finishTail(best.probe.replies, best.probe.replies.length >= keepNewest);
  }

  // Nothing better than the first page: return the first message plus what we
  // have, explicitly labelled incomplete.
  return {
    messages: composeWindow(parent, firstReplies.slice(-keepNewest), keepNewest),
    complete: false,
    total: totalFromParent,
  };
}
