/**
 * App Home (the bot's Home tab).
 *
 * Everything here is pure: given a per-user snapshot, build the Block Kit view.
 * The caller (`src/index.ts`) reads the stores and publishes it, and *always*
 * derives the user from `body.user.id` / `event.user` — never from a button
 * value or a `selected_option`, which the client controls.
 *
 * Security notes:
 *
 *  - The raw credential never reaches this module. It only receives a masked
 *    preview produced by `maskCredential`, which is bounded (at most
 *    `first 10 + "…" + last 4`) and stripped of Slack control characters.
 *  - Every other dynamic string passes through `redact()` before rendering.
 *  - Slack Home views are per user (`views.publish` with `user_id`), so a
 *    premium on the view being small and self-contained.
 */

import type { types } from "@slack/bolt";

import {
  type CredentialKind,
  type CredentialType,
  describeAllowedCredentialTypes,
  describeCredentialKind,
} from "./credentials.js";
import { modelDisplayName, modelSelectElement, type ModelPolicy } from "./models.js";
import { redact } from "./redact.js";
import {
  usageBlocks,
  type FooterMode,
  type StatsRow,
} from "./stats.js";
import { isSafeSlackId } from "./store.js";

export const HOME_CONNECT_ACTION_ID = "claude_home_connect";
export const HOME_DISCONNECT_ACTION_ID = "claude_home_disconnect";
export const HOME_MODEL_SELECT_ACTION_ID = "claude_home_model_select";
export const HOME_RESET_ACTION_ID = "claude_home_reset";
export const HOME_MODEL_BLOCK_ID = "claude_home_model_block";
export const HOME_STATS_SELECT_ACTION_ID = "claude_home_stats_select";
export const HOME_STATS_BLOCK_ID = "claude_home_stats_block";

/** Tokens shorter than this only ever show `…last4`. */
export const MASK_MIN_LENGTH = 20;

/**
 * A non-reversible preview of a credential: `first10…last4` for a long token,
 * `…last4` for a short one. Never longer than 15 characters, and the middle is
 * never included.
 */
export function maskCredential(token: string): string {
  const value = token.trim().replace(/\s+/g, "");
  if (value.length === 0) return "…";
  const tail = value.slice(-4);
  if (value.length < MASK_MIN_LENGTH) return `…${tail}`;
  return `${value.slice(0, 10)}…${tail}`;
}

/**
 * Strip anything Slack could interpret from a preview. The preview is
 * deliberately the one string that is *not* passed through `redact()`: that
 * would mask the `sk-ant-…` prefix it exists to show, and it never contains
 * enough of the credential to be useful.
 */
