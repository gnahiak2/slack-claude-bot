/**
 * Pure permission rules and modal/view builders for channel settings
 * (`!configure`) and participation.
 *
 * Channel settings that any non-guest channel member may change:
 *   instructions, default model, default effort.
 * Settings that need a workspace admin or owner (users.info is_admin /
 * is_owner / is_primary_owner, verified server-side):
 *   participation = "auto", monthly budget.
 */

import type { types } from "@slack/bolt";

import type { ChannelConfig, ParticipationMode } from "./channelConfig.js";
import { EFFORT_LEVELS } from "./effort.js";
import { modelDisplayName, type ModelPolicy } from "./models.js";

export const CONFIGURE_ACTION_ID = "claude_configure_open";
export const CONFIGURE_SUBMIT_CALLBACK = "claude_configure_submit";

export const CFG_INSTRUCTIONS_BLOCK = "claude_cfg_instructions";
export const CFG_INSTRUCTIONS_ACTION = "claude_cfg_instructions_input";
export const CFG_MODEL_BLOCK = "claude_cfg_model";
export const CFG_MODEL_ACTION = "claude_cfg_model_select";
export const CFG_EFFORT_BLOCK = "claude_cfg_effort";
export const CFG_EFFORT_ACTION = "claude_cfg_effort_select";
export const CFG_PARTICIPATION_BLOCK = "claude_cfg_participation";
export const CFG_PARTICIPATION_ACTION = "claude_cfg_participation_select";
export const CFG_BUDGET_BLOCK = "claude_cfg_budget";
export const CFG_BUDGET_ACTION = "claude_cfg_budget_input";

/** Fields a workspace admin/owner is required to change. */
export function requiresAdminChange(
  current: Pick<ChannelConfig, "participation" | "monthlyBudgetUsd">,
  next: { participation: ParticipationMode; monthlyBudgetUsd: number | null },
): boolean {
  const touchesAuto =
    next.participation !== current.participation &&
    (next.participation === "auto" || current.participation === "auto");
  return touchesAuto || next.monthlyBudgetUsd !== current.monthlyBudgetUsd;
}

/** Admin/owner as reported by users.info; missing/ambiguous fields fail closed. */
export function isWorkspaceAdmin(user: {
  is_admin?: unknown;
  is_owner?: unknown;
  is_primary_owner?: unknown;
  deleted?: unknown;
}): boolean {
  if (!user || user.deleted === true) return false;
  return (
    user.is_admin === true ||
    user.is_owner === true ||
    user.is_primary_owner === true
  );
}

export function parseBudgetInput(raw: unknown): { ok: true; value: number | null } | { ok: false } {
  if (typeof raw !== "string") return { ok: false };
  const text = raw.trim().replace(/[$,\s]/g, "");
  if (text.length === 0) return { ok: true, value: null };
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return { ok: false };
  return { ok: true, value: Math.round(value * 100) / 100 };
}

/**
 * Modal shown from the `!configure` button. The channel is carried in
 * private_metadata only as a hint: every submission is re-verified against
 * Slack membership/admin status using body.user.id.
 */
