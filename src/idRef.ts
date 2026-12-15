/**
 * Resolving a user-typed id to exactly one stored record.
 *
 * Ids are opaque (UUIDs, short hex, or names such as knowledge file ids). A
 * prefix is convenient for copy-paste from a list, but a short prefix matches
 * too many things to be safe for destructive commands (`!memory forget`,
 * `!knowledge remove`, `!tasks delete`). The rules:
 *
 *  - an exact id always wins, whatever its length;
 *  - otherwise the typed value must be at least `minimumPrefix` characters
 *    (6 by default) and match exactly one id;
 *  - no match, or more than one, is an error the caller reports instead of
 *    guessing.
 */

export const MIN_ID_PREFIX = 6;

export type IdResolution =
  | { ok: true; id: string; exact: boolean }
  | { ok: false; reason: "too-short" | "not-found" | "ambiguous"; matches: number };

/** Resolve `input` against `ids`. Pure, so the command handlers share it. */
export function resolveId(
  input: string,
  ids: readonly string[],
  minimumPrefix: number = MIN_ID_PREFIX,
): IdResolution {
  const value = input.trim();
  if (value.length === 0) return { ok: false, reason: "not-found", matches: 0 };

  if (ids.includes(value)) return { ok: true, id: value, exact: true };

  if (value.length < minimumPrefix) {
    return { ok: false, reason: "too-short", matches: 0 };
  }

  const matches = ids.filter((id) => id.startsWith(value));
  if (matches.length === 0) return { ok: false, reason: "not-found", matches: 0 };
  if (matches.length > 1) {
    return { ok: false, reason: "ambiguous", matches: matches.length };
  }
  return { ok: true, id: matches[0] as string, exact: false };
}

/** One sentence explaining why a typed id did not resolve. */
export function idResolutionMessage(
  resolution: Extract<IdResolution, { ok: false }>,
  what: string,
): string {
  switch (resolution.reason) {
    case "too-short":
      return `Type the full id, or at least ${MIN_ID_PREFIX} characters of it, to choose a ${what}.`;
    case "ambiguous":
      return `${resolution.matches} ${what}s start with that; type more of the id.`;
    default:
      return `No ${what} with that id was found.`;
  }
}
