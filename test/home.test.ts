import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import { SUBSCRIPTION_TERMS_WARNING } from "../src/credentials.ts";
import { POLICY_URL } from "../src/policy.ts";
import { buildModelPolicy } from "../src/models.ts";
import { emptyTotals } from "../src/usage.ts";
import {
  HOME_CONNECTOR_ADD_ACTION_ID,
  HOME_CONNECTOR_REMOVE_ACTION_ID,
  HOME_CONNECTOR_TOGGLE_ACTION_ID,
  HOME_CONNECT_ACTION_ID,
  HOME_DISCONNECT_ACTION_ID,
  HOME_EFFORT_SELECT_ACTION_ID,
  HOME_MODEL_SELECT_ACTION_ID,
  HOME_RESET_ACTION_ID,
  HOME_STATS_SELECT_ACTION_ID,
  MASK_MIN_LENGTH,
  formatSavedAt,
  homeActor,
  homeView,
  maskCredential,
  type HomeCredential,
  type HomeState,
} from "../src/home.ts";

const POLICY = buildModelPolicy({});
const OAUTH = "sk-ant-oat01-verysecrettokenvalue0123456789";
const API = "sk-ant-api03-anothersecretvalue0123456789";

function state(
  credential: HomeCredential,
  overrides: Partial<HomeState> = {},
): HomeState {
  return {
    userId: "U1",
    credential,
    model: { current: POLICY.defaultModel, usingDefault: true, policy: POLICY },
    sessions: 2,
    allowed: new Set(["oauth", "api"]),
    ...overrides,
  };
}

function json(blocks: unknown): string {
  return JSON.stringify(blocks);
}

function buttons(blocks: unknown[]): Array<{ action_id?: string; text?: string }> {
  const found: Array<{ action_id?: string; text?: string }> = [];
  for (const block of blocks as Array<Record<string, unknown>>) {
    if (block.type !== "actions") continue;
    for (const element of (block.elements ?? []) as Array<{
      action_id?: string;
      text?: { text?: string };
    }>) {
      found.push({ action_id: element.action_id, text: element.text?.text });
    }
  }
  return found;
}

/** Only the Claude-account buttons, so the sessions reset button is excluded. */
function accountButtonTexts(blocks: unknown[]): string[] {
  return buttons(blocks)
    .filter(
      (button) =>
        button.action_id === HOME_CONNECT_ACTION_ID ||
        button.action_id === HOME_DISCONNECT_ACTION_ID,
    )
    .map((button) => button.text ?? "");
}

/** The Model section's own text: option values elsewhere still hold raw ids. */
function modelSectionText(blocks: unknown[]): string {
  const section = (blocks as Array<Record<string, unknown>>).find((block) => {
    const text = (block.text as { text?: string } | undefined)?.text ?? "";
    return block.type === "section" && text.startsWith("*Model*");
  });
  return (section?.text as { text?: string } | undefined)?.text ?? "";
}

// ---------------------------------------------------------------------------
// Masking
// ---------------------------------------------------------------------------

test("home: a long token previews as first 10 + … + last 4, never the middle", () => {
  const masked = maskCredential(OAUTH);
  assert.equal(masked, `${OAUTH.slice(0, 10)}…${OAUTH.slice(-4)}`);
  assert.ok(masked.length <= 15);

  // The middle is not recoverable from the preview.
  const middle = OAUTH.slice(10, -4);
  assert.ok(middle.length > 0);
  assert.equal(masked.includes(middle), false);
  assert.notEqual(masked, OAUTH);
});

test("home: a short token only ever previews as …last4", () => {
  const short = "sk-ant-oat01-x9z2"; // 17 characters, under the 20-char floor
  assert.ok(short.length < MASK_MIN_LENGTH);

  const masked = maskCredential(short);
  assert.equal(masked, "…x9z2");
  assert.equal(masked.length, 5);
  assert.equal(masked.includes(short.slice(0, 10)), false);
  assert.equal(maskCredential("abc"), "…abc");
  assert.equal(maskCredential(""), "…");
});

test("home: a preview can never render the whole credential", () => {
  for (const token of [OAUTH, API, "short", "x", "y".repeat(19), "z".repeat(20)]) {
    const masked = maskCredential(token);
    assert.notEqual(masked, token, token.slice(0, 4));
    assert.ok(masked.startsWith("…") || masked.includes("…"), masked);
  }
});

// ---------------------------------------------------------------------------
// View builder, per credential state
// ---------------------------------------------------------------------------

