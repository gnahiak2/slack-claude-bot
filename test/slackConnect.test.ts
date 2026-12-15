import "./keepAlive.js";
/**
 * The "Slack account" cards: Home section, `!slack` replies and the private
 * connect message. Every card is checked against the Block Kit limit validator.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { validateBlocks, validateHomeView } from "../src/blockLimits.ts";
import { homeView } from "../src/home.ts";
import { buildModelPolicy } from "../src/models.ts";
import {
  type SlackAccountState,
  slackAccountBlocks,
  slackCommandReply,
  slackConnectMessage,
  slackHelpLine,
  slackStatusLine,
} from "../src/slackConnect.ts";
import type { SlackTokenStatus } from "../src/slackUserTokens.ts";

const CONNECT_URL = "https://slack.com/oauth/v2_user/authorize?client_id=1.2&state=abc";

function disconnected(): SlackTokenStatus {
  return { state: "disconnected" };
}

function connected(overrides: Partial<Extract<SlackTokenStatus, { state: "connected" }>> = {}) {
  return {
    state: "connected" as const,
    scopes: ["search:read.public", "chat:write"],
    missingScopes: [],
    teamId: "T1",
    enterpriseId: null,
    connectedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: null,
    expiring: false,
    canRefresh: false,
    ...overrides,
  };
}

function homeState(slack: SlackAccountState) {
  return {
    userId: "U1",
    credential: { state: "not_connected" as const },
    model: {
      current: "claude-opus-5-5",
      usingDefault: true,
      policy: buildModelPolicy({}),
    },
    sessions: 0,
    allowed: new Set(["api" as const, "oauth" as const]),
    slack,
  };
}

test("slack cards: every Home state fits Block Kit and the Home view", () => {
  const states: SlackAccountState[] = [
    { enabled: false, status: disconnected() },
    { enabled: true, status: disconnected() },
    { enabled: true, status: { state: "unreadable" } },
    { enabled: true, status: connected() },
    {
      enabled: true,
      status: connected({ missingScopes: ["search:read.im", "chat:write"], expiring: true }),
    },
    {
      enabled: true,
      status: connected({
        missingScopes: Array.from({ length: 12 }, (_, index) => `search:read.${index}`),
      }),
    },
  ];

  for (const state of states) {
    const blocks = slackAccountBlocks(state);
    assert.deepEqual(validateBlocks(blocks), [], JSON.stringify(state.status));
    const view = { type: "home", blocks: homeView(homeState(state)) };
    assert.deepEqual(validateHomeView(view), []);
  }
});

test("slack cards: the feature being off adds nothing to the Home tab", () => {
  assert.deepEqual(slackAccountBlocks({ enabled: false, status: disconnected() }), []);
});

test("slack cards: disconnected offers Connect only, connected offers Reconnect", () => {
  const disconnectedBlocks = JSON.stringify(
    slackAccountBlocks({ enabled: true, status: disconnected() }),
  );
  assert.match(disconnectedBlocks, /Connect Slack/);
  assert.equal(disconnectedBlocks.includes("Disconnect"), false);

  const connectedBlocks = JSON.stringify(
    slackAccountBlocks({ enabled: true, status: connected() }),
  );
  assert.match(connectedBlocks, /Reconnect/);
  assert.match(connectedBlocks, /Disconnect/);
});

test("slack cards: missing scopes are named without being hidden", () => {
  const blocks = JSON.stringify(
    slackAccountBlocks({
      enabled: true,
      status: connected({ missingScopes: ["search:read.im", "chat:write"] }),
    }),
  );
  assert.match(blocks, /search:read\.im/);
  assert.match(blocks, /Missing 2 scope/);
});

test("slack cards: the connect message carries a private https link", () => {
  const message = slackConnectMessage({ ok: true, url: CONNECT_URL });
  assert.deepEqual(validateBlocks(message.blocks), []);
  const rendered = JSON.stringify(message.blocks);
  assert.match(rendered, /slack\.com\/oauth\/v2_user\/authorize/);

  // An unsafe URL is never rendered as a button.
  const unsafe = slackConnectMessage({ ok: true, url: "javascript:alert(1)" });
  assert.deepEqual(validateBlocks(unsafe.blocks), []);
  assert.equal(JSON.stringify(unsafe.blocks).includes("javascript:"), false);
});

test("slack cards: an unknown workspace is explained, not called 'not configured'", () => {
  const unknown = slackConnectMessage({ ok: false, reason: "workspace-unknown" });
  assert.deepEqual(validateBlocks(unknown.blocks), []);
  assert.match(JSON.stringify(unknown.blocks), /don't know which Slack workspace/);
  assert.match(unknown.text, /don't know which Slack workspace/);
  // The link button is absent either way.
  assert.equal(JSON.stringify(unknown.blocks).includes("oauth/v2_user"), false);

  const disabled = slackConnectMessage({ ok: false, reason: "disabled" });
  assert.match(JSON.stringify(disabled.blocks), /not configured on this deployment/);
});

test("slack cards: command replies fit and mention the next step", () => {
  const cases: SlackAccountState[] = [
    { enabled: false, status: disconnected() },
    { enabled: true, status: disconnected() },
    { enabled: true, status: { state: "unreadable" } },
    { enabled: true, status: connected() },
  ];
  for (const state of cases) {
    const reply = slackCommandReply(state);
    assert.deepEqual(validateBlocks(reply.blocks), [], JSON.stringify(state.status));
    assert.ok(reply.text.length > 0);
  }
  assert.match(slackCommandReply({ enabled: true, status: disconnected() }).text, /not connected/i);
});

test("slack status line: one readable line per state", () => {
  assert.match(slackStatusLine({ enabled: false, status: disconnected() }), /not available/i);
  assert.match(slackStatusLine({ enabled: true, status: disconnected() }), /not connected/i);
  assert.match(
    slackStatusLine({ enabled: true, status: { state: "unreadable" } }),
    /can't be read/i,
  );
  assert.match(
    slackStatusLine({ enabled: true, status: connected({ missingScopes: ["a"] }) }),
    /1 missing/,
  );
  assert.match(slackStatusLine({ enabled: true, status: connected() }), /connected as you/i);
});

test("slack help line names the command", () => {
  assert.match(slackHelpLine(), /!slack connect/);
});
