/**
 * Error classification for Claude / Agent SDK failures.
 *
 * The SDK surfaces failures in several different shapes: thrown errors, result
 * messages with `is_error`, `errors[]` entries, and `api_error_status` codes.
 * All of them end up as plain text here and are sorted into the few buckets the
 * Slack reply cares about. Pure functions only, so this is unit-tested.
 */

export type AgentErrorKind = "auth" | "rate_limit" | "overloaded" | "model" | "none";

interface Pattern {
  kind: AgentErrorKind;
  re: RegExp;
}

/**
 * Order matters: the first matching pattern wins. Auth first, because an
 * "invalid x-api-key" body must never be reported as a usage limit. "model"
 * comes last so a usage limit or an auth failure that happens to name a model
 * keeps its more useful classification.
 */
const PATTERNS: readonly Pattern[] = [
  {
    kind: "auth",
    re: /\b401\b|\b403\b|unauthorized|authentication[_ ]?(error|failed)|invalid[ _-]?(api[ _-]?key|x-api-key)|oauth token (has )?expired|oauth_org_not_allowed|not logged in|please run \/login|invalid bearer token|invalid credentials?|api key.*(invalid|expired)|token (has )?expired/i,
  },
  {
    kind: "rate_limit",
    re: /\b429\b|rate[ _-]?limit\b(?!s)|rate[ _-]?limit(?:ed|_error| exceeded| reached)|usage limit|hit your limit|you'?ve hit your limit|quota (exceeded|exhausted)|too many requests/i,
  },
  {
    kind: "overloaded",
    re: /\b529\b|overloaded|service unavailable|temporarily unavailable/i,
  },
  {
    kind: "model",
    // `SDKAssistantMessageError` reports `model_not_found` for a model that
    // does not exist or is not available to the account (0.3.296+); older
    // producers said `invalid_request`, so the prose forms are matched too.
    re: /\bmodel[_ -]?not[_ -]?found\b|unknown model|invalid model|unrecognized model|model[^\n]{0,80}(not[ _-]?found|not available|unavailable|unsupported|not supported|does not exist|doesn'?t exist|not allowed|no access)|\b(no|without|not|don'?t|do not|does not|cannot|can'?t)\b[^\n]{0,30}\baccess to\b[^\n]{0,20}\bmodel\b|(account|organization|plan|subscription)[^\n]{0,60}\bmodel\b[^\n]{0,40}(not (available|supported|included|enabled)|unavailable)|not available (to|for) (your|this) (account|organization|plan)/i,
  },
];

/** Classify free-form error text. Returns "none" when nothing matches. */
export function classifyError(text: string): AgentErrorKind {
  if (text.trim().length === 0) return "none";
  for (const pattern of PATTERNS) {
    if (pattern.re.test(text)) return pattern.kind;
  }
  return "none";
}

/** Map an HTTP status from `api_error_status` to an error kind. */
export function classifyHttpStatus(status: number | null | undefined): AgentErrorKind {
  switch (status) {
    case 401:
    case 403:
      return "auth";
    case 429:
      return "rate_limit";
    case 529:
      return "overloaded";
    default:
      return "none";
  }
}

/** Combine a status code and message text, preferring the status code. */
export function classifyFailure(
  status: number | null | undefined,
  text: string,
): AgentErrorKind {
  const byStatus = classifyHttpStatus(status);
  if (byStatus !== "none") return byStatus;
  return classifyError(text);
}

/** True when the user has to run /claude-login again. */
export function needsRelogin(kind: AgentErrorKind): boolean {
  return kind === "auth";
}

/** Friendly Slack body for a failed run. `detail` is already redacted. */
export function failureMessage(
  kind: AgentErrorKind,
  detail: string,
  credentialLabel: string,
): string {
  const suffix = detail.length > 0 ? `\n\n> ${detail}` : "";

  switch (kind) {
    case "auth":
      return (
        `:lock: Claude rejected ${credentialLabel}, so the request didn't run.\n\n` +
        `Run \`/claude-login\` to store a fresh credential.${suffix}`
      );
    case "rate_limit":
      return (
        ":hourglass_flowing_sand: That request didn't run because this Claude " +
        `credential is out of usage for now. Try again a bit later.${suffix}`
      );
    case "overloaded":
      return (
        ":hourglass_flowing_sand: Claude is overloaded right now, so the request " +
        `didn't run. Try again in a moment.${suffix}`
      );
    case "model":
      return (
        ":gear: That model isn't available to the Claude credential this run used, " +
        `so the request didn't run. Pick another one with \`/claude-model\` ` +
        `(or start a message with \`--model <name>\`).${suffix}`
      );
    default:
      return `:warning: Something went wrong talking to Claude. ${detail}`;
  }
}
