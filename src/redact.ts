import { inspect } from "node:util";

/**
 * Secret redaction for logs and for anything sent back to Slack.
 *
 * Two layers:
 *
 *   1. Pattern rules for well-known credential shapes (Slack tokens, Anthropic
 *      tokens, bearer headers). These catch secrets the bot never loaded, e.g.
 *      a token quoted in a Slack message or in a third-party error body.
 *   2. A registry of exact secret values currently held in memory (master
 *      keys, the Slack tokens, and a user's Claude token only while a run is
 *      in flight). Exact matches are replaced with `[redacted]`.
 *
 * Keep this module dependency-free: everything else may import it.
 */

/**
 * Order matters. The bearer rule runs before the Authorization rule so that
 * `Authorization: Bearer <token>` becomes `Authorization: [redacted]` rather
 * than leaving the scheme label behind.
 */
const PATTERNS: ReadonlyArray<{
  re: RegExp;
  replace: (match: string) => string;
}> = [
  {
    re: /\bxox[abprs]-[A-Za-z0-9-]+/g,
    replace: (match) => `${match.slice(0, match.indexOf("-") + 1)}…[redacted]`,
  },
  {
    re: /\bxapp-[A-Za-z0-9-]+/g,
    replace: () => "xapp-…[redacted]",
  },
  {
    re: /\bsk-ant-[a-z0-9]+-[A-Za-z0-9._~+/=-]+/gi,
    replace: () => "sk-ant-…[redacted]",
  },
  {
    re: /\bBearer\s+[A-Za-z0-9._~+/=:-]+/g,
    replace: () => "Bearer [redacted]",
  },
  {
    re: /\b[Aa]uthorization\s*:\s*(?:[Bb]earer\s+|[Bb]asic\s+)?[^\s,;"'}]+/g,
    replace: () => "Authorization: [redacted]",
  },
];

const LIVE = new Set<string>();
let cachedSorted: string[] | null = null;

function sortedLiveSecrets(): string[] {
  if (cachedSorted === null) {
    // Longest first: replacing a longer secret before one of its substrings
    // avoids leaving fragments behind.
    cachedSorted = [...LIVE].sort((a, b) => b.length - a.length);
  }
  return cachedSorted;
}

function remember(value: string): void {
  if (value.length === 0) return;
  if (LIVE.has(value)) return;
  LIVE.add(value);
  cachedSorted = null;
}

function forget(value: string): void {
  if (!LIVE.delete(value)) return;
  cachedSorted = null;
}

/**
 * Register an exact secret value (as a string) so it is masked in logs and
 * Slack output until it is unregistered.
 *
 * Call this when a secret is loaded or decrypted and unregister it as soon as
 * it is no longer in use. Note that JS strings cannot be reliably zeroed; this
 * registry is about not *printing* them, not about memory hygiene.
 */
export function registerSecret(value: string): void {
  remember(value);
  const trimmed = value.trim();
  if (trimmed !== value) remember(trimmed);
}

export function unregisterSecret(value: string): void {
  forget(value);
  const trimmed = value.trim();
  if (trimmed !== value) forget(trimmed);
}

/** Number of registered values (tests / diagnostics; never the values). */
export function registeredSecretCount(): number {
  return LIVE.size;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.stack ?? value.message;
  if (typeof value === "undefined") return "undefined";
  return inspect(value, { depth: 3, breakLength: 120 });
}

/**
 * Mask credentials in `value` and return a string. Never throws: redaction is
 * on the path of every log line and every Slack reply.
 */
export function redact(value: unknown): string {
  let out: string;
  try {
    out = textOf(value);
    for (const pattern of PATTERNS) {
      out = out.replace(pattern.re, (match) => pattern.replace(match));
    }
    for (const secret of sortedLiveSecrets()) {
      if (out.includes(secret)) out = out.split(secret).join("[redacted]");
    }
    return out;
  } catch {
    // Redaction must never take the bot down. Fall back to a fixed marker
    // rather than risk printing the original value.
    return "[redacted: unprintable value]";
  }
}
