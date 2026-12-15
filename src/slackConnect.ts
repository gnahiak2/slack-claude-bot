/**
 * "Slack account" UI: the App Home section, `!slack` replies and the private
 * message that carries a Connect link.
 *
 * The connect link is only ever delivered to the person who asked for it: an
 * ephemeral message in the channel (or the DM) or, when Home actions run with
 * no response channel, a DM from the bot. It is never posted publicly.
 */

import type { types } from "@slack/bolt";

import { redact } from "./redact.js";
import type { SlackTokenStatus } from "./slackUserTokens.js";

export const HOME_SLACK_CONNECT_ACTION_ID = "claude_home_slack_connect";
export const HOME_SLACK_DISCONNECT_ACTION_ID = "claude_home_slack_disconnect";
export const SLACK_CONNECT_ACTION_ID = "claude_slack_connect";

export interface SlackAccountState {
  /** False when the operator did not configure the feature. */
  enabled: boolean;
  status: SlackTokenStatus;
}

function section(text: string): types.KnownBlock {
  return { type: "section", text: { type: "mrkdwn", text: redact(text) } };
}

function context(text: string): types.KnownBlock {
  return { type: "context", elements: [{ type: "mrkdwn", text: redact(text) }] };
}

function button(args: {
  actionId: string;
  text: string;
  style?: "primary" | "danger";
  value?: string;
  url?: string;
  confirm?: { title: string; text: string; confirm: string; deny: string };
}): types.Button {
  return {
    type: "button",
    action_id: args.actionId,
    text: { type: "plain_text", text: args.text.slice(0, 75) },
    ...(args.style ? { style: args.style } : {}),
    ...(args.value ? { value: args.value } : {}),
    ...(args.url ? { url: args.url } : {}),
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
  title: "Disconnect Slack?",
  text: "This revokes the Slack token this bot holds for you and deletes it.",
  confirm: "Disconnect",
  deny: "Cancel",
} as const;

/** One plain line describing the connection (also used by `!status`). */
export function slackStatusLine(state: SlackAccountState): string {
  if (!state.enabled) return "Slack account: not available on this deployment.";
  const status = state.status;
  if (status.state === "disconnected") return "Slack account: not connected.";
  if (status.state === "unreadable") {
    return "Slack account: your stored Slack token can't be read; disconnect and connect again.";
  }
  const granted = status.scopes.length;
  const missing = status.missingScopes.length;
  const scopeText =
    missing === 0 ? `${granted} scopes granted` : `${granted} scopes granted, ${missing} missing`;
  const expiry =
    status.expiresAt === null
      ? ""
      : status.expiring
        ? " · refreshing on next use"
        : " · expiring soon";
  return `Slack account: connected as you (${scopeText})${expiry}.`;
}

/** The Home tab's Slack section: no private names, no memory contents. */
export function slackAccountBlocks(state: SlackAccountState): types.KnownBlock[] {
  if (!state.enabled) return [];
  const status = state.status;

  if (status.state === "disconnected") {
    return [
      section("*Slack account*\nNot connected."),
      context(
        "Connect your own Slack account to search and read Slack as you. The bot keeps your Slack token encrypted; your Claude runs never see it. Slack must approve this app for its MCP server first.",
      ),
      {
        type: "actions",
        elements: [
          button({
            actionId: HOME_SLACK_CONNECT_ACTION_ID,
            text: "Connect Slack",
            style: "primary",
            value: "connect",
          }),
        ],
      },
    ];
  }

  if (status.state === "unreadable") {
    return [
      section(
        "*Slack account*\nUnavailable. Your stored Slack token couldn't be read; disconnect and connect again.",
      ),
      {
        type: "actions",
        elements: [
          button({
            actionId: HOME_SLACK_CONNECT_ACTION_ID,
            text: "Connect Slack",
            style: "primary",
            value: "connect",
          }),
          button({
            actionId: HOME_SLACK_DISCONNECT_ACTION_ID,
            text: "Disconnect",
            style: "danger",
            value: "disconnect",
            confirm: DISCONNECT_CONFIRM,
          }),
        ],
      },
    ];
  }

  const blocks: types.KnownBlock[] = [
    section(
      `*Slack account*\nConnected as you, with ${status.scopes.length} scope(s). ` +
        "I can search, read, and (with your approval) write in Slack as you.",
    ),
  ];
  if (status.missingScopes.length > 0) {
    blocks.push(
      context(
        `Missing ${status.missingScopes.length} scope(s) (${status.missingScopes
          .slice(0, 8)
          .map((scope) => `\`${scope.replace(/[`<>]/g, "")}\``)
          .join(", ")}${status.missingScopes.length > 8 ? ", …" : ""}). Some tools won't work; connect again to grant them.`,
      ),
    );
  }
  if (status.expiring && !status.canRefresh) {
    blocks.push(context("This connection is about to expire; connect again to renew it."));
  }
  blocks.push({
    type: "actions",
    elements: [
      button({
        actionId: HOME_SLACK_CONNECT_ACTION_ID,
        text: "Reconnect",
        value: "connect",
      }),
      button({
        actionId: HOME_SLACK_DISCONNECT_ACTION_ID,
        text: "Disconnect",
        style: "danger",
        value: "disconnect",
        confirm: DISCONNECT_CONFIRM,
      }),
    ],
  });
  return blocks;
}

