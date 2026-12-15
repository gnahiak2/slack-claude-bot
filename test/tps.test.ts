import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import type { AgentUsageReport } from "../src/events.ts";
import {
  CHARS_PER_TOKEN,
  MIN_CALL_MS,
  TpsMeter,
  applyGeneration,
  averageTps,
} from "../src/tps.ts";

/** A controllable clock, in ms. */
function clock(start = 0) {
  const state = { now: start };
  return {
    now: () => state.now,
    advance(ms: number): void {
      state.now += ms;
    },
  };
}

function meter(at: ReturnType<typeof clock>): TpsMeter {
  return new TpsMeter(at.now);
}

/** One streamed call: first delta now, last one `durationMs` later. */
function call(
  m: TpsMeter,
  at: ReturnType<typeof clock>,
  durationMs: number,
  outputTokens: number | null,
) {
  m.callStart();
  m.delta();
  at.advance(durationMs);
  m.delta();
  return m.callEnd(outputTokens);
}

function report(overrides: Partial<AgentUsageReport> = {}): AgentUsageReport {
  return {
    inputTokens: 1000,
    outputTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0.01,
    turns: 2,
    apiDurationMs: null,
    models: [],
    ...overrides,
  };
}

test("tps: the rate is total output tokens over total generation time", () => {
  const at = clock();
  const m = meter(at);

  // 200 tokens in a 2s window -> 100 tok/s.
  assert.deepEqual(call(m, at, 2000, 200), {
    outputTokens: 200,
    generationMs: 2000,
  });
  // 50 tokens in a 1s window -> 50 tok/s.
  assert.deepEqual(call(m, at, 1000, 50), {
    outputTokens: 50,
    generationMs: 1000,
  });

  // 250 tokens / 3s, not the average of 100 and 50.
  assert.equal(m.tps, 250 / 3);
  assert.deepEqual(m.summary, { outputTokens: 250, generationMs: 3000 });
});

test("tps: short calls and calls without tokens are ignored", () => {
  const at = clock();
  const m = meter(at);

  assert.equal(call(m, at, 400, 500), null, "under MIN_CALL_MS");
  assert.equal(call(m, at, 2000, 0), null, "no output tokens");
  assert.equal(call(m, at, 2000, null), null, "no usage on the message_delta");
  assert.equal(m.tps, null);
  assert.equal(m.summary, null);

  // One usable call is still enough.
  call(m, at, MIN_CALL_MS, 10);
  assert.equal(m.tps, 10);
});

test("tps: a call with a single delta has no window and is ignored", () => {
  const at = clock();
  const m = meter(at);

  m.callStart();
  at.advance(3000);
  m.delta();
  assert.equal(m.callEnd(100), null);
  assert.equal(m.tps, null);
});

test("tps: deltas without a message_start are ignored", () => {
  const at = clock();
  const m = meter(at);

  at.advance(2000);
  m.delta();
  assert.equal(m.callEnd(100), null);
});

test("tps: addCall aggregates windows measured elsewhere and filters them too", () => {
  const at = clock();
  const m = meter(at);

  assert.equal(m.addCall(0, 2000), null);
  assert.equal(m.addCall(100, 500), null);
  assert.deepEqual(m.addCall(100, 2000), { outputTokens: 100, generationMs: 2000 });
  assert.equal(m.tps, 50);
});

test("tps: the live rate is the streamed-text estimate until real usage lands", () => {
  const at = clock();
  const m = meter(at);

  m.callStart();
  at.advance(100);
  m.delta(); // first content delta at 100ms
  m.noteText(200);
  // Too early: no rate yet rather than an absurd one.
  at.advance(200);
  assert.equal(m.liveTps, null);

  // 200 chars ~= 50 tokens over 1s -> 50 tok/s.
  at.advance(800);
  assert.equal(m.liveTps, 50);

  at.advance(1000);
  assert.equal(m.liveTps, 25);

  // The real call closes on message_delta: its window (first to last delta)
  // and its cumulative output tokens replace the estimate.
  at.advance(100);
  m.delta();
  assert.deepEqual(m.callEnd(80), { outputTokens: 80, generationMs: 2100 });
  assert.equal(Math.round(m.liveTps ?? 0), 38);
});

test("tps: a new call resets the estimate and the estimate falls back to the last measured call", () => {
  const at = clock();
  const m = meter(at);

  call(m, at, 2000, 200); // 100 tok/s measured
  assert.equal(Math.round(m.liveTps ?? 0), 100);

  // A new call starts with no text yet: the last measured call is shown.
  m.callStart();
  m.noteText(40);
  assert.equal(Math.round(m.liveTps ?? 0), 100);

  // Once it has streamed long enough, its own estimate takes over.
  at.advance(1000);
  assert.equal(m.liveTps, 10);
});

test("tps: the fallback divides output tokens by the provider's API time", () => {
  const at = clock();
  const m = meter(at);

  // No stream windows at all: the SDK's API time is the only timing there is.
  const withApiTime = applyGeneration(
    report({ outputTokens: 400, apiDurationMs: 8000 }),
    null,
  );
  assert.equal(withApiTime.generationMs, 8000);
  assert.equal(withApiTime.timedOutputTokens, 400);
  assert.equal(averageTps(withApiTime), 50);

  // Measured windows win over the fallback.
  const measured = applyGeneration(
    { ...report({ outputTokens: 400, apiDurationMs: 8000 }), models: [] },
    { outputTokens: 250, generationMs: 2500 },
  );
  assert.equal(measured.generationMs, 2500);
  assert.equal(measured.timedOutputTokens, 250);
  assert.equal(averageTps(measured), 100);

  // No timing and no output: no invented number.
  const nothing = applyGeneration(report({ outputTokens: 0, apiDurationMs: null }), null);
  assert.equal(nothing.generationMs, null);
  assert.equal(nothing.timedOutputTokens, null);
  assert.equal(averageTps(nothing), null);
  assert.equal(m.tps, null);
});

test("tps: averageTps needs both a time and tokens", () => {
  assert.equal(averageTps(null), null);
  assert.equal(averageTps({ generationMs: 0, timedOutputTokens: 10 }), null);
  assert.equal(averageTps({ generationMs: 1000, timedOutputTokens: 0 }), null);
  assert.equal(averageTps({ generationMs: 2000, timedOutputTokens: 100 }), 50);
});