test("home: not connected explains how to get a token and offers Connect", () => {
  const blocks = homeView(state({ state: "not_connected" })) as Array<
    Record<string, unknown>
  >;
  const text = json(blocks);

  assert.ok(text.includes("Not connected"));
  assert.ok(text.includes("claude setup-token"));
  assert.ok(text.includes("API key"));
  assert.ok(text.includes(SUBSCRIPTION_TERMS_WARNING));
  assert.ok(text.includes(POLICY_URL), "the connect card links the policy");
  assert.deepEqual(accountButtonTexts(blocks), ["Connect"]);

  const actions = blocks.find((block) => block.type === "actions") as {
    elements?: Array<{ action_id?: string; style?: string }>;
  };
  assert.equal(actions.elements?.[0]?.action_id, HOME_CONNECT_ACTION_ID);
  assert.equal(actions.elements?.[0]?.style, "primary");
});

test("home: connected with a subscription token shows the masked preview and date", () => {
  const savedAt = "2026-12-13T10:04:00.000Z";
  const blocks = homeView(
    state({
      state: "connected",
      kind: "oauth_token",
      masked: maskCredential(OAUTH),
      savedAt,
    }),
  );
  const text = json(blocks);

  assert.ok(text.includes("Connected with a Claude subscription token"));
  assert.ok(text.includes(maskCredential(OAUTH)));
  assert.ok(text.includes("saved 2026-12-13 10:04 UTC"));
  assert.ok(text.includes(SUBSCRIPTION_TERMS_WARNING));
  assert.deepEqual(accountButtonTexts(blocks), ["Replace token", "Disconnect"]);

  // Never the token itself, not even a large part of it.
  assert.equal(text.includes(OAUTH), false);
  assert.equal(text.includes(OAUTH.slice(10)), false);

  const disconnect = (blocks as Array<Record<string, unknown>>)
    .flatMap((block) => (block.elements ?? []) as Array<Record<string, unknown>>)
    .find((element) => element.action_id === HOME_DISCONNECT_ACTION_ID);
  assert.ok(disconnect);
  assert.equal(disconnect.style, "danger");
  assert.equal(
    (disconnect.confirm as { title?: { text?: string } }).title?.text,
    "Disconnect Claude?",
  );
  assert.equal(
    (disconnect.confirm as { text?: { text?: string } }).text?.text,
    "This deletes your stored token. Your sessions stay.",
  );
});

test("home: connected with an API key says so", () => {
  const text = json(
    homeView(state({ state: "connected", kind: "api_key", masked: maskCredential(API) })),
  );
  assert.ok(text.includes("Connected with an API key"));
  assert.ok(text.includes(maskCredential(API)));
  // An older record has no savedAt, so no date is shown.
  assert.equal(/saved \d{4}-\d{2}-\d{2}/.test(text), false);
});

test("home: an unreadable record offers Replace and Disconnect", () => {
  const blocks = homeView(state({ state: "unavailable" })) as Array<
    Record<string, unknown>
  >;
  const text = json(blocks);

  assert.ok(text.includes("Unavailable"));
  assert.ok(text.includes("couldn't be read"));
  assert.deepEqual(accountButtonTexts(blocks), ["Replace token", "Disconnect"]);
});

test("home: a disallowed credential type says which types are accepted", () => {
  const blocks = homeView(
    state(
      { state: "disallowed", kind: "oauth_token", masked: maskCredential(OAUTH) },
      { allowed: new Set(["api"]) },
    ),
  ) as Array<Record<string, unknown>>;
  const text = json(blocks);

  assert.ok(text.includes("only accepts"));
  assert.ok(text.includes("Claude Console API keys"));
  assert.deepEqual(accountButtonTexts(blocks), ["Replace token", "Disconnect"]);
  assert.equal(text.includes(OAUTH), false);
});

// ---------------------------------------------------------------------------
// Model, sessions, help
// ---------------------------------------------------------------------------

