import "./keepAlive.js";
/**
 * Slack OAuth: settings, paths, state, exchange, identity checks and the
 * callback server. Everything runs against local fakes; no real Slack token or
 * endpoint is involved.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_CALLBACK_CONNECTIONS,
  MAX_CALLBACK_URL_CHARS,
  OAUTH_STATE_TTL_MS,
  OAuthStateStore,
  SLACK_USER_SCOPES,
  RateLimiter,
  authorizeUrl,
  createOAuthCallbackServer,
  exchangeCode,
  parseAccessResponse,
  parseOAuthPort,
  refreshUserToken,
  resolveSlackOAuthConfig,
  resultPage,
  revokeUserToken,
  verifyTokenIdentity,
  type OAuthTokenResult,
  type SlackOAuthConfig,
} from "../src/slackOAuth.ts";
import { resolveOAuthPaths } from "../src/slackPaths.ts";
import { startFakeSlackOAuth } from "./fakeSlack.ts";
import { waitFor } from "./helpers.ts";

const REDIRECT = "https://api.example.com/claude/slack/oauth/callback";

function config(overrides: Partial<SlackOAuthConfig> = {}): SlackOAuthConfig {
  const paths = resolveOAuthPaths(REDIRECT);
  assert.notEqual(paths, null);
  return {
    clientId: "1234.5678",
    clientSecret: "fake-client-secret-for-tests",
    redirectUrl: REDIRECT,
    port: 3000,
    paths: paths!,
    ...overrides,
  };
}

function token(overrides: Partial<OAuthTokenResult> = {}): OAuthTokenResult {
  return {
    accessToken: "fake-slack-user-token-A",
    refreshToken: null,
    expiresIn: null,
    scopes: ["search:read.public"],
    userId: "U1",
    appId: "A1",
    teamId: "T1",
    enterpriseId: null,
    isEnterpriseInstall: false,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

test("paths: the callback and health answer both the prefixed and stripped forms", () => {
  const paths = resolveOAuthPaths(REDIRECT);
  assert.notEqual(paths, null);
  assert.equal(paths!.callbackPath, "/claude/slack/oauth/callback");
  assert.equal(paths!.callbackAliasPath, "/slack/oauth/callback");
  assert.deepEqual(paths!.acceptedCallbackPaths, [
    "/claude/slack/oauth/callback",
    "/slack/oauth/callback",
  ]);
  assert.deepEqual(paths!.healthPaths, ["/claude/healthz", "/healthz"]);
  assert.equal(paths!.prefix, "claude");
});

test("paths: a callback at the root has no alias and only /healthz", () => {
  const paths = resolveOAuthPaths("https://example.com/callback");
  assert.notEqual(paths, null);
  assert.equal(paths!.callbackPath, "/callback");
  assert.equal(paths!.callbackAliasPath, null);
  assert.deepEqual(paths!.acceptedCallbackPaths, ["/callback"]);
  assert.deepEqual(paths!.healthPaths, ["/healthz"]);
  assert.equal(paths!.prefix, null);
});

test("paths: a deep prefix keeps only the first segment as the proxy prefix", () => {
  const paths = resolveOAuthPaths("https://example.com/a/b/cb");
  assert.notEqual(paths, null);
  assert.deepEqual(paths!.acceptedCallbackPaths, ["/a/b/cb", "/b/cb"]);
  assert.deepEqual(paths!.healthPaths, ["/a/healthz", "/healthz"]);
});

test("paths: trailing slashes, http, queries and collisions are refused", () => {
  const trailing = resolveOAuthPaths(`${REDIRECT}/`);
  assert.deepEqual(trailing!.acceptedCallbackPaths, [
    "/claude/slack/oauth/callback",
    "/slack/oauth/callback",
  ]);
  assert.equal(resolveOAuthPaths("http://api.example.com/claude/slack/oauth/callback"), null);
  assert.equal(resolveOAuthPaths(`${REDIRECT}?x=1`), null);
  assert.equal(resolveOAuthPaths("https://example.com/healthz"), null);
  assert.equal(resolveOAuthPaths("https://example.com/"), null);
  assert.equal(resolveOAuthPaths("not a url"), null);
  assert.equal(resolveOAuthPaths("https://example.com/a//cb"), null);
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

test("settings: missing client id, redirect or secret turns the feature off", () => {
  const missingAll = resolveSlackOAuthConfig({ env: {}, clientSecret: null });
  assert.equal(missingAll.enabled, false);
  assert.match((missingAll as { reason: string }).reason, /SLACK_CLIENT_ID/);
  assert.match((missingAll as { reason: string }).reason, /SLACK_OAUTH_REDIRECT_URL/);
  assert.match((missingAll as { reason: string }).reason, /slack_client_secret/);

  const missingSecret = resolveSlackOAuthConfig({
    env: { SLACK_CLIENT_ID: "1234.5678", SLACK_OAUTH_REDIRECT_URL: REDIRECT },
    clientSecret: "   ",
  });
  assert.equal(missingSecret.enabled, false);
});

test("settings: a complete configuration enables the feature with the default port", () => {
  const result = resolveSlackOAuthConfig({
    env: { SLACK_CLIENT_ID: "1234.5678", SLACK_OAUTH_REDIRECT_URL: REDIRECT, OAUTH_PORT: "" },
    clientSecret: "secret-value",
  });
  assert.equal(result.enabled, true);
  const resolved = result as { enabled: true; config: SlackOAuthConfig };
  assert.equal(resolved.config.port, 3000);
  assert.equal(resolved.config.clientSecret, "secret-value");
  assert.equal(resolved.config.redirectUrl, REDIRECT);
});

test("settings: a non-https redirect or a bad port disables the feature", () => {
  const http = resolveSlackOAuthConfig({
    env: { SLACK_CLIENT_ID: "1.2", SLACK_OAUTH_REDIRECT_URL: "http://example.com/cb" },
    clientSecret: "secret",
  });
  assert.equal(http.enabled, false);

  const badPort = resolveSlackOAuthConfig({
    env: {
      SLACK_CLIENT_ID: "1.2",
      SLACK_OAUTH_REDIRECT_URL: REDIRECT,
      OAUTH_PORT: "70000",
    },
    clientSecret: "secret",
  });
  assert.equal(badPort.enabled, false);
  assert.match((badPort as { reason: string }).reason, /OAUTH_PORT/);
});

test("settings: OAUTH_PORT parsing", () => {
  assert.equal(parseOAuthPort(undefined), 3000);
  assert.equal(parseOAuthPort(""), 3000);
  assert.equal(parseOAuthPort("8080"), 8080);
  assert.equal(parseOAuthPort("0"), null);
  assert.equal(parseOAuthPort("65536"), null);
  assert.equal(parseOAuthPort("30x0"), null);
  assert.equal(parseOAuthPort("-1"), null);
});

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

test("state: 256-bit, single use, ten minutes, bound to the identity", () => {
  let now = 1_000;
  const store = new OAuthStateStore({ now: () => now });
  const binding = { userId: "U1", teamId: "T1", enterpriseId: "" };
  const issued = store.issue(binding);

  // 32 random bytes as base64url is 43 characters and unbounded entropy.
  assert.match(issued.state, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(issued.expiresAt, now + OAUTH_STATE_TTL_MS);

  const consumed = store.consume(issued.state);
  assert.deepEqual(consumed, binding);
  // Replay: the same value never works twice.
  assert.equal(store.consume(issued.state), null);

  // Unrelated values are simply unknown (a forged "theft" attempt).
  assert.equal(store.consume("A".repeat(43)), null);
  assert.equal(store.consume(""), null);
});

test("state: expires after ten minutes and prunes itself", () => {
  let now = 0;
  const store = new OAuthStateStore({ now: () => now });
  const issued = store.issue({ userId: "U1", teamId: "T1", enterpriseId: "" });
  now = OAUTH_STATE_TTL_MS;
  assert.equal(store.consume(issued.state), null);
  assert.equal(store.size, 0);
});

test("state: two issues never collide", () => {
  const store = new OAuthStateStore();
  const values = new Set<string>();
  for (let index = 0; index < 200; index += 1) {
    values.add(store.issue({ userId: "U1", teamId: "T1", enterpriseId: "" }).state);
  }
  assert.equal(values.size, 200);
});

// ---------------------------------------------------------------------------
// Authorize URL and exchange
// ---------------------------------------------------------------------------

test("authorize: user scopes, exact redirect URI, state, no PKCE", () => {
  const url = new URL(authorizeUrl(config(), "state-value"));
  assert.equal(`${url.origin}${url.pathname}`, "https://slack.com/oauth/v2_user/authorize");
  assert.equal(url.searchParams.get("client_id"), "1234.5678");
  assert.equal(url.searchParams.get("redirect_uri"), REDIRECT);
  assert.equal(url.searchParams.get("state"), "state-value");
  // /oauth/v2_user/authorize wants `scope`, not `user_scope`.
  assert.equal(url.searchParams.get("user_scope"), null);
  const scopes = (url.searchParams.get("scope") ?? "").split(",");
  assert.deepEqual(scopes, [...SLACK_USER_SCOPES]);
  assert.ok(scopes.includes("search:read.public"));
  assert.ok(scopes.includes("search:read.im"));
  assert.ok(!scopes.includes("users:read.email"));
  assert.equal(url.searchParams.get("code_challenge"), null);
  assert.equal(url.searchParams.get("response_type"), null);
});

test("state: peek never consumes, consume is single use", () => {
  const store = new OAuthStateStore();
  const issued = store.issue({ userId: "U1", teamId: "T1", enterpriseId: "E1" });
  assert.deepEqual(store.peek(issued.state), {
    userId: "U1",
    teamId: "T1",
    enterpriseId: "E1",
  });
  assert.equal(store.size, 1, "peek must not consume");
  assert.equal(store.consume(issued.state)?.userId, "U1");
  assert.equal(store.consume(issued.state), null);
  assert.equal(store.peek(issued.state), null);
  // Junk of any shape is cheaply null.
  for (const junk of ["", "x".repeat(513), "not-a-state"]) {
    assert.equal(store.peek(junk), null);
  }
});

test("authorize: the workspace is pinned with the documented team parameter", () => {
  const pinned = new URL(authorizeUrl(config(), "state-value", { team: "T0123" }));
  assert.equal(pinned.searchParams.get("team"), "T0123");
  // No team (unknown yet, or blank) means no parameter at all: an empty value
  // would be malformed, and the caller refuses to issue the link anyway.
  for (const team of [undefined, null, "", "  "]) {
    const url = new URL(authorizeUrl(config(), "state-value", { team }));
    assert.equal(url.searchParams.get("team"), null);
  }
});

test("exchange: confidential client basic auth, code and redirect_uri", async () => {
  const fake = await startFakeSlackOAuth();
  try {
    fake.queue({
      ok: true,
      access_token: "fake-slack-user-token-A",
      token_type: "Bearer",
      scope: "search:read.public chat:write",
      user_id: "U1",
      app_id: "A1",
      team: { id: "T1", name: "Example" },
      enterprise: null,
      is_enterprise_install: false,
    });
    const result = await exchangeCode({ config: config(), code: "code-1", fetchImpl: fake.fetch });
    assert.equal(result.ok, true);
    const parsed = (result as { ok: true; token: OAuthTokenResult }).token;
    assert.equal(parsed.accessToken, "fake-slack-user-token-A");
    assert.deepEqual(parsed.scopes, ["search:read.public", "chat:write"]);
    assert.equal(parsed.userId, "U1");
    assert.equal(parsed.teamId, "T1");
    assert.equal(parsed.enterpriseId, null);

    const request = fake.requests[0]!;
    const expectedBasic = Buffer.from("1234.5678:fake-client-secret-for-tests").toString("base64");
    assert.equal(request.authorization, `Basic ${expectedBasic}`);
    assert.equal(request.form.code, "code-1");
    assert.equal(request.form.redirect_uri, REDIRECT);
    assert.equal(request.form.grant_type, "authorization_code");
    // The secret is never in the body.
    assert.equal(request.form.client_secret, undefined);
  } finally {
    await fake.close();
  }
});

test("exchange: an error body becomes a failure, not a token", async () => {
  const fake = await startFakeSlackOAuth();
  try {
    fake.queue({ ok: false, error: "invalid_code" });
    const result = await exchangeCode({ config: config(), code: "code-2", fetchImpl: fake.fetch });
    assert.deepEqual(result, { ok: false, error: "invalid_code" });
  } finally {
    await fake.close();
  }
});

test("exchange: a network failure is reported without a value", async () => {
  const result = await exchangeCode({
    config: config(),
    code: "code-3",
    fetchImpl: (async () => {
      throw new Error("boom");
    }) as unknown as typeof fetch,
  });
  assert.deepEqual(result, { ok: false, error: "network" });
});

test("exchange: a malformed body is refused", async () => {
  const fake = await startFakeSlackOAuth();
  try {
    fake.queue({ ok: true, access_token: "x" });
    const result = await exchangeCode({ config: config(), code: "code-4", fetchImpl: fake.fetch });
    assert.deepEqual(result, { ok: false, error: "malformed" });
  } finally {
    await fake.close();
  }
});

test("refresh: grant_type=refresh_token and the rotated refresh token are returned", async () => {
  const fake = await startFakeSlackOAuth();
  try {
    fake.queue({
      ok: true,
      access_token: "fake-slack-user-token-B",
      refresh_token: "fake-refresh-token-B",
      expires_in: 3600,
      scope: "search:read.public",
      user_id: "U1",
      app_id: "A1",
      team: { id: "T1" },
      enterprise: null,
    });
    const result = await refreshUserToken({
      config: config(),
      refreshToken: "fake-refresh-token-A",
      fetchImpl: fake.fetch,
    });
    assert.equal(result.ok, true);
    const parsed = (result as { ok: true; token: OAuthTokenResult }).token;
    assert.equal(parsed.accessToken, "fake-slack-user-token-B");
    assert.equal(parsed.refreshToken, "fake-refresh-token-B");
    assert.equal(parsed.expiresIn, 3600);
    assert.equal(fake.requests[0]!.form.grant_type, "refresh_token");
    assert.equal(fake.requests[0]!.form.refresh_token, "fake-refresh-token-A");
  } finally {
    await fake.close();
  }
});

test("revoke: sends the token as a bearer and never in a URL", async () => {
  const fake = await startFakeSlackOAuth();
  try {
    fake.queue({ ok: true, revoked: true });
    const outcome = await revokeUserToken({
      token: "fake-slack-user-token-A",
      fetchImpl: fake.fetch,
    });
    assert.deepEqual(outcome, { ok: true });
    assert.equal(fake.requests[0]!.authorization, "Bearer fake-slack-user-token-A");
    assert.equal(fake.requests[0]!.form.token, "fake-slack-user-token-A");
  } finally {
    await fake.close();
  }
});

test("revoke: an already-revoked or invalid token is a success, a transport failure is not", async () => {
  // Slack saying "there is nothing live here" must not read as a failure: the
  // caller would keep retrying, and tell the user we could not revoke something
  // that is already gone.
  for (const error of ["token_revoked", "invalid_auth", "account_inactive", "expired_token"]) {
    const fake = await startFakeSlackOAuth();
    try {
      fake.queue({ ok: false, error });
      assert.deepEqual(
        await revokeUserToken({ token: "fake-slack-user-token-A", fetchImpl: fake.fetch }),
        { ok: true },
        error,
      );
    } finally {
      await fake.close();
    }
  }

  const fake = await startFakeSlackOAuth();
  try {
    fake.queue({ ok: false, error: "ratelimited" });
    assert.deepEqual(
      await revokeUserToken({ token: "fake-slack-user-token-A", fetchImpl: fake.fetch }),
      { ok: false, error: "ratelimited" },
    );
  } finally {
    await fake.close();
  }

  const broken: typeof fetch = async () => {
    throw new Error("connect ECONNREFUSED 127.0.0.1:1");
  };
  assert.deepEqual(await revokeUserToken({ token: "fake-slack-user-token-A", fetchImpl: broken }), {
    ok: false,
    error: "network",
  });
});

test("parseAccessResponse: shape checks", () => {
  assert.equal(parseAccessResponse({ ok: false }), null);
  assert.equal(parseAccessResponse({ ok: true, access_token: "a" }), null);
  assert.equal(parseAccessResponse("nope"), null);
  const parsed = parseAccessResponse({
    ok: true,
    access_token: "a",
    user_id: "U1",
    app_id: "A1",
    team: null,
    enterprise: { id: "E1" },
    is_enterprise_install: true,
    scope: "a,b  c",
  });
  assert.deepEqual(parsed?.scopes, ["a", "b", "c"]);
  assert.equal(parsed?.enterpriseId, "E1");
  assert.equal(parsed?.teamId, null);
  assert.equal(parsed?.isEnterpriseInstall, true);
});

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

test("identity: the token must be the requester, the same workspace and the app", () => {
  const expected = { userId: "U1", teamId: "T1", enterpriseId: "" };
  assert.deepEqual(verifyTokenIdentity(token(), expected), { ok: true });
  assert.deepEqual(verifyTokenIdentity(token({ userId: "U2" }), expected), {
    ok: false,
    reason: "user",
  });
  assert.deepEqual(verifyTokenIdentity(token({ teamId: "T2" }), expected), {
    ok: false,
    reason: "team",
  });
  assert.deepEqual(verifyTokenIdentity(token({ enterpriseId: "E9" }), expected), {
    ok: false,
    reason: "enterprise",
  });
  assert.deepEqual(verifyTokenIdentity(token({ appId: "" }), expected), {
    ok: false,
    reason: "app",
  });
  // A previous connection pins the app id.
  assert.deepEqual(verifyTokenIdentity(token({ appId: "A2" }), { ...expected, appId: "A1" }), {
    ok: false,
    reason: "app",
  });
});

test("identity: an enterprise grant may report no team but must report the org", () => {
  const expected = { userId: "U1", teamId: "T1", enterpriseId: "E1" };
  // An org-level grant: no team, flagged as an org-wide install.
  assert.deepEqual(
    verifyTokenIdentity(
      token({ enterpriseId: "E1", teamId: null, isEnterpriseInstall: true }),
      expected,
    ),
    { ok: true },
  );
  // Slack documents `team` as a hint and drops it silently, so a member of
  // another workspace in the same org can end up with a grant for that
  // workspace. Same org, same user, same app: valid.
  assert.deepEqual(verifyTokenIdentity(token({ enterpriseId: "E1", teamId: "T9" }), expected), {
    ok: true,
  });
  // No team and no org-level flag is not something Slack produces.
  assert.deepEqual(verifyTokenIdentity(token({ enterpriseId: "E1", teamId: null }), expected), {
    ok: false,
    reason: "team",
  });
  // Another organization is never accepted, and neither is another user.
  assert.deepEqual(verifyTokenIdentity(token({ enterpriseId: "E2" }), expected), {
    ok: false,
    reason: "enterprise",
  });
  assert.deepEqual(
    verifyTokenIdentity(token({ enterpriseId: "E1", teamId: "T9", userId: "U2" }), expected),
    { ok: false, reason: "user" },
  );
});

test("identity: a plain workspace must be the same workspace (never an empty one)", () => {
  const expected = { userId: "U1", teamId: "T1", enterpriseId: "" };
  assert.deepEqual(verifyTokenIdentity(token({ teamId: null }), expected), {
    ok: false,
    reason: "team",
  });
  // A state with no team (should not happen: links are refused while it is
  // unknown) can never match.
  assert.deepEqual(verifyTokenIdentity(token(), { ...expected, teamId: "" }), {
    ok: false,
    reason: "team",
  });
});

// ---------------------------------------------------------------------------
// Callback server
// ---------------------------------------------------------------------------

interface Harness {
  baseUrl: string;
  states: OAuthStateStore;
  connected: Array<{ userId: string; accessToken: string }>;
  revoked: string[];
  mismatches: string[];
  logs: string[];
  server: ReturnType<typeof createOAuthCallbackServer>;
  close(): Promise<void>;
}

async function startCallback(
  options: {
    exchange?: (args: { config: SlackOAuthConfig; code: string }) => Promise<
      { ok: true; token: OAuthTokenResult } | { ok: false; error: string }
    >;
    limiter?: RateLimiter;
    throwOnStore?: boolean;
    states?: OAuthStateStore;
    /** Revoke outcome (default: success). */
    revoke?: (args: { token: string }) => Promise<{ ok: true } | { ok: false; error: string }>;
    /** True when the minted token is already connected to another user. */
    inUse?: (args: { accessToken: string }) => Promise<boolean>;
    maxConcurrent?: number;
    /** Raw SOURCE_COMMIT value (the server validates it). */
    commit?: string | null;
  } = {},
): Promise<Harness> {
  const states = options.states ?? new OAuthStateStore();
  const connected: Harness["connected"] = [];
  const revoked: string[] = [];
  const mismatches: string[] = [];
  const logs: string[] = [];

  const server = createOAuthCallbackServer({
    config: config({ port: 0 }),
    states,
    exchange:
      options.exchange ??
      (async () => ({ ok: true as const, token: token() })),
    revoke:
      options.revoke ??
      (async ({ token: value }) => {
        revoked.push(value);
        return { ok: true as const };
      }),
    onConnected: async ({ binding, token: minted }) => {
      if (options.throwOnStore) throw new Error("store failed");
      connected.push({ userId: binding.userId, accessToken: minted.accessToken });
    },
    onMismatch: ({ reason }) => {
      mismatches.push(reason);
    },
    ...(options.inUse ? { inUse: options.inUse } : {}),
    ...(options.maxConcurrent !== undefined ? { maxConcurrent: options.maxConcurrent } : {}),
    ...(options.limiter ? { limiter: options.limiter } : {}),
    ...(options.commit !== undefined ? { commit: options.commit } : {}),
    log: (message) => logs.push(message),
  });
  await server.listen();
  const address = server.server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    states,
    connected,
    revoked,
    mismatches,
    logs,
    server,
    close: () => server.close(),
  };
}

