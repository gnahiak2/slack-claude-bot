/**
 * Claude credential classification and the ALLOWED_CREDENTIAL_TYPES policy.
 *
 * Two credential shapes are supported:
 *
 *   - an OAuth token from `claude setup-token`  (sk-ant-oat…)
 *   - a Claude Console API key                  (sk-ant-api…)
 *
 * A shared/team bot usually must not accept personal subscription tokens (see
 * the README), so `ALLOWED_CREDENTIAL_TYPES` narrows which shapes are stored
 * and used. Everything here is pure so it can be unit-tested without Slack.
 */

/**
 * Plain warning shown wherever someone can connect a subscription token.
 *
 * Anthropic's terms are the source of truth; this text does not claim to be
 * legal advice. Keep it to two short sentences so it fits comfortably in a
 * Slack modal, Home view and DM.
 */
export const SUBSCRIPTION_TERMS_WARNING =
  "Anthropic's terms don't appear to permit third-party apps to store " +
  "subscription tokens or send requests through Pro or Max plans for users, " +
  "and an account could be restricted. An API key is the supported way to " +
  "connect (https://code.claude.com/docs/en/legal-and-compliance.md).";

export type CredentialType = "oauth" | "api";

/** Which Claude credential env var a token maps to. */
export type CredentialKind = "oauth_token" | "api_key";

const ALL_CREDENTIAL_TYPES: readonly CredentialType[] = ["oauth", "api"];

export function classifyToken(token: string): CredentialKind | null {
  const value = token.trim();
  if (value.startsWith("sk-ant-oat")) return "oauth_token";
  if (value.startsWith("sk-ant-api")) return "api_key";
  return null;
}

export function isValidToken(token: string): boolean {
  const value = token.trim();
  if (value.length < 20) return false;
  if (/\s/.test(value)) return false;
  return classifyToken(value) !== null;
}

export function credentialTypeOf(kind: CredentialKind): CredentialType {
  return kind === "oauth_token" ? "oauth" : "api";
}

/**
 * Parse the comma-separated ALLOWED_CREDENTIAL_TYPES allowlist.
 *
 * Unset/empty means both types. Unknown values throw so a typo fails fast at
 * startup instead of silently changing what the bot accepts.
 */
export function parseAllowedCredentialTypes(
  raw: string | undefined,
): Set<CredentialType> {
  const parts = (raw ?? "")
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);

  if (parts.length === 0) return new Set(ALL_CREDENTIAL_TYPES);

  const allowed = new Set<CredentialType>();
  for (const part of parts) {
    if (part !== "oauth" && part !== "api") {
      throw new Error(
        `ALLOWED_CREDENTIAL_TYPES contains an unknown value "${part}" (expected "oauth" and/or "api")`,
      );
    }
    allowed.add(part);
  }
  return allowed;
}

export function isCredentialTypeAllowed(
  kind: CredentialKind,
  allowed: Set<CredentialType>,
): boolean {
  return allowed.has(credentialTypeOf(kind));
}

/** Human-readable label used in Slack replies. */
export function describeCredentialKind(kind: CredentialKind | null): string {
  switch (kind) {
    case "oauth_token":
      return "an OAuth token from `claude setup-token`";
    case "api_key":
      return "a Claude Console API key";
    default:
      return "a credential with an unrecognised format";
  }
}

/** Short label for a credential type allowlist, e.g. "OAuth tokens and API keys". */
export function describeAllowedCredentialTypes(
  allowed: Set<CredentialType>,
): string {
  const oauth = allowed.has("oauth");
  const api = allowed.has("api");
  if (oauth && api) return "OAuth tokens and API keys";
  if (oauth) return "OAuth tokens from `claude setup-token`";
  return "Claude Console API keys";
}

/**
 * Reply for a stored credential whose type is no longer accepted. Ask for a
 * re-login with the right shape instead of silently ignoring the message.
 */
export function disallowedCredentialMessage(
  kind: CredentialKind,
  allowed: Set<CredentialType>,
): string {
  const wanted = allowed.has("api")
    ? "a Claude Console API key (`sk-ant-api…`)"
    : "an OAuth token from `claude setup-token` (`sk-ant-oat…`)";
  return (
    `:lock: This bot only accepts ${describeAllowedCredentialTypes(allowed)}. ` +
    `Your stored credential is ${describeCredentialKind(kind)}.\n\n` +
    `Run \`/claude-login\` with ${wanted} to replace it.`
  );
}