test("home: the model section shows the display name and marks the default", () => {
  const blocks = homeView(state({ state: "not_connected" })) as Array<
    Record<string, unknown>
  >;
  const text = json(blocks);

  // `Opus 5.5 (default)`, not the raw id.
  assert.equal(modelSectionText(blocks), "*Model*\nOpus 5.5 (default)");
  assert.equal(modelSectionText(blocks).includes(POLICY.defaultModel), false);

  const select = blocks
    .flatMap((block) => (block.elements ?? []) as Array<Record<string, unknown>>)
    .find((element) => element.type === "static_select");
  assert.ok(select);
  assert.equal(select.action_id, HOME_MODEL_SELECT_ACTION_ID);

  const options = select.options as Array<{
    value: string;
    text: { text: string };
  }>;
  assert.deepEqual(options.map((option) => option.value), [...POLICY.allowed]);
  // Option text is the pretty name; the value stays the raw id.
  assert.equal(options[0]?.text.text, "Opus 5.5");
  assert.equal(options[0]?.value, "claude-opus-5-5");

  const chosenBlocks = homeView(
    state(
      { state: "not_connected" },
      { model: { current: "claude-haiku-5-5", usingDefault: false, policy: POLICY } },
    ),
  );
  assert.equal(modelSectionText(chosenBlocks), "*Model*\nHaiku 5.5");
  assert.equal(modelSectionText(chosenBlocks).includes("claude-haiku-5-5"), false);
});

test("home: the sessions section counts threads and offers a confirmed reset", () => {
  const blocks = homeView(
    state({ state: "not_connected" }, { sessions: 3 }),
  ) as Array<Record<string, unknown>>;
  assert.ok(json(blocks).includes("3 active threads"));

  const reset = blocks
    .flatMap((block) => (block.elements ?? []) as Array<Record<string, unknown>>)
    .find((element) => element.action_id === HOME_RESET_ACTION_ID);
  assert.ok(reset);
  assert.equal(reset.style, "danger");
  assert.equal(
    (reset.confirm as { title?: { text?: string } }).title?.text,
    "Reset all sessions?",
  );

  const one = json(homeView(state({ state: "not_connected" }, { sessions: 1 })));
  assert.ok(one.includes("1 active thread"));
});

test("home: the help section lists the commands, !model and !stop", () => {
  const text = json(homeView(state({ state: "not_connected" })));
  for (const command of [
    "/claude-login",
    "/claude-logout",
    "/claude-reset",
    "/claude-model",
    "!model",
    "!stop",
  ]) {
    assert.ok(text.includes(command), command);
  }
});

// ---------------------------------------------------------------------------
// Identity and timestamps
// ---------------------------------------------------------------------------

test("home actions take their identity from body.user.id only", () => {
  const body = {
    user: { id: "U1", name: "someone" },
    // Everything below is client-controlled and must be ignored.
    user_id: "U2",
    action: { value: "U3" },
    actions: [{ value: "U4" }],
    view: { private_metadata: JSON.stringify({ userId: "U5" }) },
    response_url: "https://example.invalid",
  };

  assert.equal(homeActor(body), "U1");
  assert.equal(homeActor({ user: { id: "U2" } }), "U2");
  assert.equal(homeActor({ user_id: "U9" }), null);
  assert.equal(homeActor({ user: {} }), null);
  assert.equal(homeActor({ user: { id: "../etc/passwd" } }), null);
  assert.equal(homeActor(null), null);
  assert.equal(homeActor("nope"), null);
});

test("home: saved timestamps are UTC and invalid values are omitted", () => {
  assert.equal(formatSavedAt("2026-12-13T10:04:05.000Z"), "2026-12-13 10:04 UTC");
  assert.equal(formatSavedAt("2026-01-02T03:04:05.000Z"), "2026-01-02 03:04 UTC");
  assert.equal(formatSavedAt(null), null);
  assert.equal(formatSavedAt(""), null);
  assert.equal(formatSavedAt("not a date"), null);

  const text = json(
    homeView(
      state({
        state: "connected",
        kind: "oauth_token",
        masked: maskCredential(OAUTH),
        savedAt: "garbage",
      }),
    ),
  );
  assert.equal(text.includes("saved garbage"), false);
  assert.equal(text.includes("saved "), false);
});

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

