/**
 * Where the OAuth callback and health check live, from the public redirect URL.
 *
 * The bot is usually reached through a proxy that forwards a path prefix to
 * OAUTH_PORT (for example `https://api.example.com/claude` ->
 * `http://bot:3000`). Proxies differ on whether they strip that prefix before
 * forwarding, so the server answers both forms:
 *
 *   SLACK_OAUTH_REDIRECT_URL=https://api.example.com/claude/slack/oauth/callback
 *     callback paths: /claude/slack/oauth/callback  and  /slack/oauth/callback
 *     health paths:   /claude/healthz                and  /healthz
 *
 * The URL sent to Slack as `redirect_uri` is always the configured value,
 * unchanged. With a single redirect URL configured, Slack accepts it as-is.
 */

/** Where Slack sends events, interactivity and slash commands. */
export const EVENTS_PATH = "/slack/events";
/** The public prefix when PUBLIC_PATH_PREFIX is not set. */
export const DEFAULT_PATH_PREFIX = "claude";

export interface SlackOAuthPaths {
  /** Exactly the path of SLACK_OAUTH_REDIRECT_URL. */
  callbackPath: string;
  /** The same path with its first segment removed, when there is one. */
  callbackAliasPath: string | null;
  /** Every path the callback route answers (1 or 2 entries). */
  acceptedCallbackPaths: readonly string[];
  /** Health paths: `<prefix>/healthz` and `/healthz`. */
  healthPaths: readonly string[];
  /** The prefix the proxy is expected to route, or null for none. */
  prefix: string | null;
}

function isUnsafePath(path: string): boolean {
  if (path.length === 0 || path[0] !== "/") return true;
  if (path.includes("//")) return true;
  if (/[\u0000-\u0020\u007f]/.test(path)) return true;
  if (path.includes("..")) return true;
  return false;
}

/**
 * Resolve the paths for a redirect URL, or null when the URL cannot be used
 * (not https, no host, a path that collides with the health route, ...).
 */
export function resolveOAuthPaths(redirectUrl: string): SlackOAuthPaths | null {
  let url: URL;
  try {
    url = new URL(redirectUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.hostname.length === 0) return null;
  if (url.search.length > 0 || url.hash.length > 0) return null;

  // Trailing slashes would make two spellings of one route; normalize them.
  const callbackPath = url.pathname.replace(/\/+$/, "") || "/";
  if (isUnsafePath(callbackPath)) return null;

  const segments = callbackPath.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;

  const prefix = segments.length > 1 ? segments[0]! : null;
  const stripped = segments.length > 1 ? `/${segments.slice(1).join("/")}` : null;
  const callbackAliasPath = stripped !== null && stripped !== callbackPath ? stripped : null;

  const healthPaths = prefix === null ? ["/healthz"] : [`/${prefix}/healthz`, "/healthz"];

  // The callback and health routes must be distinct, or the config is refused.
  const acceptedCallbackPaths = callbackAliasPath === null ? [callbackPath] : [callbackPath, callbackAliasPath];
  if (acceptedCallbackPaths.some((path) => healthPaths.includes(path))) return null;
  if (callbackPath === "/healthz") return null;
  if (acceptedCallbackPaths.some((path) => path.endsWith(EVENTS_PATH))) return null;

  return {
    callbackPath,
    callbackAliasPath,
    acceptedCallbackPaths,
    healthPaths,
    prefix,
  };
}

/** Every path the bot's HTTP port answers. */
export interface WebPaths {
  events: readonly string[];
  callback: readonly string[];
  health: readonly string[];
  landing: readonly string[];
}

/** `PUBLIC_PATH_PREFIX`: one path segment, with or without slashes. */
export function parsePathPrefix(raw: string | undefined): string {
  const value = (raw ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (value.length === 0) return DEFAULT_PATH_PREFIX;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error("PUBLIC_PATH_PREFIX must be one path segment (letters, digits, - and _)");
  }
  return value;
}

/**
 * The routes for a public prefix, plus the OAuth callback's own prefix when that
 * feature is on. Each one also exists without the prefix.
 */
export function resolveWebPaths(prefix: string, oauth: SlackOAuthPaths | null): WebPaths {
  const prefixes = [...new Set([prefix, oauth?.prefix ?? prefix])];
  const both = (path: string): string[] => [...prefixes.map((p) => `/${p}${path}`), path];
  const callback = oauth?.acceptedCallbackPaths ?? [];
  const events = both(EVENTS_PATH);
  const health = both("/healthz");
  const taken = new Set([...callback, ...events, ...health]);
  const landing = [...prefixes.flatMap((p) => [`/${p}`, `/${p}/`]), "/"].filter(
    (path) => !taken.has(path),
  );
  return { events, callback, health, landing };
}
