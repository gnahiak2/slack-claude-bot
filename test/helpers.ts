/**
 * Test helpers. Not a `*.test.ts` file, so nothing here is
 * registered as a test.
 */

/** Deterministic 64-hex key. Not weak, but obviously test material. */
export function hexKey(seed: number): string {
  const bytes = Buffer.alloc(32);
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = (seed * 31 + i * 7 + 13) & 0xff;
  }
  return bytes.toString("hex");
}

/**
 * Wait until `predicate` is true, checking on a real timer.
 *
 * Tests used to poll with `setImmediate`, which only yields to the microtask
 * queue: whether the awaited work had progressed depended on how many ticks
 * happened to be queued, so a slow machine failed and a fast one passed. This
 * helper is time-based and bounded: it waits up to `timeoutMs` for the
 * condition and then fails with a label that says what never happened.
 *
 * Use it for anything that becomes true asynchronously (an approval card being
 * posted, a queued run starting) instead of fixed sleeps.
 */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  label: string,
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const intervalMs = options.intervalMs ?? 5;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, intervalMs);
    });
  }
}

/** The right shape for a Slack signing secret, and obviously test material. */
export const FAKE_SIGNING_SECRET = hexKey(5).slice(0, 32);
