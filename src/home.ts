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

import type { ConnectorSummary } from "./connectors.js";
import {
  SUBSCRIPTION_TERMS_WARNING,
  type CredentialKind,
  type CredentialType,
  describeAllowedCredentialTypes,
  describeCredentialKind,
} from "./credentials.js";
import { EFFORT_LEVELS, effortDisplayName, type EffortLevel } from "./effort.js";
import { modelDisplayName, modelSelectElement, type ModelPolicy } from "./models.js";
import type { MemoryEntry } from "./memory.js";
import { POLICY_AGREEMENT_TEXT } from "./policy.js";
import { redact } from "./redact.js";
import { describe, type Schedule } from "./schedules.js";
import { type SlackAccountState, slackAccountBlocks } from "./slackConnect.js";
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
export const HOME_MEMORY_DELETE_ACTION_ID = "claude_home_memory_delete";
export const HOME_MEMORY_CLEAR_ACTION_ID = "claude_home_memory_clear";
export const HOME_SCHEDULE_PAUSE_ACTION_ID = "claude_home_schedule_pause";
export const HOME_SCHEDULE_RESUME_ACTION_ID = "claude_home_schedule_resume";
export const HOME_SCHEDULE_DELETE_ACTION_ID = "claude_home_schedule_delete";
export const HOME_EFFORT_SELECT_ACTION_ID = "claude_home_effort_select";
export const HOME_EFFORT_BLOCK_ID = "claude_home_effort_block";
export const HOME_CONNECTOR_ADD_ACTION_ID = "claude_home_connector_add";
export const HOME_CONNECTOR_TOGGLE_ACTION_ID = "claude_home_connector_toggle";
export const HOME_CONNECTOR_REMOVE_ACTION_ID = "claude_home_connector_remove";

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
  /** Personal memory notes shown in the private Home tab. */
  memory?: { personal: readonly MemoryEntry[]; unreadable?: number };
  /** The requester's own scheduled tasks. */
  schedules?: readonly Schedule[];
  /** Effort preference (user's own; channel default shown by caller as default). */
  effort?: { current: EffortLevel | null; usingDefault: boolean };
  /** This user's connectors, with masked URLs/headers only. */
  connectors?: readonly ConnectorSummary[];
  /** The user's Slack account (Slack's hosted MCP tools), when enabled. */
  slack?: SlackAccountState;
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

const CLEAR_MEMORY_CONFIRM = {
  title: "Clear personal notes?",
  text: "This deletes every personal note you saved.",
  confirm: "Clear",
  deny: "Cancel",
} as const;

function memoryBlocks(state: HomeState): types.KnownBlock[] {
  const memory = state.memory;
  if (memory === undefined) return [];
  const notes = memory.personal.slice(-10);
  const blocks: types.KnownBlock[] = [
    section(`*Memory*\n${memory.personal.length} personal note(s)`),
  ];

  for (const entry of notes) {
    const text = redact(entry.text)
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .slice(0, 300);
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `• ${text}` },
      accessory: button({
        actionId: HOME_MEMORY_DELETE_ACTION_ID,
        text: "Delete",
        style: "danger",
        value: entry.id,
      }),
    });
  }
  if (memory.unreadable !== undefined && memory.unreadable > 0) {
    blocks.push(context(`${memory.unreadable} note(s) could not be decrypted.`));
  }
  if (memory.personal.length === 0) {
    blocks.push(context("No saved personal notes."));
  }
  blocks.push(
    actions(
      button({
        actionId: HOME_MEMORY_CLEAR_ACTION_ID,
        text: "Clear personal notes",
        style: "danger",
        value: "clear",
        confirm: CLEAR_MEMORY_CONFIRM,
      }),
    ),
  );
  return blocks;
}

