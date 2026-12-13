/**
 * Test helpers. Not matched by `tsx --test test/*.test.ts`, so nothing here is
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