test("callback: both accepted paths work, an unknown path 404s", async () => {
  const harness = await startCallback();
  try {
    for (const path of ["/claude/slack/oauth/callback", "/slack/oauth/callback"]) {
      const state = harness.states.issue({ userId: "U1", teamId: "T1", enterpriseId: "" }).state;
      const response = await fetch(`${harness.baseUrl}${path}?code=c&state=${state}`);
      assert.equal(response.status, 200, path);
      assert.equal((await response.text()).includes("Slack connected"), true);
    }
    assert.equal(harness.connected.length, 2);

    const notFound = await fetch(`${harness.baseUrl}/other`);
    assert.equal(notFound.status, 404);
    assert.equal((await notFound.text()).includes("Not found"), true);

    const health = await fetch(`${harness.baseUrl}/claude/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
  } finally {
    await harness.close();
  }
});

test("callback: health answers both forms and carries no secrets", async () => {
  const harness = await startCallback();
  try {
    for (const path of ["/claude/healthz", "/healthz"]) {
      const response = await fetch(`${harness.baseUrl}${path}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
    assert.deepEqual(harness.logs, []);
  } finally {
    await harness.close();
  }
});

test("callback: healthz reports the commit it runs when SOURCE_COMMIT is a full SHA", async () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const harness = await startCallback({ commit: sha });
  try {
    for (const path of ["/claude/healthz", "/healthz"]) {
      const response = await fetch(`${harness.baseUrl}${path}`);
      assert.equal(response.status, 200, path);
      assert.deepEqual(await response.json(), { ok: true, commit: sha });
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
    // Nothing else is exposed: the body is exactly these two keys.
    const body = (await (await fetch(`${harness.baseUrl}/healthz`)).json()) as Record<string, unknown>;
    assert.deepEqual(Object.keys(body).sort(), ["commit", "ok"]);
    assert.deepEqual(harness.logs, []);
  } finally {
    await harness.close();
  }
});

test("callback: healthz normalizes an upper-case commit to lower case", async () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const harness = await startCallback({ commit: sha.toUpperCase() });
  try {
    assert.deepEqual(await (await fetch(`${harness.baseUrl}/healthz`)).json(), {
      ok: true,
      commit: sha,
    });
  } finally {
    await harness.close();
  }
});

