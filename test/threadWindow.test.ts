import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import type { SlackThreadMessage } from "../src/threadContext.ts";
import { THREAD_KEEP_NEWEST, threadWindow } from "../src/threadWindow.ts";

function message(index: number): SlackThreadMessage {
  return { ts: `1700000000.${String(index).padStart(6, "0")}`, user: "U1", text: `m${index}` };
}

test("threadWindow: a short thread is returned whole", () => {
  const pages = [[message(0), message(1), message(2)]];
  assert.deepEqual(
    threadWindow(pages).map((entry) => entry.text),
    ["m0", "m1", "m2"],
  );
});

test("threadWindow: a long thread keeps its first message and the newest replies", () => {
  // 320 replies: two full pages plus a partial third, the shape that used to
  // hand back a stale middle section.
  const all = Array.from({ length: 320 }, (_, index) => message(index));
  const pages = [all.slice(0, 200), all.slice(200, 300), all.slice(300)];

  const window = threadWindow(pages, 50);

  assert.equal(window.length, 51);
  assert.equal(window[0]?.text, "m0", "the thread's opening message is kept");
  assert.equal(window.at(-1)?.text, "m319", "the newest reply is kept");
  assert.equal(window[1]?.text, "m270", "the window is the newest 50");
  assert.ok(!window.some((entry) => entry.text === "m150"), "the stale middle is gone");
});

test("threadWindow: the default window size applies", () => {
  const all = Array.from({ length: THREAD_KEEP_NEWEST * 4 }, (_, index) => message(index));
  const window = threadWindow([all]);
  assert.equal(window.length, THREAD_KEEP_NEWEST + 1);
  assert.equal(window[0]?.text, "m0");
});

test("threadWindow: a repeated parent message is not duplicated", () => {
  const all = Array.from({ length: 60 }, (_, index) => message(index));
  // Some responses repeat the parent inside the reply list.
  const repeated = [all[0], ...all] as SlackThreadMessage[];
  const window = threadWindow([repeated], 100);

  assert.equal(window.length, 60, "the duplicate parent is dropped");
  assert.equal(window[0]?.text, "m0");
  assert.equal(window[1]?.text, "m1");
  assert.equal(new Set(window.map((entry) => entry.ts)).size, window.length);
});

test("threadWindow: no messages is an empty window", () => {
  assert.deepEqual(threadWindow([]), []);
  assert.deepEqual(threadWindow([[]]), []);
});

test("threadWindow: a keep of zero leaves only the opening message", () => {
  const window = threadWindow([[message(0), message(1), message(2)]], 0);
  assert.deepEqual(
    window.map((entry) => entry.text),
    ["m0"],
  );
});

// ---------------------------------------------------------------------------
// Tail fetching (shared by thread context and read_thread)
// ---------------------------------------------------------------------------

import {
  fetchThreadWindow,
  formatSlackTs,
  parseSlackTs,
  type FetchReplies,
} from "../src/threadWindow.ts";

/** A Slack-like replies API: earliest first, with cursor/has_more. */
function fakeReplies(
  all: SlackThreadMessage[],
  options: { pageLimit?: number } = {},
): { fetchReplies: FetchReplies; calls: Array<Record<string, unknown>> } {
  const calls: Array<Record<string, unknown>> = [];
  const parent = all[0] as SlackThreadMessage;
  const pageLimit = options.pageLimit ?? 200;

  const fetchReplies: FetchReplies = async (request) => {
    calls.push(request as Record<string, unknown>);
    const oldest = request.oldest === undefined ? null : parseSlackTs(request.oldest);
    const latest = request.latest === undefined ? null : parseSlackTs(request.latest);
    const inclusive = request.inclusive === true;
    const limit = Math.min(request.limit ?? 100, pageLimit);

    const replies = all.filter((message, index) => {
      if (index === 0) return false;
      const ts = parseSlackTs(message.ts ?? "");
      if (ts === null) return false;
      if (oldest !== null) {
        if (inclusive ? ts < oldest : ts <= oldest) return false;
      }
      if (latest !== null) {
        if (inclusive ? ts > latest : ts >= latest) return false;
      }
      return true;
    });

    const returned = replies.slice(0, limit);
    const hasMore = replies.length > returned.length;
    return {
      ok: true,
      messages: [parent, ...returned],
      has_more: hasMore,
      response_metadata: hasMore ? { next_cursor: "next" } : {},
    };
  };

  return { fetchReplies, calls };
}

