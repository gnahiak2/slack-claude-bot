/**
 * Performance and usage stats, and everything that renders them.
 *
 * Two outputs share the same numbers and formatting:
 *
 *  - the one-line footer under a finished answer (`_done in 1m 3s · Opus 5.5 ·
 *    84 tok/s · 12.3k in · 2.1k out · $0.04_`), and
 *  - the `!stats` card / App Home "Usage" section (today, last 7 days, all
 *    time), with a 7-day output-token sparkline.
 *
 * Everything here is pure: the caller reads the stores, resolves who may see a
 * cost, and passes plain numbers in. Every dynamic string goes through
 * `redact()` before it is rendered.
 *
 * Cost policy (`SHOW_COST`, default `api`): an API key is billed per token, so
 * its cost is real. A Claude subscription (`claude setup-token`) is not billed
 * per token, so its "cost" is notional and hidden by default. Subscription and
 * billed cost are tracked in separate buckets in usage.json for exactly this.
 */

import type { types } from "@slack/bolt";

import { formatDuration, truncate, cleanDynamic } from "./activity.js";
import type { CredentialKind } from "./credentials.js";
import type { AgentUsage } from "./events.js";
import { modelDisplayName } from "./models.js";
import { redact } from "./redact.js";
import { isSafeSlackId } from "./store.js";
import { averageTps } from "./tps.js";
import type { UsageTotals } from "./usage.js";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** `STATS_FOOTER`: how much of the stats line to show. */
export type FooterMode = "compact" | "full" | "off";

export const DEFAULT_FOOTER_MODE: FooterMode = "compact";
export const FOOTER_MODES: readonly FooterMode[] = ["compact", "full", "off"];

/** `STATS_FOOTER=compact|full|off`; anything else keeps the default. */
export function parseFooterMode(raw: string | undefined): FooterMode {
  const value = (raw ?? "").trim().toLowerCase();
  if (isFooterMode(value)) return value;
  return DEFAULT_FOOTER_MODE;
}

/** True for the three footer modes (the client sends the value back). */
export function isFooterMode(value: unknown): value is FooterMode {
  return value === "compact" || value === "full" || value === "off";
}

/** `SHOW_COST`: who sees a cost in the footer and in the stats card. */
export type ShowCostMode = "api" | "always" | "never";

export const DEFAULT_SHOW_COST: ShowCostMode = "api";

/** `SHOW_COST=api|always|never`; anything else keeps the default. */
export function parseShowCostMode(raw: string | undefined): ShowCostMode {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "always" || value === "never") return value;
  return DEFAULT_SHOW_COST;
}

/**
 * A `!stats` argument as a footer preference: `on` (compact), `full`, `off`
 * (`none` too). Null when the argument is not a footer setting.
 */
export function parseFooterPreference(raw: string): FooterMode | null {
  const value = raw.trim().toLowerCase();
  if (value === "on" || value === "compact" || value === "default") return "compact";
  if (value === "full") return "full";
  if (value === "off" || value === "none") return "off";
  return null;
}

/** Short label for the Home picker and the `!stats` confirmation. */
export function footerModeLabel(mode: FooterMode): string {
  switch (mode) {
    case "full":
      return "Full";
    case "off":
      return "Off";
    default:
      return "Compact";
  }
}

/** `!stats on|off|full` acknowledgement. */
export function footerSavedText(mode: FooterMode): string {
  switch (mode) {
    case "full":
      return (
        ":white_check_mark: Stats footer is now *full*: the done line adds turns, " +
        "API time and a per-model breakdown when more than one model ran."
      );
    case "off":
      return ":white_check_mark: Stats footer is off. Answers end without the stats line.";
    default:
      return (
        ":white_check_mark: Stats footer is now *compact*: " +
        "`_done in 1m 3s · Opus 5.5 · 84 tok/s · 12.3k in · 2.1k out · $0.04_`."
      );
  }
}

/**
 * Whether a cost may be shown at all: `never` hides it, `api` shows it only for
 * a billed API key, `always` shows it for either credential.
 */
export function showCostEnabled(
  mode: ShowCostMode,
  kind: CredentialKind | null,
): boolean {
  switch (mode) {
    case "never":
      return false;
    case "always":
      return true;
    default:
      return kind === "api_key";
  }
}

