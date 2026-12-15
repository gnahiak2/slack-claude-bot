/**
 * Best-effort cost estimates when the provider did not report a cost.
 *
 * A stopped or failed run usually has no SDK result message, so
 * `total_cost_usd` is missing. Without an estimate, pressing Stop would make a
 * run invisible to budgets. This module prices the token usage the run *did*
 * observe (input, output, cache read, cache write; subagent usage included when
 * the provider reports it per model) against the published per-million-token
 * prices of the model families this bot allows.
 *
 * Two deliberate choices:
 *
 *  - Prices are rounded only at the end and the result is rounded **up** to the
 *    nearest micro-dollar, because an unknown price or a rounding error must
 *    never undercount what a run spent;
 *  - a model this table does not recognise is priced at the most expensive
 *    tier (Opus), again so the estimate errs high instead of low.
 *
 * The result is always an estimate: callers record it as such (usage and budget
 * stores keep an `estimated` marker) and never present it as billed.
 */

import type { AgentModelUsage, AgentUsage } from "./events.js";

/** USD per million tokens for one model family. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Unknown models are priced at this tier (the highest in the table). */
export const FALLBACK_PRICE: ModelPrice = {
  input: 15,
  output: 75,
  cacheRead: 1.5,
  cacheWrite: 18.75,
};

const FAMILIES: Array<{ pattern: RegExp; price: ModelPrice }> = [
  {
    pattern: /opus/i,
    price: FALLBACK_PRICE,
  },
  {
    pattern: /sonnet/i,
    price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  },
  {
    pattern: /haiku/i,
    price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  },
  {
    // A cheap/fast family; if its real price were higher the fallback would be
    // wrong, so keep it in the same tier as haiku and document the estimate.
    pattern: /fable/i,
    price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  },
];

/** The price used for a model id (unknown ids get the highest tier). */
export function priceForModel(model: string | null | undefined): ModelPrice {
  if (typeof model !== "string" || model.length === 0) return FALLBACK_PRICE;
  for (const family of FAMILIES) {
    if (family.pattern.test(model)) return family.price;
  }
  return FALLBACK_PRICE;
}

function tokenCost(tokens: number, perMillion: number): number {
  if (!Number.isFinite(tokens) || tokens <= 0) return 0;
  return (tokens * perMillion) / 1_000_000;
}

/** Price one token bucket. Rounded up so an estimate never undercounts. */
export function costForTokens(
  tokens: {
    inputTokens?: number;
    outputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  },
  price: ModelPrice,
): number {
  const total =
    tokenCost(tokens.inputTokens ?? 0, price.input) +
    tokenCost(tokens.outputTokens ?? 0, price.output) +
    tokenCost(tokens.cacheReadTokens ?? 0, price.cacheRead) +
    tokenCost(tokens.cacheWriteTokens ?? 0, price.cacheWrite);
  // Round up to the nearest micro-dollar: never report less than the estimate.
  return Math.ceil(total * 1_000_000) / 1_000_000;
}

function hasTokens(tokens: {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}): boolean {
  return (
    tokens.inputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens >
    0
  );
}

/**
 * Estimate a run's cost from its token usage.
 *
 * Per-model usage (which includes subagents and sidechains when the provider
 * reports it) is priced model by model; otherwise the aggregate is priced at
 * `fallbackModel`. Returns null when there are no token numbers at all.
 */
export function estimateCostUsd(
  usage: AgentUsage | null | undefined,
  fallbackModel: string | null | undefined,
): number | null {
  if (!usage) return null;

  const models: AgentModelUsage[] = Array.isArray(usage.models) ? usage.models : [];
  if (models.length > 0) {
    let total = 0;
    let priced = false;
    for (const entry of models) {
      if (!hasTokens(entry)) continue;
      priced = true;
      total += costForTokens(entry, priceForModel(entry.model || fallbackModel));
    }
    return priced ? Math.ceil(total * 1_000_000) / 1_000_000 : null;
  }

  if (!hasTokens(usage)) return null;
  return costForTokens(usage, priceForModel(fallbackModel));
}