/**
 * The private message that carries the authorization link. A plain URL button
 * keeps the link out of the message text (so it cannot be copied into a public
 * channel by an unfurl) and Slack marks it as external.
 */
export function slackConnectMessage(url: string): { text: string; blocks: types.KnownBlock[] } {
  const safeUrl = /^https:\/\/[^\s]+$/.test(url) ? url : "";
  return {
    text: "Connect your Slack account: open the link to authorise this app to act as you.",
    blocks: [
      section(
        "*Connect your Slack account*\nThis lets me search and read Slack as you, and do writes only after you approve them.",
      ),
      context(
        "The link works once, expires in 10 minutes, and is tied to you. Only you can use it.",
      ),
      ...(safeUrl.length > 0
        ? [
            {
              type: "actions" as const,
              elements: [
                button({
                  actionId: SLACK_CONNECT_ACTION_ID,
                  text: "Open Slack authorisation",
                  style: "primary",
                  url: safeUrl,
                }),
              ],
            },
          ]
        : [context("The connect link is not configured on this deployment.")]),
    ],
  };
}

/** `!slack` reply: status plus what to do next. */
export function slackCommandReply(state: SlackAccountState): {
  text: string;
  blocks: types.KnownBlock[];
} {
  const line = slackStatusLine(state);
  if (!state.enabled) {
    return {
      text: line,
      blocks: [
        section(
          "*Slack account*\nSlack's hosted MCP server is not configured on this deployment, so these tools are off.",
        ),
      ],
    };
  }
  if (state.status.state === "disconnected" || state.status.state === "unreadable") {
    return {
      text: line,
      blocks: [
        section(
          state.status.state === "unreadable"
            ? "*Slack account*\nYour stored Slack token can't be read. Disconnect, then connect again."
            : "*Slack account*\nNot connected.",
        ),
        context("Use `!slack connect` and I'll send you a private link."),
      ],
    };
  }
  return {
    text: line,
    blocks: [
      section(`*Slack account*\nConnected as you, with ${state.status.scopes.length} scope(s).`),
      context(
        "`!slack disconnect` revokes and deletes it. Private content is only available in your DM with me; every write asks for your approval.",
      ),
    ],
  };
}

/** What `!help` and the Home help line say about the new command. */
export function slackHelpLine(): string {
  return "`!slack` / `!slack connect` / `!slack disconnect` — your Slack account for Slack's hosted MCP tools";
}

/** Short status for `!status`. */
export function slackStatusText(state: SlackAccountState): string {
  return slackStatusLine(state);
}
