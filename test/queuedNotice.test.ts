import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import { ApprovalRegistry } from "../src/approvals.ts";
import {
  CAPACITY_QUEUED_NOTICE_TEXT,
  QUEUED_NOTICE_TEXT,
  QueuedNoticeTracker,
} from "../src/queuedNotice.ts";

test("queued notice: posted once per pending approval episode, then again after it settles", async () => {
  const approvals = new ApprovalRegistry({ idFactory: () => "q1" });
  const posted: string[] = [];
  const tracker = new QueuedNoticeTracker({
    approvals,
    post: (_channel, _threadTs, text) => {
      posted.push(text);
    },
  });
  tracker.start();

  const signal = new AbortController().signal;
  const first = approvals.create({
    userId: "U1",
    channel: "C1",
    threadTs: "1.0",
    signal,
  });

  assert.equal(await tracker.notifyQueued("C1", "1.0"), true);
  assert.equal(await tracker.notifyQueued("C1", "1.0"), false, "only once");
  assert.deepEqual(posted, [QUEUED_NOTICE_TEXT]);
  assert.equal(await tracker.notifyQueued("C2", "1.0"), false, "no approval in another thread");

  approvals.decide("q1", "U1", "approve");
  await first.outcome;

  const second = approvals.create({
    userId: "U1",
    channel: "C1",
    threadTs: "1.0",
    signal,
  });
  assert.equal(await tracker.notifyQueued("C1", "1.0"), true, "a new episode notifies again");
  assert.equal(posted.length, 2);
  approvals.decide("q1", "U1", "cancel");
  await second.outcome;
  tracker.stop();
});

test("queued notice: the capacity notice is posted once per thread, not per message", async () => {
  const posts: Array<{ channel: string; threadTs: string; text: string }> = [];
  const tracker = new QueuedNoticeTracker({
    approvals: new ApprovalRegistry(),
    post: (channel, threadTs, text) => {
      posts.push({ channel, threadTs, text });
    },
  });
  tracker.start();
  try {
    assert.equal(await tracker.notifyCapacity("C1", "1.0"), true);
    assert.equal(await tracker.notifyCapacity("C1", "1.0"), false, "only one notice");
    assert.equal(await tracker.notifyCapacity("C1", "2.0"), true, "another thread is separate");
    assert.equal(posts.length, 2);
    assert.equal(posts[0]!.text, CAPACITY_QUEUED_NOTICE_TEXT);
    assert.match(posts[0]!.text, /slot/i);
    tracker.clearCapacity("C1", "1.0");
    assert.equal(await tracker.notifyCapacity("C1", "1.0"), true, "a new episode notifies again");
  } finally {
    tracker.stop();
  }
});
