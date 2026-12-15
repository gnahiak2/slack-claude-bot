/**
 * Slack's hosted MCP server, per user: the OAuth half.
 *
 * Each Slack user connects their own Slack account so that Slack's MCP server
 * (https://mcp.slack.com/mcp) acts **as them**. This module owns:
 *
 *   - the feature gate and its settings (SLACK_CLIENT_ID, SLACK_OAUTH_REDIRECT_URL,
 *     OAUTH_PORT and the `slack_client_secret` secret file);
 *   - the authorization URL and the code exchange (`oauth.v2_user/authorize` +
 *     `oauth.v2.user.access`, a confidential client: no PKCE, because enabling
 *     PKCE on the app cannot be undone);
 *   - the single-use, 10 minute, user-bound `state` store;
 *   - identity verification of the minted token against that state;
 *   - the tiny callback server (`GET` on the OAuth callback and the health path
 *     only), with size/time limits, rate limiting, security headers and static
 *     result pages.
 *
 * Nothing here logs a query string, an authorization code or a token. The
 * callback server answers only two kinds of path and 404s everything else, so
 * it cannot become a general-purpose web surface.
 *
 * Public address and path prefix
 * ------------------------------
 * Production puts the bot behind a proxy that routes `https://api.example.com/claude`
 * to OAUTH_PORT, and the proxy may or may not strip the `/claude` prefix. So the
 * server accepts the configured callback path *exactly*
 * (`/claude/slack/oauth/callback`) and the same path with its first segment
 * removed (`/slack/oauth/callback`), and the same pair for the health path. The
 * `redirect_uri` sent to Slack is always the configured URL, character for
 * character.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import type { SlackOAuthPaths } from "./slackPaths.js";
import { resolveOAuthPaths } from "./slackPaths.js";

export const SLACK_AUTHORIZE_URL = "https://slack.com/oauth/v2_user/authorize";
export const SLACK_ACCESS_URL = "https://slack.com/api/oauth.v2.user.access";
export const SLACK_REVOKE_URL = "https://slack.com/api/auth.revoke";

/** The MCP endpoint these tokens are for. */
export const SLACK_MCP_URL = "https://mcp.slack.com/mcp";

/**
 * User scopes for the Slack MCP server tools this bot offers (read + write),
 * taken from the docs table. Deliberately **no** `users:read.email`: the bot
 * never needs an email address, and asking for it would widen what a leaked
 * token exposes.
 *
 * `test/manifest.test.ts` compares this list with `oauth_config.scopes.user` in
 * slack-manifest.yaml, so the two cannot drift.
 */
export const SLACK_USER_SCOPES: readonly string[] = [
  // Search (messages, files, users, channels).
  "search:read.public",
  "search:read.private",
  "search:read.mpim",
  "search:read.im",
  "search:read.files",
  "search:read.users",
  // Read messages, threads, files and emoji.
  "channels:history",
  "groups:history",
  "mpim:history",
  "im:history",
  "files:read",
  "emoji:read",
  // Write messages, reactions, canvases, files, lists, to-dos and conversations.
  "chat:write",
  "reactions:write",
  "reactions:read",
  "canvases:read",
  "canvases:write",
  "files:write",
  "lists:read",
  "lists:write",
  "todos:read",
  "todos:write",
  "channels:write",
  "groups:write",
  "im:write",
  "mpim:write",
  // Conversation metadata and membership.
  "channels:read",
  "groups:read",
  "mpim:read",
  "im:read",
  "users:read",
];

/** The scopes without which nothing in the tool set can work. */
export const SLACK_CORE_SCOPES: readonly string[] = ["search:read.public"];

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_OAUTH_PORT = 3000;
/** Longest callback URL the server will parse. Longer is refused before parsing. */
export const MAX_CALLBACK_URL_CHARS = 2048;

export interface SlackOAuthConfig {
  clientId: string;
  clientSecret: string;
  /** Exactly what is sent to Slack as `redirect_uri`. */
  redirectUrl: string;
  port: number;
  paths: SlackOAuthPaths;
}

export type SlackOAuthConfigResult =
  | { enabled: true; config: SlackOAuthConfig }
  | { enabled: false; reason: string };

/** Trimmed value, or null when unset/blank. */
function nonEmpty(raw: string | undefined): string | null {
  const value = (raw ?? "").trim();
  return value.length > 0 ? value : null;
}

