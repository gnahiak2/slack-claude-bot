import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import type { AgentUsage } from "../src/events.ts";
import {
  SPARK_LEVELS,
  canSeeWorkspaceStats,
  costFor,
  doneFooter,
  footerSavedText,
  formatCostUsd,
  formatRate,
  formatTokenCount,
  isFooterMode,
  parseFooterMode,
  parseFooterPreference,
  parseShowCostMode,
  parseUserIdList,
  showCostEnabled,
  sparkCaption,
  sparkline,
  statsCardBlocks,
  statsRowLine,
  usageBlocks,
  workspaceStatsBlocks,
  type StatsRow,
} from "../src/stats.ts";
import { emptyTotals, type UsageTotals } from "../src/usage.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function usage(overrides: Partial<AgentUsage> = {}): AgentUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: null,
    turns: null,
    apiDurationMs: null,
    generationMs: null,
    timedOutputTokens: null,
    models: [],
    ...overrides,
  };
}

/** The footer sample from the README: 84 tok/s, 12.3k in, 2.1k out, $0.04. */
const SAMPLE = usage({
  inputTokens: 12_345,
  outputTokens: 2_100,
  cacheReadTokens: 9_800,
  costUsd: 0.04,
  generationMs: 2_000,
  timedOutputTokens: 168,
});

function totals(overrides: Partial<UsageTotals> = {}): UsageTotals {
  return { ...emptyTotals(), ...overrides };
}

function blockText(blocks: unknown): string {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        if (key === "text" && typeof item === "string") found.push(item);
        else walk(item);
      }
    }
  };
  walk(blocks);
  return found.join("\n");
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

test("stats: token counts stay short at every scale", () => {
  assert.equal(formatTokenCount(0), "0");
  assert.equal(formatTokenCount(-5), "0");
  assert.equal(formatTokenCount(950), "950");
  assert.equal(formatTokenCount(999), "999");
  assert.equal(formatTokenCount(1000), "1k");
  assert.equal(formatTokenCount(1200), "1.2k");
  assert.equal(formatTokenCount(12_345), "12.3k");
  assert.equal(formatTokenCount(1_200_000), "1.2M");
  assert.equal(formatTokenCount(999_999), "1M");
  assert.equal(formatTokenCount(12_345_678), "12.3M");
  assert.equal(formatTokenCount(Number.NaN), "0");
});

test("stats: costs read like money, and a tiny cost is not $0.00", () => {
  assert.equal(formatCostUsd(0.04), "$0.04");
  assert.equal(formatCostUsd(1.239), "$1.24");
  assert.equal(formatCostUsd(0), "$0.00");
  assert.equal(formatCostUsd(0.004), "<$0.01");
  assert.equal(formatCostUsd(null), null);
  assert.equal(formatCostUsd(undefined), null);
  assert.equal(formatCostUsd(Number.NaN), null);
});

test("stats: rates are whole above 10 tok/s, one decimal below", () => {
  assert.equal(formatRate(84.4), "84 tok/s");
  assert.equal(formatRate(3.41), "3.4 tok/s");
  assert.equal(formatRate(0), null);
  assert.equal(formatRate(-1), null);
  assert.equal(formatRate(null), null);
  assert.equal(formatRate(Number.NaN), null);
});

// ---------------------------------------------------------------------------
// Done footer
// ---------------------------------------------------------------------------

test("stats: the compact footer carries duration, model, rate, tokens and cost", () => {
  assert.equal(
    doneFooter(63_000, "claude-opus-5-5", { usage: SAMPLE, showCost: true }),
    "_done in 1m 3s · Opus 5.5 · 84 tok/s · 12.3k in · 2.1k out · 9.8k cached · $0.04_",
  );
});

test("stats: the compact footer hides the cost when SHOW_COST says so", () => {
  assert.equal(
    doneFooter(63_000, "claude-opus-5-5", { usage: SAMPLE, showCost: false }),
    "_done in 1m 3s · Opus 5.5 · 84 tok/s · 12.3k in · 2.1k out · 9.8k cached_",
  );
});

test("stats: a run without usage keeps the old two-part footer", () => {
  assert.equal(
    doneFooter(42_000, "claude-haiku-5-5"),
    "_done in 42s · Haiku 5.5_",
  );
  assert.equal(
    doneFooter(1_000, "claude-haiku-4-5-20251001"),
    "_done in 1s · Haiku 4.5_",
  );
  assert.equal(doneFooter(1_000, "gpt-4"), "_done in 1s · gpt-4_");
  assert.ok(!doneFooter(1_000, "claude-<bad>").includes("<"));
});

