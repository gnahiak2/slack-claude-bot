import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  APPROVAL_TIMEOUT_MS,
  APPROVE_ACTION_ID,
  APPROVAL_BODY_MAX_BLOCKS,
  APPROVAL_BODY_LIMIT,
  ApprovalBodyTooLongError,
  ApprovalRegistry,
  CANCEL_ACTION_ID,
  approvalBlocks,
  approvalBodyFits,
  approvalFallbackText,
  approvalResultText,
} from "../src/approvals.ts";

function request(
  registry: ApprovalRegistry,
  overrides: { userId?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): { id: string; outcome: ReturnType<ApprovalRegistry["create"]>["outcome"] } {
  return registry.create({
    userId: overrides.userId ?? "U1",
    channel: "C1",
    threadTs: "1.2",
    ...(overrides.timeoutMs === undefined ? {} : { timeoutMs: overrides.timeoutMs }),
    ...(overrides.signal ? { signal: overrides.signal } : {}),
  });
}

test("approvals: the requester approves, once", async () => {
  const registry = new ApprovalRegistry({ idFactory: () => "a1" });
  const { id, outcome } = request(registry);

  assert.equal(registry.size, 1);
  assert.equal(registry.decide(id, "U1", "approve"), "approved");
  assert.deepEqual(await outcome, { status: "approved" });

  // Single use: a second click is not a second action.
  assert.equal(registry.decide(id, "U1", "approve"), "duplicate");
  assert.equal(registry.decide(id, "U1", "cancel"), "duplicate");
  assert.equal(registry.size, 0);
});

test("approvals: somebody else's click does nothing", async () => {
  const registry = new ApprovalRegistry({ idFactory: () => "a2" });
  const { id, outcome } = request(registry);

  assert.equal(registry.decide(id, "U2", "approve"), "not-yours");
  assert.equal(registry.size, 1, "the request is still waiting for its owner");

  assert.equal(registry.decide(id, "U1", "cancel"), "denied");
  assert.deepEqual(await outcome, { status: "denied", by: "requester" });
});

test("approvals: an unknown id is unknown", () => {
  const registry = new ApprovalRegistry();
  assert.equal(registry.decide("nope", "U1", "approve"), "unknown");
});

test("approvals: an unanswered request expires as a denial", async () => {
  const registry = new ApprovalRegistry({ idFactory: () => "a3" });
  const { id, outcome } = request(registry, { timeoutMs: 10 });

  assert.deepEqual(await outcome, { status: "denied", by: "timeout" });
  assert.equal(registry.size, 0);
  assert.equal(registry.decide(id, "U1", "approve"), "duplicate");
});

test("approvals: aborting the run denies a pending request", async () => {
  const registry = new ApprovalRegistry({ idFactory: () => "a4" });
  const controller = new AbortController();
  const { outcome } = request(registry, { signal: controller.signal });

  controller.abort();
  assert.deepEqual(await outcome, { status: "denied", by: "abort" });
  assert.equal(registry.size, 0);
});

test("approvals: an already-aborted run never waits", async () => {
  const registry = new ApprovalRegistry({ idFactory: () => "a5" });
  const controller = new AbortController();
  controller.abort();

  const { outcome } = request(registry, { signal: controller.signal });
  assert.deepEqual(await outcome, { status: "denied", by: "abort" });
});

test("approvals: denyAllFor only touches that user's requests", async () => {
  const ids = ["b1", "b2", "b3"];
  const registry = new ApprovalRegistry({
    idFactory: () => ids.shift() ?? "b9",
  });
  const first = request(registry, { userId: "U1" });
  const second = request(registry, { userId: "U2" });

  assert.equal(registry.denyAllFor("U1"), 1);
  assert.deepEqual(await first.outcome, { status: "denied", by: "abort" });
  assert.equal(registry.size, 1);

  assert.equal(registry.decide(second.id, "U2", "approve"), "approved");
  assert.deepEqual(await second.outcome, { status: "approved" });
});

test("approvals: the default timeout is five minutes", () => {
  assert.equal(APPROVAL_TIMEOUT_MS, 5 * 60 * 1000);
});

test("approvals: the card shows the destination and the exact body as plain text", () => {
  const view = {
    id: "an-id",
    requesterId: "U1",
    title: "Post this message",
    destination: "#general (C1)",
    body: "<!channel> hello\n\n_Sent by Claude for <@U1>_",
    note: "Broadcast mentions were turned into plain text.",
  };

  const blocks = approvalBlocks(view);
  const json = JSON.stringify(blocks);

  // The body is plain_text, so a mention in it can never ping anyone.
  assert.ok(blocks.some((block) => block.type === "section" && block.text?.type === "plain_text"));
  assert.ok(json.includes("#general (C1)"));
  assert.ok(json.includes("<@U1>"));
  assert.ok(json.includes("Broadcast mentions"));

  const actions = blocks.find((block) => block.type === "actions");
  assert.ok(actions && actions.type === "actions");
  const elements = actions.elements as Array<{
    action_id: string;
    value: string;
  }>;
  assert.deepEqual(
    elements.map((element) => element.action_id),
    [APPROVE_ACTION_ID, CANCEL_ACTION_ID],
  );
  assert.deepEqual(
    elements.map((element) => element.value),
    ["an-id", "an-id"],
  );

  assert.match(approvalFallbackText(view), /Post this message/);
  assert.match(approvalFallbackText(view), /#general/);
});

test("approvals: the settled card says what happened", () => {
  assert.match(approvalResultText({ status: "approved" }), /Approved/);
  assert.match(approvalResultText({ status: "denied", by: "requester" }), /Cancelled/);
  assert.match(approvalResultText({ status: "denied", by: "timeout" }), /Expired/);
  assert.match(approvalResultText({ status: "denied", by: "abort" }), /run stopped/);
});

test("approvals: a long body is split into visible plain_text blocks, never truncated", () => {
  const body = Array.from({ length: 7_000 }, (_, index) => String.fromCharCode(97 + (index % 26))).join("");
  const view = {
    id: "long",
    requesterId: "U1",
    title: "Post this message",
    destination: "#general (C1)",
    body,
  };
  const blocks = approvalBlocks(view);
  const plain = blocks.filter(
    (block): block is Extract<(typeof blocks)[number], { type: "section" }> =>
      block.type === "section" && block.text?.type === "plain_text",
  );
  assert.ok(plain.length > 1, "the body spans several blocks");
  assert.equal(plain.map((block) => block.text.text).join(""), body, "every character is visible");
  assert.ok(plain.every((block) => block.text.text.length <= APPROVAL_BODY_LIMIT));
  assert.doesNotMatch(JSON.stringify(blocks), /only the first part is previewed/);
});

test("approvals: content too large for one card is refused, not hidden", () => {
  const tooLong = "x".repeat(APPROVAL_BODY_LIMIT * APPROVAL_BODY_MAX_BLOCKS + 1);
  assert.equal(approvalBodyFits(tooLong), false);
  assert.throws(
    () =>
      approvalBlocks({
        id: "too-long",
        requesterId: "U1",
        title: "Post this message",
        destination: "#general (C1)",
        body: tooLong,
      }),
    ApprovalBodyTooLongError,
  );
  assert.equal(approvalBodyFits("fits"), true);
});