/** OAUTH_PORT: 1-65535, default 3000; anything else is refused. */
export function parseOAuthPort(raw: string | undefined): number | null {
  const value = nonEmpty(raw);
  if (value === null) return DEFAULT_OAUTH_PORT;
  if (!/^\d{1,5}$/.test(value)) return null;
  const port = Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

/**
 * Resolve the whole feature from the environment plus an already-loaded client
 * secret. Any missing or unusable setting turns the feature off; it never fails
 * startup. `reason` names the variable(s) only, never a value.
 */
export function resolveSlackOAuthConfig(args: {
  env: NodeJS.ProcessEnv;
  clientSecret: string | null;
}): SlackOAuthConfigResult {
  const clientId = nonEmpty(args.env.SLACK_CLIENT_ID);
  const redirectUrl = nonEmpty(args.env.SLACK_OAUTH_REDIRECT_URL);
  const secret = nonEmpty(args.clientSecret ?? undefined);
  const port = parseOAuthPort(args.env.OAUTH_PORT);

  const missing: string[] = [];
  if (clientId === null) missing.push("SLACK_CLIENT_ID");
  if (redirectUrl === null) missing.push("SLACK_OAUTH_REDIRECT_URL");
  if (secret === null) missing.push("slack_client_secret");
  if (missing.length > 0) {
    return {
      enabled: false,
      reason: `not configured (missing ${missing.join(", ")}); Slack's hosted MCP tools are off`,
    };
  }
  if (port === null) {
    return {
      enabled: false,
      reason: `OAUTH_PORT is not a port number (1-65535); Slack's hosted MCP tools are off`,
    };
  }

  const paths = resolveOAuthPaths(redirectUrl!);
  if (paths === null) {
    return {
      enabled: false,
      reason: `SLACK_OAUTH_REDIRECT_URL must be an https URL; Slack's hosted MCP tools are off`,
    };
  }

  return {
    enabled: true,
    config: {
      clientId: clientId!,
      clientSecret: secret!,
      redirectUrl: redirectUrl!,
      port,
      paths,
    },
  };
}

/** Base64url without padding. */
function base64url(buffer: Buffer): string {
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** What a `state` value is bound to: the Slack identity that clicked Connect. */
export interface OAuthStateBinding {
  userId: string;
  teamId: string;
  enterpriseId: string;
  /** App id of a previous connection, when one is known. */
  appId?: string;
}

interface StoredState extends OAuthStateBinding {
  /** SHA-256 of the state value (the map key). */
  digest: string;
  expiresAt: number;
}

/**
 * Single-use OAuth `state`.
 *
 * The value itself is 256 random bits, so it cannot be guessed; a lookup by
 * digest keeps the comparison constant-time-ish and bounds memory by TTL. A
 * state is deleted on first use, so a replayed callback always fails.
 */
export class OAuthStateStore {
  private readonly states = new Map<string, StoredState>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly create: () => string;

  constructor(
    options: {
      ttlMs?: number;
      now?: () => number;
      /** Test hook: fixed 256-bit value. */
      generate?: () => string;
    } = {},
  ) {
    this.ttlMs = Math.max(1, options.ttlMs ?? OAUTH_STATE_TTL_MS);
    this.now = options.now ?? Date.now;
    this.create = options.generate ?? (() => base64url(randomBytes(32)));
  }

  get size(): number {
    return this.states.size;
  }

  /** Create a state bound to one Slack identity; returns the opaque value. */
  issue(binding: OAuthStateBinding): { state: string; expiresAt: number } {
    this.prune();
    const state = this.create();
    const expiresAt = this.now() + this.ttlMs;
    this.states.set(digestOf(state), {
      ...binding,
      digest: digestOf(state),
      expiresAt,
    });
    return { state, expiresAt };
  }

  /** Consume a state exactly once. Expired, unknown or reused values are null. */
  consume(state: string): OAuthStateBinding | null {
    if (typeof state !== "string" || state.length === 0 || state.length > 512) return null;
    this.prune();
    const key = digestOf(state);
    const record = this.states.get(key);
    if (record === undefined) return null;
    this.states.delete(key);
    if (record.expiresAt <= this.now()) return null;
    const { digest: _digest, expiresAt: _expiresAt, ...binding } = record;
    return binding;
  }

  private prune(): void {
    const now = this.now();
    for (const [key, record] of this.states) {
      if (record.expiresAt <= now) this.states.delete(key);
    }
  }
}

function digestOf(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Constant-time compare for short strings of equal length (tests/reports). */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Build the URL a user is sent to. `state` is issued by OAuthStateStore. */
export function authorizeUrl(config: SlackOAuthConfig, state: string): string {
  const url = new URL(SLACK_AUTHORIZE_URL);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("user_scope", SLACK_USER_SCOPES.join(","));
  url.searchParams.set("redirect_uri", config.redirectUrl);
  url.searchParams.set("state", state);
  return url.toString();
}

export type OAuthFailure =
  | "access_denied"
  | "invalid_code"
  | "invalid_scope"
  | "bad_client_secret"
  | "bad_redirect_uri"
  | "invalid_client_id"
  | "invalid_refresh_token"
  | "token_revoked"
  | "not_configured"
  | "network"
  | "malformed"
  | (string & {});

export interface OAuthTokenResult {
  accessToken: string;
  refreshToken: string | null;
  /** Seconds until `accessToken` expires, when Slack said so. */
  expiresIn: number | null;
  scopes: string[];
  userId: string;
  appId: string;
  teamId: string | null;
  enterpriseId: string | null;
  isEnterpriseInstall: boolean;
}

export type OAuthExchangeOutcome =
  | { ok: true; token: OAuthTokenResult }
  | { ok: false; error: OAuthFailure };

export type FetchLike = typeof fetch;

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/** Normalize one `oauth.v2.user.access` body, or null when it is unusable. */
export function parseAccessResponse(body: unknown): OAuthTokenResult | null {
  if (typeof body !== "object" || body === null) return null;
  const record = body as Record<string, unknown>;
  if (record.ok !== true) return null;

  const accessToken = stringOrNull(record.access_token);
  const userId = stringOrNull(record.user_id);
  const appId = stringOrNull(record.app_id);
  if (accessToken === null || userId === null || appId === null) return null;

  const team = record.team as { id?: unknown } | null | undefined;
  const enterprise = record.enterprise as { id?: unknown } | null | undefined;
  const scope = stringOrNull(record.scope);
  const expiresIn =
    typeof record.expires_in === "number" && Number.isFinite(record.expires_in)
      ? Math.max(0, Math.trunc(record.expires_in))
      : null;

  return {
    accessToken,
    refreshToken: stringOrNull(record.refresh_token),
    expiresIn,
    scopes: scope === null ? [] : scope.split(/[\s,]+/).filter((entry) => entry.length > 0),
    userId,
    appId,
    teamId: stringOrNull(team?.id),
    enterpriseId: stringOrNull(enterprise?.id),
    isEnterpriseInstall: record.is_enterprise_install === true,
  };
}

async function postForm(
  url: string,
  form: Record<string, string>,
  options: { clientId: string; clientSecret: string; fetchImpl?: FetchLike; timeoutMs?: number },
): Promise<{ ok: true; body: unknown } | { ok: false; error: OAuthFailure }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const body = new URLSearchParams(form).toString();
  // Confidential client: the id and secret go in HTTP Basic auth, not the body
  // (Slack's recommended form for oauth.v2.user.access).
  const basic = Buffer.from(`${options.clientId}:${options.clientSecret}`, "utf8").toString(
    "base64",
  );

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
        authorization: `Basic ${basic}`,
      },
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      redirect: "error",
    });
  } catch {
    return { ok: false, error: "network" };
  }

  if (!response.ok) return { ok: false, error: `http_${response.status}` };
  try {
    return { ok: true, body: await response.json() };
  } catch {
    return { ok: false, error: "malformed" };
  }
}