test("callback: healthz omits a commit that is not a full 40-character SHA", async () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  // Every one of these would make a deploy check compare against nothing at
  // best, and echo an unusable value at worst.
  const unusable = [
    "",
    "   ",
    "unknown",
    "main",
    sha.slice(0, 7),
    sha.slice(0, 39),
    `${sha}0`,
    `g${sha.slice(1)}`,
    `${sha.slice(0, 20)} ${sha.slice(20)}`,
    "0".repeat(41),
    "0".repeat(40) + "\n0",
  ];
  for (const commit of unusable) {
    const harness = await startCallback({ commit });
    try {
      const response = await fetch(`${harness.baseUrl}/healthz`);
      assert.equal(response.status, 200, JSON.stringify(commit));
      assert.deepEqual(await response.json(), { ok: true }, JSON.stringify(commit));
    } finally {
      await harness.close();
    }
  }
});

test("callback: security headers, no cookies, no HSTS, no reflected input", async () => {
  const harness = await startCallback();
  try {
    const state = harness.states.issue({ userId: "U1", teamId: "T1", enterpriseId: "" }).state;
    const code = "code-that-must-not-be-reflected";
    const response = await fetch(`${harness.baseUrl}/slack/oauth/callback?code=${code}&state=${state}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("strict-transport-security"), null);
    const body = await response.text();
    assert.equal(body.includes(code), false);
    assert.equal(body.includes(state), false);
    // No log line contains the code or the state either.
    assert.equal(harness.logs.some((line) => line.includes(code)), false);
    assert.equal(harness.logs.some((line) => line.includes(state)), false);
  } finally {
    await harness.close();
  }
});

test("callback: a replayed state fails and never stores twice", async () => {
  const harness = await startCallback();
  try {
    const state = harness.states.issue({ userId: "U1", teamId: "T1", enterpriseId: "" }).state;
    const first = await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=c&state=${state}`);
    assert.equal(first.status, 200);
    const replay = await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=c&state=${state}`);
    assert.equal(replay.status, 400);
    assert.equal((await replay.text()).includes("Connection failed"), true);
    assert.equal(harness.connected.length, 1);
  } finally {
    await harness.close();
  }
});

test("callback: an expired state fails", async () => {
  let now = 1_000;
  const states = new OAuthStateStore({ now: () => now });
  const harness = await startCallback({ states });
  try {
    const state = states.issue({ userId: "U1", teamId: "T1", enterpriseId: "" }).state;
    now += OAUTH_STATE_TTL_MS + 1;
    const response = await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=c&state=${state}`);
    assert.equal(response.status, 400);
    assert.equal(harness.connected.length, 0);
  } finally {
    await harness.close();
  }
});