test("stats: STATS_FOOTER=off removes the footer entirely", () => {
  assert.equal(doneFooter(63_000, "claude-opus-5-5", { usage: SAMPLE, mode: "off" }), "");
});

test("stats: the full footer adds turns, API time and a per-model breakdown", () => {
  const full = usage({
    ...SAMPLE,
    turns: 3,
    apiDurationMs: 12_000,
    models: [
      { model: "claude-opus-5-5", inputTokens: 12_345, outputTokens: 2_100, cacheReadTokens: 9_800, cacheWriteTokens: 0, costUsd: 0.03 },
      { model: "claude-haiku-5-5", inputTokens: 800, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
    ],
  });

  assert.equal(
    doneFooter(63_000, "claude-opus-5-5", { usage: full, mode: "full", showCost: true }),
    "_done in 1m 3s · Opus 5.5 · 84 tok/s · 12.3k in · 2.1k out · 9.8k cached · $0.04 · " +
      "3 turns · 12s api · Opus 5.5: 2.1k out · Haiku 5.5: 400 out_",
  );
});

test("stats: the full footer only breaks down models when more than one ran", () => {
  const single = usage({
    ...SAMPLE,
    turns: 1,
    apiDurationMs: 2_000,
    models: [
      { model: "claude-opus-5-5", inputTokens: 12_345, outputTokens: 2_100, cacheReadTokens: 9_800, cacheWriteTokens: 0, costUsd: 0.04 },
    ],
  });
  const footer = doneFooter(63_000, "claude-opus-5-5", { usage: single, mode: "full" });
  assert.ok(footer.includes("1 turn"));
  assert.ok(footer.includes("2s api"));
  assert.ok(!footer.includes("out · Opus 5.5:"));
});

test("stats: SHOW_COST and credential type decide who sees a cost", () => {
  // api (the default): only a billed API key.
  assert.equal(showCostEnabled("api", "api_key"), true);
  assert.equal(showCostEnabled("api", "oauth_token"), false);
  assert.equal(showCostEnabled("api", null), false);
  // always / never ignore the credential.
  assert.equal(showCostEnabled("always", "oauth_token"), true);
  assert.equal(showCostEnabled("always", null), true);
  assert.equal(showCostEnabled("never", "api_key"), false);
  assert.equal(showCostEnabled("never", null), false);
});

test("stats: costFor separates billed from notional cost", () => {
  const both = totals({ costUsd: 2.5, notionalCostUsd: 9 });
  assert.equal(costFor(both, "api", "api_key"), 2.5);
  assert.equal(costFor(both, "api", "oauth_token"), null);
  assert.equal(costFor(both, "always", "api_key"), 2.5);
  assert.equal(costFor(both, "always", "oauth_token"), 9);
  assert.equal(costFor(both, "always", null), 11.5);
  assert.equal(costFor(both, "never", "api_key"), null);
});

// ---------------------------------------------------------------------------
// Config and the !stats argument
// ---------------------------------------------------------------------------

test("stats: STATS_FOOTER and SHOW_COST parse, unknown values keep the default", () => {
  assert.equal(parseFooterMode(undefined), "compact");
  assert.equal(parseFooterMode(""), "compact");
  assert.equal(parseFooterMode(" FULL "), "full");
  assert.equal(parseFooterMode("off"), "off");
  assert.equal(parseFooterMode("loud"), "compact");
  assert.equal(parseFooterMode("on"), "compact");

  assert.equal(parseShowCostMode(undefined), "api");
  assert.equal(parseShowCostMode("ALWAYS"), "always");
  assert.equal(parseShowCostMode("never"), "never");
  assert.equal(parseShowCostMode("sometimes"), "api");
});

test("stats: !stats arguments map onto footer preferences", () => {
  assert.equal(parseFooterPreference("on"), "compact");
  assert.equal(parseFooterPreference("compact"), "compact");
  assert.equal(parseFooterPreference("default"), "compact");
  assert.equal(parseFooterPreference("Full"), "full");
  assert.equal(parseFooterPreference("off"), "off");
  assert.equal(parseFooterPreference("none"), "off");
  assert.equal(parseFooterPreference("all"), null);
  assert.equal(parseFooterPreference(""), null);
  assert.equal(parseFooterPreference("loud"), null);

  assert.equal(isFooterMode("full"), true);
  assert.equal(isFooterMode("compact"), true);
  assert.equal(isFooterMode("off"), true);
  assert.equal(isFooterMode("ALL"), false);
  assert.equal(isFooterMode(undefined), false);
});

test("stats: the footer confirmation names the chosen mode", () => {
  assert.ok(footerSavedText("compact").includes("compact"));
  assert.ok(footerSavedText("full").includes("full"));
  assert.ok(footerSavedText("off").includes("off"));
});

// ---------------------------------------------------------------------------
// Stats card
// ---------------------------------------------------------------------------

test("stats: a card row shows runs, in/out, average rate and cost", () => {
  const row: StatsRow = {
    label: "Today",
    totals: totals({
      runs: 3,
      inputTokens: 12_345,
      outputTokens: 2_100,
      generationMs: 2_000,
      timedOutputTokens: 168,
    }),
    costUsd: 0.04,
  };
  assert.equal(
    statsRowLine(row),
    "*Today* · 3 runs · 12.3k in · 2.1k out · 84 tok/s · $0.04",
  );

  // One run, one decimal rate and no cost when it is hidden.
  assert.equal(
    statsRowLine({
      label: "All time",
      totals: totals({ runs: 1, outputTokens: 10, generationMs: 2_000, timedOutputTokens: 7 }),
      costUsd: null,
    }),
    "*All time* · 1 run · 0 in · 10 out · 3.5 tok/s",
  );
});

test("stats: the card has a row per range, the top model and a sparkline", () => {
  const rows: StatsRow[] = [
    { label: "Today", totals: totals({ runs: 2, inputTokens: 1200, outputTokens: 300 }), costUsd: 0.02 },
    { label: "Last 7 days", totals: totals({ runs: 9, inputTokens: 18_000, outputTokens: 4_000 }), costUsd: 0.11 },
    { label: "All time", totals: totals({ runs: 40, inputTokens: 92_000, outputTokens: 21_000 }), costUsd: 0.6 },
  ];
  const blocks = statsCardBlocks({
    rows,
    topModel: "claude-sonnet-5-5",
    spark: [0, 100, 400, 0, 900, 100, 1000],
  });
  const text = blockText(blocks);

  assert.ok(text.includes("*Your Claude usage*"));
  assert.ok(text.includes("*Today* · 2 runs · 1.2k in · 300 out · $0.02"));
  assert.ok(text.includes("*Last 7 days* · 9 runs · 18k in · 4k out · $0.11"));
  assert.ok(text.includes("*All time* · 40 runs · 92k in · 21k out · $0.60"));
  assert.ok(text.includes("Most used: Sonnet 5.5"));

  const context = blocks.find((block) => block.type === "context");
  assert.ok(context !== undefined, "the sparkline is a context block");
  assert.ok(blockText(context).includes("output tokens, last 7 days"));
  assert.ok(blockText(context).includes(sparkline([0, 100, 400, 0, 900, 100, 1000])));
});

test("stats: an empty card still renders (every range at zero)", () => {
  const rows: StatsRow[] = [
    { label: "Today", totals: emptyTotals(), costUsd: null },
    { label: "Last 7 days", totals: emptyTotals(), costUsd: null },
    { label: "All time", totals: emptyTotals(), costUsd: null },
  ];
  const text = blockText(statsCardBlocks({ rows, topModel: null }));
  assert.ok(text.includes("*Today* · 0 runs · 0 in · 0 out"));
  assert.ok(!text.includes("Most used"));
  assert.ok(!text.includes("tok/s"));
});

// ---------------------------------------------------------------------------
// Sparkline
// ---------------------------------------------------------------------------

test("stats: the sparkline scales to the busiest day and keeps a baseline", () => {
  assert.equal(sparkline([]), "");
  assert.equal(sparkline([0, 0]), "▁▁");
  assert.equal(sparkline([0, 100]), `▁${SPARK_LEVELS[7]}`);
  assert.equal(sparkline([100]), SPARK_LEVELS[7]);
  // A small but non-zero day is still visibly above zero.
  assert.equal(sparkline([1, 1000])[0], SPARK_LEVELS[1]);
  assert.equal(sparkline([1, 1000])[1], SPARK_LEVELS[7]);
  // Exactly seven values for a week.
  assert.equal(sparkline([0, 1, 2, 3, 4, 5, 6]).length, 7);
  assert.equal(sparkCaption([0, 0]), "output tokens, last 2 days: ▁▁");
  assert.equal(sparkCaption([]), "");
});

// ---------------------------------------------------------------------------
// App Home usage section
// ---------------------------------------------------------------------------

test("stats: the Home section shows the same rows, a sparkline and the footer picker", () => {
  const rows: StatsRow[] = [
    { label: "Today", totals: totals({ runs: 1, outputTokens: 200 }), costUsd: 0.01 },
    { label: "Last 7 days", totals: totals({ runs: 5, outputTokens: 900 }), costUsd: 0.05 },
    { label: "All time", totals: totals({ runs: 30, outputTokens: 5000 }), costUsd: 0.4 },
  ];
  const blocks = usageBlocks({
    rows,
    topModel: "claude-opus-5-5",
    spark: [0, 0, 0, 0, 0, 0, 200],
    footer: "full",
    usingDefault: false,
    actionId: "test_stats_select",
    blockId: "test_stats_block",
  });

  const text = blockText(blocks);
  assert.ok(text.includes("*Usage*"));
  assert.ok(text.includes("*Today* · 1 run · 0 in · 200 out · $0.01"));
  assert.ok(text.includes("Most used: Opus 5.5"));
  assert.ok(text.includes("*Stats footer*\nFull"));

  const actions = blocks.find((block) => block.type === "actions") as
    | { block_id?: string; elements?: Array<{ action_id?: string; initial_option?: { value?: string }; options?: unknown[] }> }
    | undefined;
  assert.equal(actions?.block_id, "test_stats_block");
  assert.equal(actions?.elements?.[0]?.action_id, "test_stats_select");
  assert.equal(actions?.elements?.[0]?.initial_option?.value, "full");
  assert.equal(actions?.elements?.[0]?.options?.length, 3);
});

test("stats: the Home footer picker marks the server default", () => {
  const blocks = usageBlocks({
    rows: [],
    topModel: null,
    spark: [],
    footer: "compact",
    usingDefault: true,
    actionId: "a",
    blockId: "b",
  });
  assert.ok(blockText(blocks).includes("*Stats footer*\nCompact (default)"));
});

// ---------------------------------------------------------------------------
// Admin view and gating
// ---------------------------------------------------------------------------

test("stats: the workspace card names users by mention and shows the top five", () => {
  const rows: StatsRow[] = [
    { label: "Today", totals: totals({ runs: 4 }), costUsd: null },
    { label: "Last 7 days", totals: totals({ runs: 9 }), costUsd: null },
    { label: "All time", totals: totals({ runs: 40, inputTokens: 92_000 }), costUsd: null },
  ];
  const text = blockText(
    workspaceStatsBlocks({
      rows,
      users: [
        { userId: "U1", tokens: 1_200_000 },
        { userId: "U2", tokens: 500 },
        { userId: "../../etc", tokens: 999 },
      ],
      userCount: 7,
    }),
  );

  assert.ok(text.includes("*Workspace usage*"));
  assert.ok(text.includes("*All time* · 40 runs · 92k in · 0 out"));
  assert.ok(text.includes("7 users with recorded runs."));
  assert.ok(text.includes("1. <@U1> · 1.2M"));
  assert.ok(text.includes("2. <@U2> · 500"));
  // A user id that is not a Slack id never becomes a mention.
  assert.ok(!text.includes("../../etc"));
});

test("stats: only explicit admins may see workspace usage", () => {
  const admins = parseUserIdList(" U0ADMIN , U2 ,bad id");
  assert.deepEqual([...admins], ["U0ADMIN", "U2"]);
  assert.equal(canSeeWorkspaceStats("U0ADMIN", admins), true);
  assert.equal(canSeeWorkspaceStats("U2", admins), true);
  assert.equal(canSeeWorkspaceStats("U3", admins), false);
  // Unset ADMIN_SLACK_USER_IDS means nobody, never everybody.
  assert.equal(canSeeWorkspaceStats("U1", parseUserIdList(undefined)), false);
  assert.equal(canSeeWorkspaceStats("U1", new Set()), false);
});

test("stats: the footer follows SHOW_COST resolved against the credential", () => {
  // An OAuth (subscription) user under the default `api` policy: no cost.
  const oauth = doneFooter(63_000, "claude-opus-5-5", {
    usage: SAMPLE,
    showCost: showCostEnabled("api", "oauth_token"),
  });
  assert.ok(oauth.endsWith("cached_"));
  assert.ok(!oauth.includes("$"));

  // The same run on an API key shows the billed cost.
  const api = doneFooter(63_000, "claude-opus-5-5", {
    usage: SAMPLE,
    showCost: showCostEnabled("api", "api_key"),
  });
  assert.ok(api.includes("$0.04"));

  // `always` shows it for a subscription too; `never` hides it everywhere.
  assert.ok(
    doneFooter(63_000, "claude-opus-5-5", {
      usage: SAMPLE,
      showCost: showCostEnabled("always", "oauth_token"),
    }).includes("$0.04"),
  );
  assert.ok(
    !doneFooter(63_000, "claude-opus-5-5", {
      usage: SAMPLE,
      showCost: showCostEnabled("never", "api_key"),
    }).includes("$"),
  );
});