function scheduleBlocks(state: HomeState): types.KnownBlock[] {
  const schedules = state.schedules;
  if (schedules === undefined) return [];
  const blocks: types.KnownBlock[] = [
    section(`*Scheduled tasks*\n${schedules.length} task(s)`),
  ];
  if (schedules.length === 0) {
    blocks.push(context("No scheduled tasks. Ask Claude to create one in a conversation."));
  }
  for (const schedule of schedules.slice(0, 10)) {
    const prompt = redact(schedule.prompt).replace(/</g, "&lt;").replace(/>/g, "&gt;").slice(0, 200);
    blocks.push(
      section(
        `${describe(schedule)}${schedule.enabled ? "" : " · paused"}\n> ${prompt}`,
      ),
    );
    blocks.push(
      actions(
        button({
          actionId: schedule.enabled
            ? HOME_SCHEDULE_PAUSE_ACTION_ID
            : HOME_SCHEDULE_RESUME_ACTION_ID,
          text: schedule.enabled ? "Pause" : "Resume",
          value: schedule.id,
        }),
        button({
          actionId: HOME_SCHEDULE_DELETE_ACTION_ID,
          text: "Delete",
          style: "danger",
          value: schedule.id,
          confirm: {
            title: "Delete scheduled task?",
            text: "This deletes this scheduled task. It cannot be undone.",
            confirm: "Delete",
            deny: "Cancel",
          },
        }),
      ),
    );
  }
  return blocks;
}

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
    case "not_connected": {
      const blocks: types.KnownBlock[] = [
        section("*Claude account*\nNot connected."),
        context(
          "Get a token with `claude setup-token` on your computer, or use a Claude Console API key. Then press *Connect*.",
        ),
      ];
      if (state.allowed.has("oauth")) {
        blocks.push(context(SUBSCRIPTION_TERMS_WARNING));
      }
      blocks.push(context(POLICY_AGREEMENT_TEXT));
      blocks.push(
        actions(
          button({
            actionId: HOME_CONNECT_ACTION_ID,
            text: "Connect",
            style: "primary",
            value: "connect",
          }),
        ),
      );
      return blocks;
    }

    case "connected": {
      const saved = formatSavedAt(credential.savedAt);
      const what =
        credential.kind === "oauth_token"
          ? "Connected with a Claude subscription token."
          : "Connected with an API key.";
      const preview = `Token \`${safePreview(credential.masked)}\``;
      const blocks: types.KnownBlock[] = [
        section(`*Claude account*\n${what}`),
        context(saved ? `${preview} · saved ${saved}` : preview),
      ];
      if (credential.kind === "oauth_token") {
        blocks.push(context(SUBSCRIPTION_TERMS_WARNING));
      }
      blocks.push(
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
      );
      return blocks;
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

function effortBlocks(state: HomeState): types.KnownBlock[] {
  const effort = state.effort;
  if (effort === undefined) return [];
  const options = [
    { text: { type: "plain_text" as const, text: "Default" }, value: "default" },
    ...EFFORT_LEVELS.map((level) => ({
      text: { type: "plain_text" as const, text: effortDisplayName(level) },
      value: level,
    })),
  ];
  const currentValue = effort.current ?? "default";
  const initial = options.find((option) => option.value === currentValue);
  return [
    section(
      `*Effort*\n${effortDisplayName(effort.current)}${effort.usingDefault ? " (default)" : ""}`,
    ),
    {
      type: "actions",
      block_id: HOME_EFFORT_BLOCK_ID,
      elements: [
        {
          type: "static_select",
          action_id: HOME_EFFORT_SELECT_ACTION_ID,
          placeholder: { type: "plain_text", text: "Pick effort" },
          options,
          ...(initial ? { initial_option: initial } : {}),
        },
      ],
    },
  ];
}

function connectorBlocks(state: HomeState): types.KnownBlock[] {
  const connectors = state.connectors;
  if (connectors === undefined) return [];
  const blocks: types.KnownBlock[] = [
    section(`*Connectors*\n${connectors.length} remote MCP connector(s)`),
  ];
  if (connectors.length === 0) {
    blocks.push(
      context(
        "No connectors yet. Add an HTTPS MCP server; its tools ask for your approval before each call unless they are read-only or you choose Always allow.",
      ),
    );
  }
  for (const connector of connectors.slice(0, 5)) {
    const header = connector.readable
      ? `${connector.name} · ${connector.transport} · ${connector.enabled ? "enabled" : "disabled"} · ${connector.url}`
      : `${connector.name} · unreadable (replace or remove)`;
    blocks.push(section(`• ${redact(header).slice(0, 500)}`));
    blocks.push(
      actions(
        button({
          actionId: HOME_CONNECTOR_TOGGLE_ACTION_ID,
          text: connector.enabled ? "Disable" : "Enable",
          value: connector.id,
        }),
        button({
          actionId: HOME_CONNECTOR_REMOVE_ACTION_ID,
          text: "Remove",
          style: "danger",
          value: connector.id,
          confirm: {
            title: "Remove connector?",
            text: "This removes the connector and its saved secret from your account.",
            confirm: "Remove",
            deny: "Cancel",
          },
        }),
      ),
    );
  }
  if (connectors.length > 5) {
    blocks.push(context(`…and ${connectors.length - 5} more; use \`!connectors\` to manage them all.`));
  }
  blocks.push(
    actions(
      button({
        actionId: HOME_CONNECTOR_ADD_ACTION_ID,
        text: "Add connector",
        style: "primary",
        value: "add",
      }),
    ),
  );
  return blocks;
}

function slackBlocks(state: HomeState): types.KnownBlock[] {
  if (state.slack === undefined) return [];
  try {
    return slackAccountBlocks(state.slack);
  } catch {
    return [];
  }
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
      "`/claude-login` connect · `/claude-logout` disconnect & pause schedules · `/claude-reset` clear sessions · " +
        "`/claude-model` pick a model · `!help` every command · `!model` pick a model · " +
        "`!effort low|medium|high|xhigh|max|default` effort · `!configure` channel settings · " +
        "`!stats` usage (and `!stats on|off|full`) · `!budget` monthly budget · `!stop` stop a run · " +
        "`!memory` / `!memory forget <id>` / `!memory clear` · " +
        "`!tasks` / `!tasks pause|resume|delete <id>` · `!connectors` · `!skills` · " +
        "`!knowledge` · `!research <question>` · `!status` · `!restart` · `!fork <prompt>` · " +
        "`!slack` / `!slack connect` / `!slack disconnect` · `!mute` / `!unmute`.",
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
  add(() => effortBlocks(state));
  add(() => sessionsBlocks(state));
  add(() => connectorBlocks(state));
  add(() => slackBlocks(state));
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
  add(() => memoryBlocks(state));
  add(() => scheduleBlocks(state));
  add(helpBlocks);

  // Slack allows at most 100 blocks in a Home view; the cap is explicit and
  // sections are ordered so the important controls are never pushed out.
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