test("callback: a token for another person is revoked and never stored", async () => {
  const harness = await startCallback({
    exchange: async () => ({ ok: true, token: token({ userId: "U2" }) }),
  });
  try {
    const state = harness.states.issue({ userId: "U1", teamId: "T1", enterpriseId: "" }).state;
    const response = await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=c&state=${state}`);
    assert.equal(response.status, 400);
    assert.equal((await response.text()).includes("Connection rejected"), true);
    assert.deepEqual(harness.revoked, ["fake-slack-user-token-A"]);
    assert.equal(harness.connected.length, 0);
    assert.deepEqual(harness.mismatches, ["user"]);
  } finally {
    await harness.close();
  }
});

test("callback: a denied consent never exchanges and stores nothing", async () => {
  const harness = await startCallback({
    exchange: async () => {
      throw new Error("the exchange must not run");
    },
  });
  try {
    const state = harness.states.issue({ userId: "U1", teamId: "T1", enterpriseId: "" }).state;
    const response = await fetch(
      `${harness.baseUrl}/claude/slack/oauth/callback?error=access_denied&state=${state}`,
    );
    assert.equal(response.status, 200);
    assert.equal((await response.text()).includes("Connection cancelled"), true);
    assert.equal(harness.connected.length, 0);
    // The state is single use: a denial spends it, so the same link cannot be
    // replayed against the exchange later.
    assert.equal(harness.states.size, 0);
    const replay = await fetch(
      `${harness.baseUrl}/claude/slack/oauth/callback?code=c&state=${state}`,
    );
    assert.equal(replay.status, 400);
    assert.equal(harness.connected.length, 0);
  } finally {
    await harness.close();
  }
});

test("callback: a failed exchange stores nothing", async () => {
  const harness = await startCallback({
    exchange: async () => ({ ok: false, error: "invalid_code" }),
  });
  try {
    const state = harness.states.issue({ userId: "U1", teamId: "T1", enterpriseId: "" }).state;
    const response = await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=c&state=${state}`);
    assert.equal(response.status, 400);
    assert.equal(harness.connected.length, 0);
  } finally {
    await harness.close();
  }
});

