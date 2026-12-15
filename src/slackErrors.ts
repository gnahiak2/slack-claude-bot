/**
 * Recognition of Slack Web API errors that mean the installed app is old.
 *
 * When the live Slack app has not been reinstalled after a manifest change,
 * methods needing the new scopes fail with `missing_scope`. That is not a bug
 * in the request and must not be shown as a raw API error or as an access
 * denial: the operator has to reinstall the app.
 */

/** The extra scopes `slack-manifest.yaml` added after the first install. */
export const NEW_SCOPES = [
  "channels:read",
  "groups:read",
  "mpim:read",
  "users:read",
  "reactions:read",
  "reactions:write",
  "files:write",
] as const;

interface SlackErrorLike {
  data?: {
    error?: unknown;
    needed?: unknown;
    provided?: unknown;
  } | null;
}

/** Missing scopes reported by Slack, or [] when this is not a scope error. */
export function missingScopes(error: unknown): string[] {
  const data = (error as SlackErrorLike | null)?.data;
  if (!data || data.error !== "missing_scope") return [];
  if (typeof data.needed !== "string") return [];
  return data.needed
    .split(/[,\s]+/)
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
}

/** True when Slack rejected a call because the installed app is missing a scope. */
export function isMissingScopeError(error: unknown): boolean {
  const data = (error as SlackErrorLike | null)?.data;
  return data?.error === "missing_scope";
}

/**
 * A clear, user-facing explanation for a missing-scope failure, or null when
 * the error is something else. Slack's `needed` list is bounded and shown only
 * as plain scope names.
 */
export function missingScopeMessage(error: unknown): string | null {
  if (!isMissingScopeError(error)) return null;
  const needed = missingScopes(error)
    .map((scope) => scope.replace(/[^a-z0-9:_-]/gi, "").slice(0, 40))
    .filter((scope) => scope.length > 0)
    .slice(0, 6);
  const which =
    needed.length === 0
      ? "a scope"
      : needed.length === 1
        ? `the ${needed[0]} scope`
        : `the ${needed.join(", ")} scopes`;
  return (
    `The Slack app needs updating: it is missing ${which}. ` +
    "Ask a workspace admin to reinstall the Slack app with the current manifest, then try again."
  );
}