export function configureModal(args: {
  channel: string;
  config: ChannelConfig;
  policy: ModelPolicy;
  adminsOnlyFieldsNote?: string;
}): types.ModalView {
  const { config, policy } = args;
  const modelOptions: Array<{ text: { type: "plain_text"; text: string }; value: string }> = [
    { text: { type: "plain_text", text: "Server default" }, value: "default" },
    ...policy.allowed.map((model) => ({
      text: { type: "plain_text" as const, text: modelDisplayName(model) },
      value: model,
    })),
  ];
  const currentModel =
    config.defaultModel && policy.allowed.includes(config.defaultModel)
      ? config.defaultModel
      : "default";

  const effortOptions = [
    { text: { type: "plain_text" as const, text: "Default" }, value: "default" },
    ...EFFORT_LEVELS.map((level) => ({
      text: { type: "plain_text" as const, text: level },
      value: level,
    })),
  ];

  const participationOptions = [
    { text: { type: "plain_text" as const, text: "Mention only (default)" }, value: "mention" },
    { text: { type: "plain_text" as const, text: "Thread replies where Claude answered" }, value: "thread" },
    { text: { type: "plain_text" as const, text: "Auto (answer top-level questions)" }, value: "auto" },
  ];

  const blocks: types.KnownBlock[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "Channel settings for this channel. Only non-guest members can open and change these; `auto` participation and the monthly budget also need a workspace admin or owner.",
      },
    },
    {
      type: "input",
      block_id: CFG_INSTRUCTIONS_BLOCK,
      optional: true,
      label: { type: "plain_text", text: `Custom instructions (max 3000 characters)` },
      element: {
        type: "plain_text_input",
        action_id: CFG_INSTRUCTIONS_ACTION,
        multiline: true,
        max_length: 3000,
        ...(config.instructions.length > 0 ? { initial_value: config.instructions } : {}),
      },
    },
    {
      type: "input",
      block_id: CFG_MODEL_BLOCK,
      optional: true,
      label: { type: "plain_text", text: "Default model in this channel (user preference wins)" },
      element: {
        type: "static_select",
        action_id: CFG_MODEL_ACTION,
        options: modelOptions,
        initial_option:
          modelOptions.find((option) => option.value === currentModel) ?? modelOptions[0]!,
      },
    },
    {
      type: "input",
      block_id: CFG_EFFORT_BLOCK,
      optional: true,
      label: { type: "plain_text", text: "Default effort in this channel (user preference wins)" },
      element: {
        type: "static_select",
        action_id: CFG_EFFORT_ACTION,
        options: effortOptions,
        initial_option:
          effortOptions.find((option) => option.value === (config.defaultEffort ?? "default")) ??
          effortOptions[0]!,
      },
    },
    {
      type: "input",
      block_id: CFG_PARTICIPATION_BLOCK,
      optional: true,
      label: { type: "plain_text", text: "Participation (auto needs an admin/owner)" },
      element: {
        type: "static_select",
        action_id: CFG_PARTICIPATION_ACTION,
        options: participationOptions,
        initial_option:
          participationOptions.find((option) => option.value === config.participation) ??
          participationOptions[0]!,
      },
    },
    {
      type: "input",
      block_id: CFG_BUDGET_BLOCK,
      optional: true,
      label: { type: "plain_text", text: "Monthly budget in USD, or blank for none (needs admin/owner)" },
      element: {
        type: "plain_text_input",
        action_id: CFG_BUDGET_ACTION,
        ...(config.monthlyBudgetUsd !== null
          ? { initial_value: String(config.monthlyBudgetUsd) }
          : {}),
      },
    },
  ];

  if (args.adminsOnlyFieldsNote) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: args.adminsOnlyFieldsNote }],
    });
  }

  return {
    type: "modal",
    callback_id: CONFIGURE_SUBMIT_CALLBACK,
    private_metadata: args.channel,
    title: { type: "plain_text", text: "Channel settings" },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks,
  };
}

export interface ConfigureFormValues {
  instructions: string | null;
  defaultModel: string;
  defaultEffort: string;
  participation: string;
  budgetRaw: string;
}

export function parseConfigureSubmit(
  values: Record<string, Record<string, { value?: string | null; selected_option?: { value?: string } | null }>>,
): ConfigureFormValues {
  const instructions =
    values[CFG_INSTRUCTIONS_BLOCK]?.[CFG_INSTRUCTIONS_ACTION]?.value ?? "";
  const model =
    values[CFG_MODEL_BLOCK]?.[CFG_MODEL_ACTION]?.selected_option?.value ?? "default";
  const effort =
    values[CFG_EFFORT_BLOCK]?.[CFG_EFFORT_ACTION]?.selected_option?.value ?? "default";
  const participation =
    values[CFG_PARTICIPATION_BLOCK]?.[CFG_PARTICIPATION_ACTION]?.selected_option?.value ??
    "mention";
  const budget = values[CFG_BUDGET_BLOCK]?.[CFG_BUDGET_ACTION]?.value ?? "";
  return {
    instructions: instructions.trim().length > 0 ? instructions : null,
    defaultModel: model,
    defaultEffort: effort,
    participation,
    budgetRaw: budget,
  };
}

export const PARTICIPATION_BUTTON_ACTION_ID = "claude_participation_configure";
export const CONFIGURE_BLOCKS_CHANNEL_NOTE =
  "Only non-guest channel members can change instructions, model and effort. Participation auto and the monthly budget additionally require a workspace admin or owner.";
