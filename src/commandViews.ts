/** Pure text/Block Kit helpers for `!help`, `!memory`, `!tasks`, etc. */

import type { types } from "@slack/bolt";

import { EFFORT_LEVELS, effortDisplayName, type EffortLevel } from "./effort.js";
import type { MemoryList } from "./memory.js";
import { describe, type Schedule } from "./schedules.js";
import { neutraliseMentions, truncateText } from "./slackText.js";

export const MEMORY_CLEAR_PERSONAL_ACTION_ID = "claude_memory_clear_personal";
export const MEMORY_CLEAR_CHANNEL_ACTION_ID = "claude_memory_clear_channel";

export const HELP_TEXT = [
  "*Claude commands*",
  "",
  "*Slash commands*",
  "• `/claude-login` — connect or replace your Claude credential",
  "• `/claude-logout` — delete your Claude credential and pause your scheduled tasks",
  "• `/claude-reset` — forget every thread session you own",
  "• `/claude-model` — pick or set the model your messages use",
  "",
  "*Text commands* (send as the whole message, or alongside an `@Claude` mention)",
  "• `!help` — show this list",
  "• `!model` — pick your model; `!model <name|default>` sets or resets it; a leading `--model <name>` overrides it for that run",
  "• `!effort` — pick your effort level; `!effort low|medium|high|xhigh|max|default` sets or resets it",
  "• `!stats` — your usage; `!stats on|off|full` sets the footer; `!stats all` is admin-only",
  "• `!budget` — show monthly budgets; `!budget <usd>` sets a personal monthly limit; `!budget off` clears it",
  "• `!stop` — stop the run you started in that thread",
  "• `!memory` — list your personal notes (add `channel` for this channel's notes)",
  "• `!memory forget <id>` — remove one of your notes (exact id, or an unambiguous prefix of at least 6 characters)",
  "• `!memory clear` — clear notes (with confirmation)",
  "• `!facts` — list the workspace facts every run sees; admins add one with `workspace fact: <text>` (or `!facts add <text>`), and use `!facts remove <id>` / `!facts clear`",
  "• `!configure` — open this channel's settings modal from a button (instructions, default model/effort, participation, monthly budget); by default only a workspace admin can change the instructions",
  "• `!mute` / `!unmute` — mute or unmute this thread for 24 hours (thread starter, someone Claude answered there, or an admin)",
  "• `!connectors` — list, add, enable, disable and remove your remote MCP connectors",
  "• `!slack` / `!slack status` — your Slack account for Slack's hosted MCP tools; `!slack connect` sends you a private link; `!slack disconnect` revokes and deletes it",
  "• `!skills` — list bundled skills and skills in your workspace (`skills/<name>/SKILL.md`)",
  "• `!knowledge` — list this channel's knowledge files; `!knowledge add` with an attachment adds one; `!knowledge remove <id>` removes one",
  "• `!research <question>` — multi-source research with cited sources: a report file plus a short summary",
  "• `!status` — model, effort, context/session, connectors and budget",
  "• `!restart` — start a fresh session on your next message in this thread",
  "• `!fork <prompt>` — fork this thread's session into a new thread (only your own session)",
  "• `!tasks` — list your scheduled tasks",
  "• `!tasks pause <id>` / `!tasks resume <id>` / `!tasks delete <id>` — manage only your own tasks (exact id or an unambiguous prefix of at least 6 characters)",
].join("\n");

export function effortCurrentText(args: {
  current: EffortLevel | null;
  usingDefault: boolean;
}): string {
  return (
    `Your effort is *${effortDisplayName(args.current)}*${args.usingDefault ? " (default)" : ""}. ` +
    `Use ${EFFORT_LEVELS.map((level) => `\`${level}\``).join(", ")} or \`default\`.`
  );
}

export function effortSavedText(level: EffortLevel | null): string {
  if (!level) return ":rewind: Effort is back to the default for you.";
  return `:white_check_mark: Saved. Your messages now run at effort \`${level}\`.`;
}

export function effortPickerBlocks(current: EffortLevel | null): types.KnownBlock[] {
  const options = [
    { text: { type: "plain_text" as const, text: "Default" }, value: "default" },
    ...EFFORT_LEVELS.map((level) => ({
      text: { type: "plain_text" as const, text: effortDisplayName(level) },
      value: level,
    })),
  ];
  const initial = options.find((option) => option.value === (current ?? "default"));
  return [
    {
      type: "actions",
      elements: [
        {
          type: "static_select",
          action_id: "claude_effort_select",
          placeholder: { type: "plain_text", text: "Pick effort" },
          options,
          ...(initial ? { initial_option: initial } : {}),
        },
      ],
    },
  ];
}