test("callback: duplicate or missing parameters are refused", async () => {
  const harness = await startCallback();
  try {
    const state = harness.states.issue({ userId: "U1", teamId: "T1", enterpriseId: "" }).state;
    assert.equal(
      (await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=a&code=b&state=${state}`)).status,
      400,
    );
    assert.equal((await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?state=${state}`)).status, 400);
    assert.equal((await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=c`)).status, 400);
    assert.equal(harness.connected.length, 0);
  } finally {
    await harness.close();
  }
});

test("callback: other methods are refused", async () => {
  const harness = await startCallback();
  try {
    const response = await fetch(`${harness.baseUrl}/claude/healthz`, { method: "POST" });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get("allow"), "GET");
    assert.equal((await response.text()).includes("Method not allowed"), true);
  } finally {
    await harness.close();
  }
});

test("callback: a very long URL is refused before parsing", async () => {
  const harness = await startCallback();
  try {
    const long = "a".repeat(MAX_CALLBACK_URL_CHARS);
    const response = await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=${long}`);
    assert.equal(response.status, 400);
    assert.equal(harness.connected.length, 0);
  } finally {
    await harness.close();
  }
});

test("callback: junk requests never spend the budget a real callback needs", async () => {
  // Regression: the budget used to be keyed on the socket address, which behind
  // a proxy is always the proxy's, and every junk path spent it. One attacker
  // could then block every real callback.
  const harness = await startCallback({ limiter: new RateLimiter({ maxPerKey: 2, maxTotal: 4 }) });
  try {
    // Health checks are exempt (the platform may poll them).
    for (let index = 0; index < 10; index += 1) {
      assert.equal((await fetch(`${harness.baseUrl}/healthz`)).status, 200);
    }
    // Plenty of junk: wrong paths, no state, guessed states, long URLs.
    for (let index = 0; index < 20; index += 1) {
      assert.equal((await fetch(`${harness.baseUrl}/nope`)).status, 404);
      assert.equal((await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=c`)).status, 400);
      assert.equal(
        (await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=c&state=guess-${index}`)).status,
        400,
      );
    }
    // A real callback still works afterwards.
    const first = await harness.states.issue({ userId: "U1", teamId: "T1", enterpriseId: "" });
    const response = await fetch(
      `${harness.baseUrl}/claude/slack/oauth/callback?code=c&state=${first.state}`,
    );
    assert.equal(response.status, 200);
    assert.equal(harness.connected.length, 1);
  } finally {
    await harness.close();
  }
});

