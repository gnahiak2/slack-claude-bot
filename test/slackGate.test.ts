import "./keepAlive.js";
/**
 * `ALLOWED_SLACK_USER_IDS` must cover every request type: slash commands,
 * actions, modal submissions, reactions and the Home tab. Logout and disconnect
 * stay available to everyone, so a removed user can still delete their
 * credential.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { HOME_DISCONNECT_ACTION_ID } from "../src/home.ts";
import {
  ALLOWLIST_DENIED_TEXT,
  allowRequest,
  createAllowedUserGate,
  isAllowlistExempt,
  requestUserId,
} from "../src/slackGate.ts";

const ALLOWED = new Set(["U1"]);

test("slack gate: every payload shape yields the Slack-supplied user id", () => {
  assert.equal(requestUserId({ user_id: "U1" }), "U1");
  assert.equal(requestUserId({ user: { id: "U2" } }), "U2");
  assert.equal(requestUserId({ event: { user: "U3" } }), "U3");
  assert.equal(requestUserId({ event: { type: "app_home_opened", user: "U4" } }), "U4");
  assert.equal(
    requestUserId({ type: "view_submission", user: { id: "U5" } }),
    "U5",
  );
  assert.equal(requestUserId({ event: {} }), null);
  assert.equal(requestUserId(null), null);
});

test("slack gate: an empty allow list allows everybody", () => {
  for (const body of [
    { user_id: "U9" },
    { user: { id: "U9" } },
    { event: { user: "U9" } },
  ]) {
    assert.equal(allowRequest({ body, allowedUsers: new Set() }).allowed, true);
  }
});

test("slack gate: commands, actions, views, reactions and Home are gated", () => {
  const cases: Array<[string, unknown]> = [
    ["slash command", { type: "slash_command", command: "/claude-model", user_id: "U9" }],
    ["action", { type: "block_actions", user: { id: "U9" }, actions: [{ action_id: "claude_home_reset" }] }],
    ["view submission", { type: "view_submission", user: { id: "U9" }, view: {} }],
    ["reaction", { type: "event_callback", event: { type: "reaction_added", user: "U9" } }],
    ["home opened", { type: "event_callback", event: { type: "app_home_opened", user: "U9" } }],
    ["message", { type: "event_callback", event: { type: "message", user: "U9" } }],
  ];
  for (const [label, body] of cases) {
    assert.equal(allowRequest({ body, allowedUsers: ALLOWED }).allowed, false, label);
    assert.equal(allowRequest({ body, allowedUsers: ALLOWED }).userId, "U9");
  }

  // The allowed user passes every shape.
  for (const [label, body] of cases) {
    const withAllowed = JSON.parse(JSON.stringify(body)) as unknown;
    const session = withAllowed as {
      user_id?: string;
      user?: { id?: string };
      event?: { user?: string };
    };
    if (session.user_id) session.user_id = "U1";
    if (session.user) session.user.id = "U1";
    if (session.event) session.event.user = "U1";
    assert.equal(allowRequest({ body: withAllowed, allowedUsers: ALLOWED }).allowed, true, label);
  }
});

test("slack gate: logout and disconnect remain available to everyone", () => {
  assert.equal(isAllowlistExempt({ command: "/claude-logout" }), true);
  assert.equal(
    isAllowlistExempt({ actions: [{ action_id: HOME_DISCONNECT_ACTION_ID }] }),
    true,
  );
  assert.equal(isAllowlistExempt({ command: "/claude-login" }), false);
  assert.equal(isAllowlistExempt({ actions: [{ action_id: "claude_home_reset" }] }), false);

  assert.equal(
    allowRequest({ body: { command: "/claude-logout", user_id: "U9" }, allowedUsers: ALLOWED })
      .allowed,
    true,
  );
  assert.equal(
    allowRequest({
      body: { type: "block_actions", user: { id: "U9" }, actions: [{ action_id: HOME_DISCONNECT_ACTION_ID }] },
      allowedUsers: ALLOWED,
    }).allowed,
    true,
  );
});

test("slack gate middleware: denies with an ephemeral reply, closes modals, drops events", async () => {
  const gate = createAllowedUserGate(ALLOWED);

  // A slash command from a disallowed user is acknowledged and refused.
  const acks: unknown[] = [];
  const responses: unknown[] = [];
  let nextCalled = 0;
  await gate({
    body: { type: "slash_command", command: "/claude-model", user_id: "U9" },
    ack: (response?: unknown) => {
      acks.push(response);
    },
    respond: (message: unknown) => {
      responses.push(message);
    },
    next: () => {
      nextCalled += 1;
    },
  });
  assert.equal(nextCalled, 0);
  assert.equal(acks.length, 1);
  assert.ok(
    responses.some(
      (message) =>
        (message as { text?: string }).text === ALLOWLIST_DENIED_TEXT,
    ),
  );

  // A modal submission is closed (response_action clear) instead of accepted.
  const viewAcks: unknown[] = [];
  await gate({
    body: { type: "view_submission", user: { id: "U9" }, view: {} },
    ack: (response?: unknown) => {
      viewAcks.push(response);
    },
    next: () => {
      nextCalled += 1;
    },
  });
  assert.deepEqual(viewAcks, [{ response_action: "clear" }]);
  assert.equal(nextCalled, 0);

  // An event gets no acknowledgement and no handler.
  await gate({
    body: { type: "event_callback", event: { type: "app_home_opened", user: "U9" } },
    next: () => {
      nextCalled += 1;
    },
  });
  assert.equal(nextCalled, 0);

  // The allowed user reaches the handler.
  await gate({
    body: { type: "slash_command", command: "/claude-model", user_id: "U1" },
    ack: () => undefined,
    next: () => {
      nextCalled += 1;
    },
  });
  assert.equal(nextCalled, 1);
});