test("home: the usage section shows the three ranges and the footer picker", () => {
  const blocks = homeView(
    state(
      { state: "not_connected" },
      {
        usage: {
          rows: [
            {
              label: "Today",
              totals: { ...emptyTotals(), runs: 1, inputTokens: 1200, outputTokens: 300 },
              costUsd: null,
            },
            {
              label: "Last 7 days",
              totals: { ...emptyTotals(), runs: 4, inputTokens: 8000, outputTokens: 1500 },
              costUsd: null,
            },
            {
              label: "All time",
              totals: { ...emptyTotals(), runs: 21, inputTokens: 92_000, outputTokens: 21_000 },
              costUsd: null,
            },
          ],
          topModel: "claude-opus-5-5",
          daily: [0, 0, 0, 0, 0, 0, 300],
          footer: "compact",
          usingDefault: true,
        },
      },
    ),
  ) as Array<Record<string, unknown>>;

  const text = json(blocks);
  assert.ok(text.includes("*Usage*"));
  assert.ok(text.includes("*Today* · 1 run · 1.2k in · 300 out"));
  assert.ok(text.includes("*Last 7 days* · 4 runs · 8k in · 1.5k out"));
  assert.ok(text.includes("*All time* · 21 runs · 92k in · 21k out"));
  assert.ok(text.includes("Most used: Opus 5.5"));
  assert.ok(text.includes("output tokens, last 7 days"));
  assert.ok(text.includes("*Stats footer*"));
  assert.ok(text.includes("Compact (default)"));

  const select = blocks
    .flatMap((block) => (block.elements ?? []) as Array<Record<string, unknown>>)
    .find((element) => element.action_id === HOME_STATS_SELECT_ACTION_ID);
  assert.ok(select);
  const options = select.options as Array<{ value: string }>;
  assert.deepEqual(options.map((option) => option.value), ["compact", "full", "off"]);
});

test("home: without usage the section is simply absent", () => {
  const text = json(homeView(state({ state: "not_connected" })));
  assert.equal(text.includes("*Usage*"), false);
  assert.equal(text.includes(HOME_STATS_SELECT_ACTION_ID), false);
});

// ---------------------------------------------------------------------------
// Memory and scheduled tasks sections
// ---------------------------------------------------------------------------

import {
  HOME_MEMORY_CLEAR_ACTION_ID,
  HOME_MEMORY_DELETE_ACTION_ID,
  HOME_SCHEDULE_DELETE_ACTION_ID,
  HOME_SCHEDULE_PAUSE_ACTION_ID,
  HOME_SCHEDULE_RESUME_ACTION_ID,
} from "../src/home.ts";

test("home: memory section lists personal notes with delete and a confirmed clear", () => {
  const blocks = homeView(
    state(
      { state: "not_connected" },
      {
        memory: {
          personal: [
            {
              id: "note-1",
              text: "likes tea",
              createdAt: "2026-01-01T00:00:00.000Z",
              createdBy: "U1",
            },
          ],
          unreadable: 1,
        },
      },
    ),
  ) as Array<Record<string, unknown>>;
  const text = json(blocks);
  assert.ok(text.includes("*Memory*"));
  assert.ok(text.includes("1 personal note(s)"));
  assert.ok(text.includes("likes tea"));
  assert.ok(text.includes("1 note(s) could not be decrypted"));

  const elements = blocks
    .flatMap((block) => (block.elements ?? []) as Array<Record<string, unknown>>);
  const deleteButton = blocks
    .flatMap((block) => {
      const own = (block.elements ?? []) as Array<Record<string, unknown>>;
      const accessory = block.accessory as Record<string, unknown> | undefined;
      return accessory ? [...own, accessory] : own;
    })
    .find((element) => element.action_id === HOME_MEMORY_DELETE_ACTION_ID);
  assert.ok(deleteButton);
  assert.equal(deleteButton.value, "note-1");

  const clear = elements.find((element) => element.action_id === HOME_MEMORY_CLEAR_ACTION_ID);
  assert.ok(clear);
  assert.ok(
    (clear.confirm as { title?: { text?: string } }).title?.text === "Clear personal notes?",
  );
});

test("home: scheduled tasks section has pause/resume and delete with ownership-safe ids", () => {
  const enabled = {
    id: "s1",
    ownerUserId: "U1",
    channel: "C1",
    threadTs: null,
    prompt: "daily deploy check",
    spec: { kind: "daily", time: "09:00" },
    timezone: "UTC",
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    nextRunAt: "2026-01-02T09:00:00.000Z",
    lastRunAt: null,
    lastStatus: null,
    consecutiveFailures: 0,
  } as const;
  const paused = {
    ...enabled,
    id: "s2",
    enabled: false,
  };

  const blocks = homeView(
    state({ state: "not_connected" }, { schedules: [enabled, paused] }),
  ) as Array<Record<string, unknown>>;
  const text = json(blocks);
  assert.ok(text.includes("*Scheduled tasks*"));
  assert.ok(text.includes("2 task(s)"));
  assert.ok(text.includes("daily deploy check"));
  assert.ok(text.includes("paused"));

  const allElements = blocks.flatMap(
    (block) => (block.elements ?? []) as Array<Record<string, unknown>>,
  );
  const pause = allElements.find((e) => e.action_id === HOME_SCHEDULE_PAUSE_ACTION_ID);
  const resume = allElements.find((e) => e.action_id === HOME_SCHEDULE_RESUME_ACTION_ID);
  const deletes = allElements.filter(
    (e) => e.action_id === HOME_SCHEDULE_DELETE_ACTION_ID,
  );
  assert.equal(pause?.value, "s1");
  assert.equal(resume?.value, "s2");
  assert.deepEqual(deletes.map((e) => e.value), ["s1", "s2"]);
  const deleteConfirm = deletes[0]?.confirm as
    | { title?: { text?: string }; text?: { text?: string } }
    | undefined;
  assert.equal(deleteConfirm?.title?.text, "Delete scheduled task?");
  assert.equal(
    deleteConfirm?.text?.text,
    "This deletes this scheduled task. It cannot be undone.",
  );
});