function threadMessages(count: number, stepMicros = 17_000_000): SlackThreadMessage[] {
  const base = 1_700_000_000 * 1_000_000;
  return Array.from({ length: count }, (_, index) => ({
    ts: formatSlackTs(base + index * stepMicros),
    user: "U1",
    text: `m${index}`,
  }));
}

test("fetchThreadWindow: a thread beyond the old 4000 message cap still reaches the real tail", async () => {
  const all = threadMessages(5_001);
  const { fetchReplies, calls } = fakeReplies(all);
  const result = await fetchThreadWindow({
    channel: "C1",
    threadTs: all[0]!.ts!,
    keepNewest: 50,
    fetchReplies,
  });

  assert.equal(result.complete, true);
  assert.equal(result.messages.length, 51);
  assert.equal(result.messages[0]?.text, "m0", "opening message is kept");
  assert.equal(result.messages.at(-1)?.text, "m5000", "the truly newest reply is kept");
  assert.equal(result.messages[1]?.text, "m4951", "newest 50 replies are kept");
  assert.ok(!result.messages.some((message) => message.text === "m2000"));
  assert.ok(calls.length <= 32, `bounded calls: ${calls.length}`);
  // Time pagination, not a 20-page forward scan.
  assert.ok(calls.some((request) => typeof request.oldest === "string"));
});

test("fetchThreadWindow: a short thread is one page and marked complete", async () => {
  const all = threadMessages(10);
  const { fetchReplies, calls } = fakeReplies(all);
  const result = await fetchThreadWindow({
    channel: "C1",
    threadTs: all[0]!.ts!,
    keepNewest: 5,
    fetchReplies,
  });

  assert.equal(result.complete, true);
  assert.equal(result.total, 10);
  assert.equal(result.messages.length, 6);
  assert.equal(result.messages[0]?.text, "m0");
  assert.equal(result.messages.at(-1)?.text, "m9");
  assert.equal(calls.length, 1);
});

test("fetchThreadWindow: a small page cap (unlisted app limit) still collects the tail", async () => {
  const all = threadMessages(300, 1_000_000);
  const { fetchReplies, calls } = fakeReplies(all, { pageLimit: 15 });
  // The real parent carries latest_reply; include it here too.
  const withParent = all.map((message, index) =>
    index === 0 ? { ...message, latest_reply: all.at(-1)?.ts } : message,
  );
  const fake = fakeReplies(withParent, { pageLimit: 15 });
  const result = await fetchThreadWindow({
    channel: "C1",
    threadTs: all[0]!.ts!,
    keepNewest: 50,
    fetchReplies: fake.fetchReplies,
    maxProbes: 32,
  });

  assert.equal(result.complete, true);
  assert.equal(result.messages.at(-1)?.text, "m299");
  assert.equal(result.messages[1]?.text, "m250");
  assert.ok(fake.calls.length <= 32, `calls ${fake.calls.length}`);
  assert.ok(calls.length === 0);
});

test("fetchThreadWindow: exhausting the probe budget labels the result incomplete", async () => {
  const all = threadMessages(5_001);
  const { fetchReplies } = fakeReplies(all);
  const result = await fetchThreadWindow({
    channel: "C1",
    threadTs: all[0]!.ts!,
    keepNewest: 50,
    fetchReplies,
    maxProbes: 2,
  });

  assert.equal(result.complete, false);
  assert.equal(result.messages[0]?.text, "m0");
  assert.ok(result.messages.length <= 51);
});