function safePreview(masked: string): string {
  return masked.replace(/[<>&`*|]/g, "").slice(0, 20) || "…";
}

/** ISO timestamp -> `2026-12-13 10:04 UTC`, or null when unusable. */
export function formatSavedAt(savedAt: string | null | undefined): string | null {
  if (!savedAt) return null;
  const date = new Date(savedAt);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (value: number): string => String(value).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ` +
    `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`
  );
}

export type HomeCredential =
  | { state: "not_connected" }
  | {
      state: "connected";
      kind: CredentialKind;
      /** From `maskCredential`; never the raw token. */
      masked: string;
      /** Absent on records saved before the field existed. */
      savedAt?: string | null;
    }
  | { state: "unavailable" }
  | { state: "disallowed"; kind: CredentialKind; masked: string };

/** The per-user numbers behind the "Usage" section. */
export interface HomeUsage {
  /** Today / last 7 days / all time, with the cost already resolved. */
  rows: StatsRow[];
  /** Full id of the most used model, or null when there are no runs. */
  topModel: string | null;
  /** Output tokens per day, oldest first (7 days). */
  daily: readonly number[];
  footer: FooterMode;
  /** True when the user never picked a footer mode; the server default applies. */
  usingDefault: boolean;
}

export interface HomeState {
  /** Display only; also the id the caller resolved from body.user.id. */
  userId: string;
  credential: HomeCredential;
  model: {
    current: string;
    /** True when the user has no saved preference. */
    usingDefault: boolean;
    policy: ModelPolicy;
  };
  /** Thread sessions owned by this user. */
  sessions: number;
  /** ALLOWED_CREDENTIAL_TYPES, for the "disallowed" explanation. */
  allowed: Set<CredentialType>;
  /** Usage stats. Omitted only when the caller has none to show. */
  usage?: HomeUsage;
}

// ---------------------------------------------------------------------------
// Block helpers
// ---------------------------------------------------------------------------

function section(text: string): types.KnownBlock {
  return {
    type: "section",
    text: { type: "mrkdwn", text: redact(text) },
  };
}

function context(text: string): types.KnownBlock {
  return {
    type: "context",
    elements: [{ type: "mrkdwn", text: redact(text) }],
  };
}

function actions(...elements: types.ActionsBlockElement[]): types.KnownBlock {
  return { type: "actions", elements };
}

function button(args: {
  actionId: string;
  text: string;
  style?: "primary" | "danger";
  value?: string;
  confirm?: {
    title: string;
    text: string;
    confirm: string;
    deny: string;
  };
}): types.Button {
  return {
    type: "button",
    action_id: args.actionId,
    text: { type: "plain_text", text: args.text },
    ...(args.style ? { style: args.style } : {}),
    ...(args.value ? { value: args.value } : {}),
    ...(args.confirm
      ? {
          confirm: {
            title: { type: "plain_text", text: args.confirm.title },
            text: { type: "plain_text", text: args.confirm.text },
            confirm: { type: "plain_text", text: args.confirm.confirm },
            deny: { type: "plain_text", text: args.confirm.deny },
          },
        }
      : {}),
  };
}

const DISCONNECT_CONFIRM = {
  title: "Disconnect Claude?",
  text: "This deletes your stored token. Your sessions stay.",
  confirm: "Disconnect",
  deny: "Cancel",
} as const;

const RESET_CONFIRM = {
  title: "Reset all sessions?",
  text: "This forgets every thread session you own. Your stored token is kept.",
  confirm: "Reset",
  deny: "Cancel",
} as const;

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function headerBlocks(): types.KnownBlock[] {
  return [
    {
      type: "header",
      text: { type: "plain_text", text: "Claude in Slack" },
    },
    section(
      "Mention me in a channel or DM me — I run Claude on your own Claude account.",
    ),
    { type: "divider" },
  ];
}

function accountBlocks(state: HomeState): types.KnownBlock[] {
  const credential = state.credential;

  switch (credential.state) {
    case "not_connected":
      return [
        section("*Claude account*\nNot connected."),
        context(
          "Get a token with `claude setup-token` on your computer, or use a Claude Console API key. Then press *Connect*.",
        ),
        actions(
          button({
            actionId: HOME_CONNECT_ACTION_ID,
            text: "Connect",
            style: "primary",
            value: "connect",
          }),
        ),
      ];

    case "connected": {
      const saved = formatSavedAt(credential.savedAt);
      const what =
        credential.kind === "oauth_token"
          ? "Connected with a Claude subscription token."
          : "Connected with an API key.";
      const preview = `Token \`${safePreview(credential.masked)}\``;
      return [
        section(`*Claude account*\n${what}`),
        context(saved ? `${preview} · saved ${saved}` : preview),
        actions(
          button({
            actionId: HOME_CONNECT_ACTION_ID,
            text: "Replace token",
            value: "replace",
          }),
          button({
            actionId: HOME_DISCONNECT_ACTION_ID,
            text: "Disconnect",
            style: "danger",
            value: "disconnect",
            confirm: DISCONNECT_CONFIRM,
          }),
        ),
      ];
    }

    case "unavailable":
      return [
        section(
          "*Claude account*\nUnavailable. Your stored token couldn't be read; disconnect and connect again.",
        ),
        context(
          "The encryption key changed, or the record was damaged. Nothing is lost by disconnecting.",
        ),
        actions(
          button({
            actionId: HOME_CONNECT_ACTION_ID,
            text: "Replace token",
            value: "replace",
          }),
          button({
            actionId: HOME_DISCONNECT_ACTION_ID,
            text: "Disconnect",
            style: "danger",
            value: "disconnect",
            confirm: DISCONNECT_CONFIRM,
          }),
        ),
      ];

    case "disallowed":
      return [
        section(
          `*Claude account*\nYour stored credential is ${describeCredentialKind(
            credential.kind,
          )}, but this bot only accepts ${describeAllowedCredentialTypes(state.allowed)}.`,
        ),
        context("Replace it with an accepted token to keep using Claude."),
        actions(
          button({
            actionId: HOME_CONNECT_ACTION_ID,
            text: "Replace token",
            style: "primary",
            value: "replace",
          }),
          button({
            actionId: HOME_DISCONNECT_ACTION_ID,
            text: "Disconnect",
            value: "disconnect",
            confirm: DISCONNECT_CONFIRM,
          }),
        ),
      ];
  }
}

function modelBlocks(state: HomeState): types.KnownBlock[] {
  const { current, usingDefault, policy } = state.model;
  // The picker and this line both show `Opus 5.5`; the stored value stays the id.
  const shown = modelDisplayName(redact(current).replace(/[`<>*|]/g, ""));
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Model*\n${shown}` + (usingDefault ? " (default)" : ""),
      },
    },
    {
      type: "actions",
      block_id: HOME_MODEL_BLOCK_ID,
      elements: [modelSelectElement(current, policy, HOME_MODEL_SELECT_ACTION_ID)],
    },
  ];
}

function sessionsBlocks(state: HomeState): types.KnownBlock[] {
  const count = Math.max(0, Math.trunc(state.sessions));
  return [
    section(
      `*Sessions*\n${count} active ${count === 1 ? "thread" : "threads"}`,
    ),
    actions(
      button({
        actionId: HOME_RESET_ACTION_ID,
        text: "Reset all sessions",
        style: "danger",
        value: "reset",
        confirm: RESET_CONFIRM,
      }),
    ),
  ];
}

function helpBlocks(): types.KnownBlock[] {
  return [
    { type: "divider" },
    context(
      "`/claude-login` connect · `/claude-logout` disconnect · `/claude-reset` clear sessions · " +
        "`/claude-model` pick a model · `!model` in a DM or thread picks a model too · " +
        "`!stats` shows your usage (and `!stats on|off|full` sets the footer) · " +
        "`!stop` in a thread stops a run.",
    ),
  ];
}

/**
 * Full Home view. Each section is built independently: a section that throws is
 * dropped instead of taking the whole view down (and a full rebuild happens on
 * every open, so the next publish can restore it).
 */
export function homeView(state: HomeState): types.KnownBlock[] {
  const blocks: types.KnownBlock[] = [];
  const add = (build: () => types.KnownBlock[]): void => {
    try {
      blocks.push(...build());
    } catch {
      /* drop just this section */
    }
  };

  add(headerBlocks);
  add(() => accountBlocks(state));
  add(() => modelBlocks(state));
  add(() => sessionsBlocks(state));
  add(() =>
    state.usage === undefined
      ? []
      : usageBlocks({
          rows: state.usage.rows,
          topModel: state.usage.topModel,
          spark: state.usage.daily,
          footer: state.usage.footer,
          usingDefault: state.usage.usingDefault,
          actionId: HOME_STATS_SELECT_ACTION_ID,
          blockId: HOME_STATS_BLOCK_ID,
        }),
  );
  add(helpBlocks);

  // Slack allows 100 blocks in a Home view.
  return blocks.slice(0, 100);
}

/**
 * The only source of identity for a Home action: `body.user.id`. A payload
 * value (`action.value`, `selected_option`, `view.state`, ...) is chosen by the
 * client and must never decide whose credential is edited.
 */
export function homeActor(body: unknown): string | null {
  const user = (body as { user?: unknown } | null)?.user;
  if (user === null || typeof user !== "object") return null;
  const id = (user as { id?: unknown }).id;
  if (typeof id !== "string" || !isSafeSlackId(id)) return null;
  return id;
}