test("home: help lists !help, !memory and !tasks", () => {
  const text = json(homeView(state({ state: "not_connected" })));
  for (const command of ["!help", "!memory", "!tasks", "!stats", "!stop"]) {
    assert.ok(text.includes(command), command);
  }
});

test("home: effort selector shows current level and allows default and all levels", () => {
  const blocks = homeView(
    state(
      { state: "not_connected" },
      { effort: { current: "high", usingDefault: false } },
    ),
  );
  const text = json(blocks);
  assert.ok(text.includes("Effort"));
  assert.ok(text.includes("High"));
  assert.ok(text.includes(HOME_EFFORT_SELECT_ACTION_ID));
  const action = (blocks as Array<Record<string, unknown>>).find(
    (block) => block.type === "actions" && JSON.stringify(block).includes(HOME_EFFORT_SELECT_ACTION_ID),
  ) as { elements?: Array<{ options?: Array<{ value?: string }> }> } | undefined;
  assert.deepEqual(
    action?.elements?.[0]?.options?.map((option) => option.value),
    ["default", "low", "medium", "high", "xhigh", "max"],
  );
  const usingDefault = json(
    homeView(state({ state: "not_connected" }, { effort: { current: null, usingDefault: true } })),
  );
  assert.ok(usingDefault.includes("Default (default)"));
});

test("home: connectors section lists masked connectors with enable/disable/remove/add controls", () => {
  const connectors = [
    {
      id: "id-1",
      name: "linear",
      transport: "http" as const,
      url: "https://mcp.linear.app/[redacted]",
      authHeader: { name: "Authorization", maskedValue: "[redacted]" },
      enabled: true,
      readable: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    {
      id: "id-2",
      name: "notion",
      transport: "sse" as const,
      url: "https://mcp.notion.com/[redacted]",
      authHeader: null,
      enabled: false,
      readable: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const blocks = homeView(state({ state: "not_connected" }, { connectors }));
  const text = json(blocks);
  assert.ok(text.includes("linear"));
  assert.ok(text.includes("notion"));
  assert.ok(text.includes("[redacted]"));
  assert.ok(text.includes(HOME_CONNECTOR_ADD_ACTION_ID));
  assert.ok(text.includes(HOME_CONNECTOR_TOGGLE_ACTION_ID));
  assert.ok(text.includes(HOME_CONNECTOR_REMOVE_ACTION_ID));
  assert.ok(!text.includes("secret-token"));
});

test("home: never exceeds Slack's 100 block limit even with lots of data", () => {
  const memory = {
    personal: Array.from({ length: 20 }, (_, index) => ({
      id: `m${index}`,
      text: `note ${index}`,
      createdAt: "2026-01-01T00:00:00.000Z",
      author: "U1",
    })),
    unreadable: 0,
  };
  const schedules = Array.from({ length: 20 }, (_, index) => ({
    id: `s${index}`,
    ownerUserId: "U1",
    channel: "C1",
    prompt: `prompt ${index}`,
    spec: { kind: "daily" as const, time: "09:00" },
    timezone: "UTC",
    enabled: true,
    nextRunAt: "2026-01-02T09:00:00.000Z",
    lastRunAt: null,
    failureCount: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }));
  const blocks = homeView(
    state(
      { state: "not_connected" },
      {
        memory,
        schedules: schedules as never,
        usage: {
          rows: [],
          topModel: null,
          daily: [1, 2, 3, 4, 5, 6, 7],
          footer: "compact",
          usingDefault: true,
        },
      },
    ),
  );
  assert.ok(blocks.length <= 100);
});