/** Exchange the authorization code from the callback. */
export async function exchangeCode(args: {
  config: SlackOAuthConfig;
  code: string;
  fetchImpl?: FetchLike;
}): Promise<OAuthExchangeOutcome> {
  if (typeof args.code !== "string" || args.code.length === 0 || args.code.length > 512) {
    return { ok: false, error: "invalid_code" };
  }
  const posted = await postForm(
    SLACK_ACCESS_URL,
    {
      code: args.code,
      redirect_uri: args.config.redirectUrl,
      grant_type: "authorization_code",
    },
    {
      clientId: args.config.clientId,
      clientSecret: args.config.clientSecret,
      ...(args.fetchImpl ? { fetchImpl: args.fetchImpl } : {}),
    },
  );
  if (!posted.ok) return { ok: false, error: posted.error };

  const parsed = parseAccessResponse(posted.body);
  if (parsed !== null) return { ok: true, token: parsed };
  const error = stringOrNull((posted.body as { error?: unknown } | null)?.error);
  return { ok: false, error: error ?? "malformed" };
}

/** Refresh an expiring token. Slack rotates the refresh token; store the new one. */
export async function refreshUserToken(args: {
  config: SlackOAuthConfig;
  refreshToken: string;
  fetchImpl?: FetchLike;
}): Promise<OAuthExchangeOutcome> {
  if (typeof args.refreshToken !== "string" || args.refreshToken.length === 0) {
    return { ok: false, error: "invalid_refresh_token" };
  }
  const posted = await postForm(
    SLACK_ACCESS_URL,
    { refresh_token: args.refreshToken, grant_type: "refresh_token" },
    {
      clientId: args.config.clientId,
      clientSecret: args.config.clientSecret,
      ...(args.fetchImpl ? { fetchImpl: args.fetchImpl } : {}),
    },
  );
  if (!posted.ok) return { ok: false, error: posted.error };

  const parsed = parseAccessResponse(posted.body);
  if (parsed !== null) return { ok: true, token: parsed };
  const error = stringOrNull((posted.body as { error?: unknown } | null)?.error);
  return { ok: false, error: error ?? "malformed" };
}