test("callback: the budget is per Slack user, not per connection", async () => {
  const harness = await startCallback({
    limiter: new RateLimiter({ maxPerKey: 1, maxTotal: 50 }),
    // The minted token belongs to whichever user's state reached the exchange,
    // so the only refusal in this test is the budget.
    exchange: async ({ config: _config, code }) => ({
      ok: true,
      token: token({ userId: code === "u2" ? "U2" : "U1" }),
    }),
  });
  try {
    const attempt = async (userId: string, code: string): Promise<number> => {
      const state = harness.states.issue({ userId, teamId: "T1", enterpriseId: "" }).state;
      return (
        await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=${code}&state=${state}`)
      ).status;
    };
    assert.equal(await attempt("U1", "u1"), 200);
    // The same user's second attempt inside the window is refused…
    assert.equal(await attempt("U1", "u1"), 429);
    // …but another user is unaffected: their own budget is separate.
    assert.equal(await attempt("U2", "u2"), 200);
  } finally {
    await harness.close();
  }
});

test("callback: concurrent exchanges are capped, and the extra request is refused", async () => {
  let started = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const harness = await startCallback({
    maxConcurrent: 1,
    exchange: async () => {
      started = true;
      await gate;
      return { ok: true, token: token() };
    },
  });
  try {
    const a = harness.states.issue({ userId: "U1", teamId: "T1", enterpriseId: "" }).state;
    const b = harness.states.issue({ userId: "U2", teamId: "T1", enterpriseId: "" }).state;
    const first = fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=c&state=${a}`);
    await waitFor(() => started, "the first exchange to start");
    const second = await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=c&state=${b}`);
    assert.equal(second.status, 429);
    release();
    assert.equal((await first).status, 200);
    assert.equal(harness.connected.length, 1);
  } finally {
    await harness.close();
  }
});

test("callback: a mismatch never revokes a token another user already has", async () => {
  const harness = await startCallback({
    exchange: async () => ({ ok: true, token: token({ userId: "U2" }) }),
    inUse: async ({ accessToken }) => accessToken === "fake-slack-user-token-A",
  });
  try {
    const state = harness.states.issue({ userId: "U1", teamId: "T1", enterpriseId: "" }).state;
    const response = await fetch(
      `${harness.baseUrl}/claude/slack/oauth/callback?code=c&state=${state}`,
    );
    assert.equal(response.status, 400);
    assert.deepEqual(harness.revoked, []);
    assert.equal(harness.connected.length, 0);
    assert.ok(
      harness.logs.some((line) => line.includes("already connected to another user")),
      harness.logs.join("\n"),
    );
  } finally {
    await harness.close();
  }
});

test("callback: the server is bounded and survives socket errors", async () => {
  const harness = await startCallback();
  try {
    assert.equal(harness.server.server.maxConnections, MAX_CALLBACK_CONNECTIONS);
    assert.ok(harness.server.server.listenerCount("error") > 0);
    // Emitting an error on the server logs it instead of taking the process down.
    harness.server.server.emit("error", new Error("simulated socket error"));
    assert.ok(
      harness.logs.some((line) => line.includes("callback server error")),
      harness.logs.join("\n"),
    );
    assert.equal((await fetch(`${harness.baseUrl}/healthz`)).status, 200);
  } finally {
    await harness.close();
  }
});

test("callback: a storage failure is a failure page, not a stored token", async () => {
  const harness = await startCallback({ throwOnStore: true });
  try {
    const state = harness.states.issue({ userId: "U1", teamId: "T1", enterpriseId: "" }).state;
    const response = await fetch(`${harness.baseUrl}/claude/slack/oauth/callback?code=c&state=${state}`);
    assert.equal(response.status, 500);
    assert.equal(harness.connected.length, 0);
  } finally {
    await harness.close();
  }
});

test("pages: every page is static and escaped", () => {
  const page = resultPage({ title: "<t>", heading: "h", body: "b" });
  assert.equal(page.includes("<t>"), false);
  assert.equal(page.includes("&lt;t&gt;"), true);
  assert.match(page, /<meta charset="utf-8">/);
});

// ---------------------------------------------------------------------------
// Web pages: CSP hash, no inline style/script, landing page routes
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import {
  CONTENT_SECURITY_POLICY,
  PAGE_BUSY,
  PAGE_DENIED,
  PAGE_FAILED,
  PAGE_LANDING,
  PAGE_METHOD,
  PAGE_MISMATCH,
  PAGE_NOT_FOUND,
  PAGE_OK,
  PAGE_STYLE,
  landingPaths,
} from "../src/webPages.ts";

const ALL_PAGES = [
  PAGE_OK,
  PAGE_DENIED,
  PAGE_FAILED,
  PAGE_MISMATCH,
  PAGE_NOT_FOUND,
  PAGE_BUSY,
  PAGE_METHOD,
  PAGE_LANDING,
];

test("pages: the CSP style hash is the hash of the served stylesheet", async () => {
  const hash = createHash("sha256").update(PAGE_STYLE, "utf8").digest("base64");
  assert.equal(
    CONTENT_SECURITY_POLICY,
    `default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  );
  assert.equal(CONTENT_SECURITY_POLICY.includes("unsafe"), false);
  const harness = await startCallback();
  try {
    const response = await fetch(`${harness.baseUrl}/claude`);
    assert.equal(response.headers.get("content-security-policy"), CONTENT_SECURITY_POLICY);
    const html = await response.text();
    const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)];
    assert.equal(styles.length, 1);
    assert.equal(createHash("sha256").update(styles[0]![1]!, "utf8").digest("base64"), hash);
  } finally {
    await harness.close();
  }
});