/**
 * The cost to display for one totals bucket, or null to hide it.
 *
 * Billed cost and notional (subscription) cost are separate buckets, so an
 * API-key user is never shown a made-up subscription figure and vice versa.
 */
export function costFor(
  totals: UsageTotals,
  mode: ShowCostMode,
  kind: CredentialKind | null,
): number | null {
  if (!showCostEnabled(mode, kind)) return null;
  if (kind === "api_key") return totals.costUsd;
  if (kind === "oauth_token") return totals.notionalCostUsd;
  return totals.costUsd + totals.notionalCostUsd;
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

/** `950`, `12.3k`, `1.2M`: short enough for a footer, honest at every scale. */
export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  const value = Math.round(count);
  if (value < 1000) return String(value);
  if (value < 999_950) return `${trimZero((value / 1000).toFixed(1))}k`;
  return `${trimZero((value / 1_000_000).toFixed(1))}M`;
}

function trimZero(text: string): string {
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

/** `$0.04`, `< $0.01` (as `<$0.01`) or null when there is no cost to show. */
export function formatCostUsd(cost: number | null | undefined): string | null {
  if (cost === null || cost === undefined || !Number.isFinite(cost)) return null;
  if (cost <= 0) return "$0.00";
  if (cost < 0.01) return "<$0.01";
  return `$${cost.toFixed(2)}`;
}

/** `84 tok/s`; null when there is no usable rate (< 0.1 tok/s included). */
export function formatRate(tokensPerSecond: number | null | undefined): string | null {
  if (
    tokensPerSecond === null ||
    tokensPerSecond === undefined ||
    !Number.isFinite(tokensPerSecond) ||
    tokensPerSecond <= 0
  ) {
    return null;
  }
  const rounded =
    tokensPerSecond >= 10
      ? Math.round(tokensPerSecond)
      : Math.round(tokensPerSecond * 10) / 10;
  if (rounded <= 0) return null;
  return `${rounded} tok/s`;
}

/** Average tokens per second of a totals bucket (its measured generation time). */
export function averageTpsOf(totals: UsageTotals): number | null {
  if (totals.generationMs <= 0 || totals.timedOutputTokens <= 0) return null;
  return (totals.timedOutputTokens * 1000) / totals.generationMs;
}

// ---------------------------------------------------------------------------
// Done footer
// ---------------------------------------------------------------------------

export interface DoneFooterOptions {
  /** Token usage and generation timing for this run. */
  usage?: AgentUsage | null;
  /** `STATS_FOOTER` or the user's `!stats` preference. Default compact. */
  mode?: FooterMode;
  /** SHOW_COST resolved against the credential that ran (see showCostEnabled). */
  showCost?: boolean;
}

/**
 * The context line closing a finished answer.
 *
 *   compact  `_done in 1m 3s · Opus 5.5 · 84 tok/s · 12.3k in · 2.1k out · $0.04_`
 *   full     + turns, API time and a per-model breakdown (several models only)
 *   off      '' (no footer line at all)
 */
export function doneFooter(
  elapsedMs: number,
  model: string,
  options: DoneFooterOptions = {},
): string {
  const mode = options.mode ?? DEFAULT_FOOTER_MODE;
  if (mode === "off") return "";

  const shown = truncate(cleanDynamic(redact(modelDisplayName(model))), 40) || "unknown";
  const parts: string[] = [`done in ${formatDuration(elapsedMs)}`, shown];
  const usage = options.usage ?? null;

  const rate = formatRate(averageTps(usage));
  if (rate !== null) parts.push(rate);

  if (usage !== null) {
    if (usage.inputTokens > 0) {
      parts.push(`${formatTokenCount(usage.inputTokens)} in`);
    }
    if (usage.outputTokens > 0) {
      parts.push(`${formatTokenCount(usage.outputTokens)} out`);
    }
    if (usage.cacheReadTokens > 0) {
      parts.push(`${formatTokenCount(usage.cacheReadTokens)} cached`);
    }
    if (options.showCost === true) {
      const cost = formatCostUsd(usage.costUsd);
      if (cost !== null) parts.push(cost);
    }
  }

  if (mode === "full" && usage !== null) {
    if (usage.turns !== null && usage.turns > 0) {
      parts.push(`${usage.turns} ${usage.turns === 1 ? "turn" : "turns"}`);
    }
    if (usage.apiDurationMs !== null && usage.apiDurationMs > 0) {
      parts.push(`${formatDuration(usage.apiDurationMs)} api`);
    }
    // Only worth the room when a subagent brought in a second model.
    if (usage.models.length > 1) {
      for (const entry of usage.models) {
        const name = truncate(cleanDynamic(redact(modelDisplayName(entry.model))), 32) || "model";
        parts.push(`${name}: ${formatTokenCount(entry.outputTokens)} out`);
      }
    }
  }

  return `_${redact(parts.join(" · "))}_`;
}

// ---------------------------------------------------------------------------
// Stats card and App Home usage section
// ---------------------------------------------------------------------------

/** One line of the stats card: a label, its totals and its resolved cost. */
export interface StatsRow {
  /** `Today`, `Last 7 days`, `All time`. */
  label: string;
  totals: UsageTotals;
  /** Cost to show for this row (null hides it: SHOW_COST said so). */
  costUsd: number | null;
}

/** `*Today* · 3 runs · 12.3k in · 2.1k out · 84 tok/s · $0.04` */
export function statsRowLine(row: StatsRow): string {
  const totals = row.totals;
  const parts = [
    `${formatTokenCount(totals.inputTokens)} in`,
    `${formatTokenCount(totals.outputTokens)} out`,
  ];
  const rate = formatRate(averageTpsOf(totals));
  if (rate !== null) parts.push(rate);
  const cost = formatCostUsd(row.costUsd);
  if (cost !== null) parts.push(cost);
  const runs = `${totals.runs} ${totals.runs === 1 ? "run" : "runs"}`;
  return redact(`*${row.label}* · ${runs} · ${parts.join(" · ")}`);
}

/** The most-used model line, or nothing when the user has no runs. */
function topModelLine(model: string | null): string | null {
  if (model === null) return null;
  const shown = cleanDynamic(redact(modelDisplayName(model)));
  if (shown.length === 0) return null;
  return `Most used: ${shown}`;
}

export interface StatsCardOptions {
  rows: StatsRow[];
  /** Full id of the most used model. */
  topModel: string | null;
  /** Output tokens per day, oldest first, for the sparkline. */
  spark?: readonly number[];
  /** Heading line (mrkdwn). */
  title?: string;
}

/** The `!stats` card: three rows, the top model and a 7-day sparkline. */
export function statsCardBlocks(options: StatsCardOptions): types.KnownBlock[] {
  const lines: string[] = [redact(options.title ?? "*Your Claude usage*")];
  for (const row of options.rows) lines.push(statsRowLine(row));
  const top = topModelLine(options.topModel);
  if (top !== null) lines.push(redact(top));

  const blocks: types.KnownBlock[] = [
    { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
  ];

  const spark = options.spark;
  if (spark !== undefined && spark.length > 0) blocks.push(contextBlock(sparkCaption(spark)));
  return blocks;
}

/** Slack ids for the Home usage section (the caller owns them, like the picker). */
export function footerSelectElement(
  current: FooterMode,
  actionId: string,
): types.StaticSelect {
  const options: types.PlainTextOption[] = FOOTER_MODES.map((mode) => ({
    text: { type: "plain_text", text: footerModeLabel(mode) },
    value: mode,
  }));
  const initial = options.find((option) => option.value === current);
  return {
    type: "static_select",
    action_id: actionId,
    placeholder: { type: "plain_text", text: "Stats footer" },
    options,
    ...(initial ? { initial_option: initial } : {}),
  };
}

export interface UsageSectionOptions {
  rows: StatsRow[];
  topModel: string | null;
  spark: readonly number[];
  footer: FooterMode;
  /** True when the user never picked a footer mode themselves. */
  usingDefault: boolean;
  actionId: string;
  blockId: string;
}

/** The App Home "Usage" section: the same rows, a sparkline and the footer picker. */
export function usageBlocks(options: UsageSectionOptions): types.KnownBlock[] {
  const lines: string[] = ["*Usage*"];
  for (const row of options.rows) lines.push(statsRowLine(row));
  const top = topModelLine(options.topModel);
  if (top !== null) lines.push(redact(top));

  const footerLine =
    `*Stats footer*\n${footerModeLabel(options.footer)}` +
    (options.usingDefault ? " (default)" : "");

  return [
    { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
    contextBlock(sparkCaption(options.spark)),
    { type: "section", text: { type: "mrkdwn", text: redact(footerLine) } },
    {
      type: "actions",
      block_id: options.blockId,
      elements: [footerSelectElement(options.footer, options.actionId)],
    },
  ];
}

function contextBlock(text: string): types.KnownBlock {
  return {
    type: "context",
    elements: [{ type: "mrkdwn", text: redact(text) }],
  };
}

export interface WorkspaceStatsOptions {
  /** Workspace-wide totals, with the cost already resolved for the admin. */
  rows: StatsRow[];
  /** Top users by tokens, highest first. */
  users: ReadonlyArray<{ userId: string; tokens: number }>;
  /** Users with any recorded usage. */
  userCount: number;
}

/** The admin `!stats all` card: workspace totals plus its heaviest users. */
export function workspaceStatsBlocks(
  options: WorkspaceStatsOptions,
): types.KnownBlock[] {
  const lines: string[] = [redact("*Workspace usage*")];
  for (const row of options.rows) lines.push(statsRowLine(row));
  const users = `${options.userCount} ${options.userCount === 1 ? "user" : "users"}`;
  lines.push(redact(`${users} with recorded runs.`));

  const blocks: types.KnownBlock[] = [
    { type: "section", text: { type: "mrkdwn", text: lines.join("\n") } },
  ];

  // A user id is rendered as a mention, so only a strict id may reach it.
  const top = options.users.filter((entry) => isSafeSlackId(entry.userId));
  if (top.length > 0) {
    const rows = top.map(
      (entry, index) =>
        `${index + 1}. <@${entry.userId}> · ${formatTokenCount(entry.tokens)}`,
    );
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: redact(`*Top users by tokens*\n${rows.join("\n")}`),
      },
    });
  }

  return blocks;
}