/** Revoke one user token with Slack. Best effort: the caller deletes it anyway. */
export async function revokeUserToken(args: {
  token: string;
  fetchImpl?: FetchLike;
}): Promise<boolean> {
  if (typeof args.token !== "string" || args.token.length === 0) return false;
  const fetchImpl = args.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(SLACK_REVOKE_URL, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
        authorization: `Bearer ${args.token}`,
      },
      body: new URLSearchParams({ token: args.token }).toString(),
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { ok?: unknown; revoked?: unknown };
    return body.ok === true && body.revoked !== false;
  } catch {
    return false;
  }
}

export type IdentityFailure = "user" | "team" | "enterprise" | "app";

export type IdentityCheck = { ok: true } | { ok: false; reason: IdentityFailure };

/**
 * The minted token must belong to the person whose browser started the flow,
 * in the workspace (and org) they clicked Connect from, for this app. Anything
 * else means someone tried to attach another account to this Slack user.
 *
 * On the first connect `expected.appId` is empty: the confidential-client
 * exchange itself ties the token to this app (the token cannot be issued for a
 * different app without that app's client secret). Every later connect is also
 * compared with the app id stored the first time.
 */
export function verifyTokenIdentity(
  token: OAuthTokenResult,
  expected: { userId: string; teamId: string; enterpriseId: string; appId?: string | undefined },
): IdentityCheck {
  if (token.userId !== expected.userId) return { ok: false, reason: "user" };

  if (expected.enterpriseId.length > 0) {
    if (token.enterpriseId !== expected.enterpriseId) return { ok: false, reason: "enterprise" };
    // An org-level grant reports no team; a workspace grant must be the same one.
    if (token.teamId !== null && token.teamId !== expected.teamId) {
      return { ok: false, reason: "team" };
    }
  } else {
    if (token.enterpriseId !== null) return { ok: false, reason: "enterprise" };
    if (token.teamId !== expected.teamId) return { ok: false, reason: "team" };
  }

  if (token.appId.length === 0) return { ok: false, reason: "app" };
  if (expected.appId !== undefined && expected.appId.length > 0 && token.appId !== expected.appId) {
    return { ok: false, reason: "app" };
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

/**
 * Fixed-window counters. Two scopes: one per client address and one global, so
 * a single source cannot flood the callback and a distributed flood still hits
 * a ceiling. Keys are buckets, never logged.
 */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxPerKey: number;
  private readonly maxTotal: number;
  private readonly now: () => number;

  constructor(
    options: {
      windowMs?: number;
      maxPerKey?: number;
      maxTotal?: number;
      now?: () => number;
    } = {},
  ) {
    this.windowMs = options.windowMs ?? 60_000;
    this.maxPerKey = options.maxPerKey ?? 20;
    this.maxTotal = options.maxTotal ?? 120;
    this.now = options.now ?? Date.now;
  }

  /** True when the request may proceed. */
  allow(key: string): boolean {
    const now = this.now();
    if (this.count("__total__", now) >= this.maxTotal) return false;
    if (this.count(key, now) >= this.maxPerKey) return false;
    this.record(key, now);
    this.record("__total__", now);
    return true;
  }

  private count(key: string, now: number): number {
    const stamps = (this.hits.get(key) ?? []).filter((stamp) => now - stamp < this.windowMs);
    if (stamps.length === 0) this.hits.delete(key);
    else this.hits.set(key, stamps);
    return stamps.length;
  }

  private record(key: string, now: number): void {
    const stamps = this.hits.get(key) ?? [];
    stamps.push(now);
    this.hits.set(key, stamps);
    if (this.hits.size > 4096) {
      // Bound memory: drop empty buckets.
      for (const [bucket, values] of this.hits) {
        if (values.length === 0) this.hits.delete(bucket);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Static pages
// ---------------------------------------------------------------------------

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * One small page. Nothing from the request is reflected: every page is a fixed
 * string, so this parameter is only ever one of the callers' literals.
 */
export function resultPage(args: { title: string; heading: string; body: string }): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex">',
    `<title>${escapeHtml(args.title)}</title>`,
    "</head>",
    "<body>",
    `<h1>${escapeHtml(args.heading)}</h1>`,
    `<p>${escapeHtml(args.body)}</p>`,
    "</body>",
    "</html>",
  ].join("\n");
}

const PAGE_OK = resultPage({
  title: "Slack connected",
  heading: "Slack connected",
  body: "You can close this tab and go back to Slack. Only you can see or use this connection.",
});
const PAGE_DENIED = resultPage({
  title: "Connection cancelled",
  heading: "Connection cancelled",
  body: "Slack access was not granted, so nothing was connected. You can start again from Slack.",
});
const PAGE_FAILED = resultPage({
  title: "Connection failed",
  heading: "Connection failed",
  body: "This connection link did not work. Start again from Slack: the link is single use and expires after ten minutes.",
});
const PAGE_MISMATCH = resultPage({
  title: "Connection rejected",
  heading: "Connection rejected",
  body: "That Slack account does not match the person who started this connection, so nothing was connected.",
});
const PAGE_NOT_FOUND = resultPage({
  title: "Not found",
  heading: "Not found",
  body: "This page does not exist.",
});
const PAGE_BUSY = resultPage({
  title: "Too many requests",
  heading: "Too many requests",
  body: "Please wait a moment and start again from Slack.",
});
const PAGE_METHOD = resultPage({
  title: "Method not allowed",
  heading: "Method not allowed",
  body: "This page only answers GET requests.",
});

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "x-robots-tag": "noindex, nofollow",
  // No cookies are ever set and no scripts are allowed to run. Deliberately no
  // Strict-Transport-Security: this host is shared with other services and an
  // includeSubDomains policy here would affect them.
  "content-security-policy":
    "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

// ---------------------------------------------------------------------------
// Callback server
// ---------------------------------------------------------------------------

export interface OAuthCallbackDeps {
  config: SlackOAuthConfig;
  states: OAuthStateStore;
  /** Persist the verified token (encrypted, per user). */
  onConnected: (args: { binding: OAuthStateBinding; token: OAuthTokenResult }) => Promise<void>;
  /** A token was minted for the wrong identity: it has been revoked already. */
  onMismatch?: (args: { binding: OAuthStateBinding; reason: IdentityFailure }) => void;
  exchange?: (args: {
    config: SlackOAuthConfig;
    code: string;
  }) => Promise<OAuthExchangeOutcome>;
  revoke?: (args: { token: string }) => Promise<boolean>;
  log: (message: string) => void;
  limiter?: RateLimiter;
}

export interface OAuthCallbackServer {
  server: Server;
  listen(): Promise<void>;
  close(): Promise<void>;
  /** Absolute paths this server answers, for the startup log. */
  paths(): { callback: string[]; health: string[] };
}

function remoteKey(request: IncomingMessage): string {
  const address = request.socket.remoteAddress ?? "unknown";
  return address;
}

function respond(
  response: ServerResponse,
  status: number,
  body: string,
  extra: Record<string, string> = {},
): void {
  response.writeHead(status, { ...SECURITY_HEADERS, ...extra });
  response.end(body);
}

/**
 * The callback server. Exactly two routes exist: the OAuth callback (configured
 * path and its prefix-stripped alias) and the health path (both forms).
 */
export function createOAuthCallbackServer(deps: OAuthCallbackDeps): OAuthCallbackServer {
  const limiter = deps.limiter ?? new RateLimiter();
  const exchange = deps.exchange ?? exchangeCode;
  const revoke = deps.revoke ?? revokeUserToken;
  const paths = deps.config.paths;

  const server = createServer((request, response) => {
    // Time limit per request, and no request body is ever read.
    request.socket.setTimeout(5_000);

    const path = (request.url ?? "").split("?")[0] ?? "";
    const query = (request.url ?? "").slice(path.length);

    // Health checks are cheap and may be polled by the platform, so they are
    // not rate limited; everything else is.
    if (paths.healthPaths.includes(path)) {
      if (request.method !== "GET") {
        respond(response, 405, PAGE_METHOD, { allow: "GET" });
        return;
      }
      respond(response, 200, JSON.stringify({ ok: true }), {
        "content-type": "application/json; charset=utf-8",
      });
      return;
    }

    if (!limiter.allow(remoteKey(request))) {
      respond(response, 429, PAGE_BUSY, { "retry-after": "60" });
      return;
    }
    if (request.method !== "GET") {
      respond(response, 405, PAGE_METHOD, { allow: "GET" });
      return;
    }

    if (!paths.acceptedCallbackPaths.includes(path)) {
      respond(response, 404, PAGE_NOT_FOUND);
      return;
    }

    if ((request.url ?? "").length > MAX_CALLBACK_URL_CHARS) {
      respond(response, 400, PAGE_FAILED);
      return;
    }

    void handleCallback({ query, response }).catch(() => {
      // Never leak a message (it could contain the code) and never crash.
      respond(response, 500, PAGE_FAILED);
    });
  });

  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 2_000;

  async function handleCallback(args: {
    query: string;
    response: ServerResponse;
  }): Promise<void> {
    let params: URLSearchParams;
    try {
      params = new URLSearchParams(args.query);
    } catch {
      respond(args.response, 400, PAGE_FAILED);
      return;
    }

    // A duplicated code/state/error is never legitimate: treat as a forgery.
    for (const key of ["code", "state", "error"]) {
      if (params.getAll(key).length > 1) {
        respond(args.response, 400, PAGE_FAILED);
        return;
      }
    }

    const error = params.get("error");
    if (error !== null) {
      // The value is attacker-supplied: keep only a short error-code shape.
      const code = error.replace(/[^A-Za-z0-9_]/g, "").slice(0, 40);
      deps.log(`slack oauth: authorization was denied (${code || "unknown"})`);
      respond(args.response, 200, PAGE_DENIED);
      return;
    }

    const code = params.get("code");
    const state = params.get("state");
    if (code === null || state === null) {
      respond(args.response, 400, PAGE_FAILED);
      return;
    }

    const binding = deps.states.consume(state);
    if (binding === null) {
      deps.log("slack oauth: callback with an unknown, expired or replayed state");
      respond(args.response, 400, PAGE_FAILED);
      return;
    }

    const exchanged = await exchange({ config: deps.config, code });
    if (!exchanged.ok) {
      deps.log(`slack oauth: code exchange failed (${exchanged.error})`);
      respond(args.response, 400, PAGE_FAILED);
      return;
    }

    const identity = verifyTokenIdentity(exchanged.token, binding);
    if (!identity.ok) {
      // Never attach another person's account: revoke what was minted.
      await revoke({ token: exchanged.token.accessToken }).catch(() => false);
      deps.log(
        `slack oauth: token identity mismatch (${identity.reason}) for user=${binding.userId}; token revoked`,
      );
      deps.onMismatch?.({ binding, reason: identity.reason });
      respond(args.response, 400, PAGE_MISMATCH);
      return;
    }

    try {
      await deps.onConnected({ binding, token: exchanged.token });
    } catch {
      deps.log(`slack oauth: could not store the token for user=${binding.userId}`);
      // Do not leave a live grant that the bot cannot use or revoke later.
      await revoke({ token: exchanged.token.accessToken }).catch(() => false);
      respond(args.response, 500, PAGE_FAILED);
      return;
    }
    deps.log(
      `slack oauth: connected user=${binding.userId} team=${binding.teamId || "unknown"} scopes=${exchanged.token.scopes.length}`,
    );
    respond(args.response, 200, PAGE_OK);
  }

  return {
    server,
    listen(): Promise<void> {
      return new Promise((resolve, reject) => {
        const onError = (error: unknown): void => {
          server.removeListener("listening", onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.removeListener("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(deps.config.port);
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        // A hung keep-alive connection must not hold shutdown open.
        setTimeout(() => resolve(), 2_000).unref?.();
      });
    },
    paths() {
      return {
        callback: [...paths.acceptedCallbackPaths],
        health: [...paths.healthPaths],
      };
    },
  };
}