test("pages: no inline style attributes, scripts, handlers or external requests", () => {
  for (const page of ALL_PAGES) {
    assert.equal(/\sstyle\s*=/i.test(page), false);
    assert.equal(/<script/i.test(page), false);
    assert.equal(/\son[a-z]+\s*=/i.test(page), false);
    assert.equal(/<(img|link|iframe|object|embed|form)\b/i.test(page), false);
    assert.equal(/@import|url\(/i.test(PAGE_STYLE), false);
    assert.equal((page.match(/<style>/g) ?? []).length, 1);
    // The only external reference is the project link, which is a navigation.
    const hrefs = [...page.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
    for (const href of hrefs) assert.equal(href, "https://github.com/gnahiak2/slack-claude-bot");
  }
  assert.match(PAGE_LANDING, /!slack connect/);
  assert.match(PAGE_LANDING, /\/claude-login/);
  assert.match(PAGE_LANDING, /unofficial/i);
});

test("landing: paths for prefixed, stripped and no-prefix configs", () => {
  const prefixed = resolveOAuthPaths("https://api.example.com/claude/slack/oauth/callback")!;
  assert.deepEqual([...landingPaths(prefixed)], ["/claude", "/claude/", "/"]);
  const bare = resolveOAuthPaths("https://api.example.com/oauth-callback")!;
  assert.equal(bare.prefix, null);
  assert.deepEqual([...landingPaths(bare)], ["/"]);
  // A callback alias equal to a landing path wins: the landing never shadows it.
  const odd = resolveOAuthPaths("https://api.example.com/claude/claude")!;
  assert.equal(landingPaths(odd).includes("/claude"), false);
  assert.equal(landingPaths(odd).includes("/claude/"), true);
});

test("landing: GET serves the page, everything else is unchanged", async () => {
  const harness = await startCallback();
  try {
    for (const path of ["/claude", "/claude/", "/", "/claude?code=x&state=y"]) {
      const response = await fetch(`${harness.baseUrl}${path}`);
      assert.equal(response.status, 200, path);
      assert.equal(await response.text(), PAGE_LANDING);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("x-frame-options"), "DENY");
    }
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await fetch(`${harness.baseUrl}/claude`, { method });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "GET");
    }
    for (const path of ["/claude/nope", "/claude//", "/nope", "/claude/slack", "/CLAUDE"]) {
      const response = await fetch(`${harness.baseUrl}${path}`);
      assert.equal(response.status, 404, path);
      assert.equal(await response.text(), PAGE_NOT_FOUND);
    }
    // Health and callback still win, and the landing page spent no state.
    assert.equal((await fetch(`${harness.baseUrl}/claude/healthz`)).status, 200);
    assert.equal((await fetch(`${harness.baseUrl}/claude/slack/oauth/callback`)).status, 400);
    assert.equal(harness.connected.length, 0);
  } finally {
    await harness.close();
  }
});

test("landing: a config without a prefix serves only the root", async () => {
  const paths = resolveOAuthPaths("https://api.example.com/oauth-callback")!;
  const server = createOAuthCallbackServer({
    config: config({ port: 0, paths, redirectUrl: "https://api.example.com/oauth-callback" }),
    states: new OAuthStateStore(),
    onConnected: async () => {},
    log: () => {},
  });
  await server.listen();
  const address = server.server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;
  try {
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await fetch(`${base}/claude`)).status, 404);
    assert.equal((await fetch(`${base}/`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  } finally {
    await server.close();
  }
});