// ---------------------------------------------------------------------------
// Sparkline
// ---------------------------------------------------------------------------

/** The eight bar heights a sparkline picks from. */
export const SPARK_LEVELS: readonly string[] = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

/**
 * A one-line bar chart of the values, scaled to the largest one. Zero is the
 * baseline bar (`▁`); any positive value gets at least one visible step, so a
 * small day does not look like a day with no usage.
 */
export function sparkline(values: readonly number[]): string {
  const clean = values.map((value) =>
    Number.isFinite(value) && value > 0 ? Math.round(value) : 0,
  );
  const max = clean.reduce((highest, value) => Math.max(highest, value), 0);

  return clean
    .map((value) => {
      if (value <= 0) return SPARK_LEVELS[0] as string;
      const scaled = (value / max) * (SPARK_LEVELS.length - 1);
      const level = Math.max(1, Math.min(SPARK_LEVELS.length - 1, Math.round(scaled)));
      return SPARK_LEVELS[level] as string;
    })
    .join("");
}

/** `output tokens, last 7 days: ▁▂▃▄▅▆▇█` */
export function sparkCaption(values: readonly number[]): string {
  const bars = sparkline(values);
  if (bars.length === 0) return "";
  return `output tokens, last ${values.length} days: ${bars}`;
}

// ---------------------------------------------------------------------------
// Admin gating
// ---------------------------------------------------------------------------

/** Parse a comma-separated Slack user id list (`ALLOWED_SLACK_USER_IDS`, …). */
export function parseUserIdList(raw: string | undefined): Set<string> {
  return new Set(
    (raw ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0 && isSafeSlackId(part)),
  );
}

/**
 * Workspace-wide stats are admin-only: an empty `ADMIN_SLACK_USER_IDS` means
 * nobody, never everybody.
 */
export function canSeeWorkspaceStats(userId: string, admins: Set<string>): boolean {
  return admins.size > 0 && admins.has(userId);
}