function safeNoteText(text: string, max = 300): string {
  return truncateText(
    neutraliseMentions(text).text.replace(/</g, "&lt;").replace(/>/g, "&gt;"),
    max,
  );
}

function memorySection(title: string, list: MemoryList): types.KnownBlock[] {
  const blocks: types.KnownBlock[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${title}* (${list.entries.length})`,
      },
    },
  ];
  if (list.unreadable > 0) {
    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `${list.unreadable} unreadable note(s) were skipped.`,
        },
      ],
    });
  }
  if (list.entries.length === 0) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: "No saved notes." }],
    });
    return blocks;
  }
  for (const entry of list.entries.slice(-20)) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `• ${safeNoteText(entry.text)}  \`${entry.id}\``,
      },
    });
  }
  if (list.entries.length > 20) {
    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `${list.entries.length - 20} older note(s) are not shown; use \`!memory forget <id>\` with an id from here.`,
        },
      ],
    });
  }
  return blocks;
}

/** `!facts` list: every fact with its id, newest last. */
export function factsListBlocks(args: {
  list: MemoryList;
  isAdmin: boolean;
}): { text: string; blocks: types.KnownBlock[] } {
  const { list, isAdmin } = args;
  const blocks: types.KnownBlock[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*Workspace facts* (${list.entries.length}) — Claude sees these in every conversation.`,
      },
    },
  ];
  if (list.unreadable > 0) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `${list.unreadable} unreadable fact(s) were skipped.` }],
    });
  }
  if (list.entries.length === 0) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: "No workspace facts yet." }],
    });
  }
  const shown = list.entries.slice(-40);
  for (const entry of shown) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `• ${safeNoteText(entry.text, 500)}  \`${entry.id.slice(0, 8)}\`` },
    });
  }
  if (list.entries.length > shown.length) {
    blocks.push({
      type: "context",
      elements: [
        { type: "mrkdwn", text: `${list.entries.length - shown.length} older fact(s) are not shown.` },
      ],
    });
  }
  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: isAdmin
          ? "Add: `workspace fact: <text>` · Remove: `!facts remove <id>` · Remove all: `!facts clear`"
          : "Only bot admins can add or remove workspace facts.",
      },
    ],
  });
  return { text: `Workspace facts (${list.entries.length})`, blocks };
}

export function memoryListBlocks(args: {
  personal: MemoryList;
  channel?: MemoryList;
}): { text: string; blocks: types.KnownBlock[] } {
  const blocks: types.KnownBlock[] = [
    ...memorySection("Your personal notes", args.personal),
  ];
  if (args.channel) {
    blocks.push({ type: "divider" }, ...memorySection("This channel's notes", args.channel));
  }
  return { text: "Your saved notes", blocks };
}

export function clearMemoryBlocks(args: {
  channelAllowed: boolean;
}): types.KnownBlock[] {
  const elements: types.ActionsBlockElement[] = [
    {
      type: "button",
      action_id: MEMORY_CLEAR_PERSONAL_ACTION_ID,
      style: "danger",
      text: { type: "plain_text", text: "Clear personal notes" },
      value: "personal",
      confirm: {
        title: { type: "plain_text", text: "Clear personal notes?" },
        text: {
          type: "plain_text",
          text: "This deletes every personal note you saved.",
        },
        confirm: { type: "plain_text", text: "Clear" },
        deny: { type: "plain_text", text: "Cancel" },
      },
    },
  ];
  if (args.channelAllowed) {
    elements.push({
      type: "button",
      action_id: MEMORY_CLEAR_CHANNEL_ACTION_ID,
      style: "danger",
      text: { type: "plain_text", text: "Clear channel notes" },
      value: "channel",
      confirm: {
        title: { type: "plain_text", text: "Clear channel notes?" },
        text: {
          type: "plain_text",
          text: "This deletes every saved note for this channel.",
        },
        confirm: { type: "plain_text", text: "Clear" },
        deny: { type: "plain_text", text: "Cancel" },
      },
    });
  }
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "Choose which notes to clear. This cannot be undone.",
      },
    },
    { type: "actions", elements },
  ];
}

export function tasksListText(schedules: readonly Schedule[], now = new Date()): string {
  if (schedules.length === 0) {
    return "You have no scheduled tasks. Ask Claude to create one in a DM or channel.";
  }
  const lines = schedules.slice(0, 20).map((schedule) => {
    const prompt = safeNoteText(schedule.prompt, 120);
    const status = schedule.enabled ? "" : " · paused";
    return `• \`${schedule.id}\` — ${describe(schedule, now)}${status}\n  > ${prompt}`;
  });
  if (schedules.length > 20) {
    lines.push(`…and ${schedules.length - 20} more.`);
  }
  return `*Your scheduled tasks* (${schedules.length})\n${lines.join("\n")}`;
}
