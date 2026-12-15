import "./keepAlive.js";
/**
 * The per-user Slack token store: encryption scope, refresh with a per-user
 * lock, status and key rotation. Tokens are obviously fake strings.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { openForUser, sealForUser } from "../src/crypto.ts";
import { parseKeysFile } from "../src/keys.ts";
import {
  REFRESH_SKEW_MS,
  SlackUserTokenStore,
  missingScopes,
  slackTokenBinding,
} from "../src/slackUserTokens.ts";
import type { OAuthTokenResult } from "../src/slackOAuth.ts";
import { hexKey } from "./helpers.ts";

const RING = parseKeysFile(`k1:${hexKey(1)}\n`);
const RING2 = parseKeysFile(`k1:${hexKey(1)}\nk2:${hexKey(2)}\n`);

function minted(overrides: Partial<OAuthTokenResult> = {}): OAuthTokenResult {
  return {
    accessToken: "fake-slack-user-token-A",
    refreshToken: null,
    expiresIn: null,
    scopes: ["search:read.public", "chat:write"],
    userId: "U1",
    appId: "A1",
    teamId: "T1",
    enterpriseId: null,
    isEnterpriseInstall: false,
    ...overrides,
  };
}

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "scb-slacktokens-"));
}

test("tokens: round trip, status and delete", async () => {
  const dir = await tempDir();
  try {
    let now = 1_700_000_000_000;
    const store = new SlackUserTokenStore(path.join(dir, "slack-tokens.json"), RING, {
      now: () => now,
      requestedScopes: ["search:read.public", "chat:write"],
    });
    await store.init();
    assert.deepEqual(await store.status("U1"), { state: "disconnected" });
    assert.equal(await store.get("U1"), null);

    await store.set("U1", minted());
    const bundle = await store.get("U1");
    assert.equal(bundle?.accessToken, "fake-slack-user-token-A");
    assert.equal(bundle?.teamId, "T1");

    const status = await store.status("U1");
    assert.equal(status.state, "connected");
    if (status.state === "connected") {
      assert.deepEqual(status.missingScopes, []);
      assert.equal(status.canRefresh, false);
      assert.equal(status.expiring, false);
    }

    now += 1;
    assert.equal(await store.delete("U1"), true);
    assert.equal(await store.delete("U1"), false);
    assert.deepEqual(await store.status("U1"), { state: "disconnected" });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: a token for another user is refused at write time", async () => {
  const dir = await tempDir();
  try {
    const store = new SlackUserTokenStore(path.join(dir, "slack-tokens.json"), RING);
    await store.init();
    await assert.rejects(() => store.set("U1", minted({ userId: "U2" })));
    assert.equal(store.has("U1"), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: the seal is bound to this purpose and this user", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-tokens.json");
  try {
    const store = new SlackUserTokenStore(file, RING);
    await store.init();
    await store.set("U1", minted());

    const raw = JSON.parse(await fs.readFile(file, "utf8")) as {
      users: Record<string, { sealed: string }>;
    };
    const sealed = raw.users.U1!.sealed;
    // Not the plaintext.
    assert.equal(sealed.includes("fake-slack-user-token-A"), false);

    // It cannot be opened as a Claude credential for the same user...
    assert.throws(() => openForUser(RING, "U1", sealed));
    // ...nor with the Slack purpose for another user (copy attack).
    assert.throws(() => openForUser(RING, slackTokenBinding("U2"), sealed));
    // But opens with its own binding.
    assert.match(openForUser(RING, slackTokenBinding("U1"), sealed).token, /fake-slack-user-token-A/);

    // Moving the record to another user makes it unreadable, not usable.
    raw.users.U2 = raw.users.U1!;
    delete raw.users.U1;
    await fs.writeFile(file, JSON.stringify(raw), { mode: 0o600 });
    const moved = new SlackUserTokenStore(file, RING);
    await moved.init();
    assert.equal(await moved.get("U2"), null);
    assert.deepEqual(await moved.status("U2"), { state: "unreadable" });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: a fresh token needs no refresh", async () => {
  const dir = await tempDir();
  try {
    let refreshes = 0;
    const store = new SlackUserTokenStore(path.join(dir, "slack-tokens.json"), RING, {
      now: () => 1_000_000,
      refresh: async () => {
        refreshes += 1;
        return { ok: true, token: minted({ accessToken: "new" }) };
      },
    });
    await store.init();
    await store.set("U1", minted({ expiresIn: 3600 }));
    const result = await store.ensureFresh("U1");
    assert.equal(result.ok, true);
    assert.equal(refreshes, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: an expiring token is refreshed and the rotated refresh token is kept", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-tokens.json");
  try {
    let now = 1_000_000;
    const seen: string[] = [];
    const store = new SlackUserTokenStore(file, RING, {
      now: () => now,
      refresh: async (refreshToken) => {
        seen.push(refreshToken);
        return {
          ok: true,
          token: minted({
            accessToken: "fake-slack-user-token-B",
            refreshToken: "fake-refresh-token-B",
            expiresIn: 7200,
          }),
        };
      },
    });
    await store.init();
    await store.set(
      "U1",
      minted({ refreshToken: "fake-refresh-token-A", expiresIn: 60 }),
    );

    now += 60_000; // at the skew boundary
    const refreshed = await store.ensureFresh("U1");
    assert.equal(refreshed.ok, true);
    if (refreshed.ok) assert.equal(refreshed.bundle.accessToken, "fake-slack-user-token-B");
    assert.deepEqual(seen, ["fake-refresh-token-A"]);

    // Persisted, including the new refresh token: a restart keeps the account.
    const reloaded = new SlackUserTokenStore(file, RING, { now: () => now });
    await reloaded.init();
    const bundle = await reloaded.get("U1");
    assert.equal(bundle?.refreshToken, "fake-refresh-token-B");
    assert.match(bundle?.connectedAt ?? "", /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: concurrent ensureFresh calls share one refresh (lock)", async () => {
  const dir = await tempDir();
  try {
    let refreshes = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const store = new SlackUserTokenStore(path.join(dir, "slack-tokens.json"), RING, {
      now: () => 1_000_000,
      refresh: async () => {
        refreshes += 1;
        await gate;
        return {
          ok: true,
          token: minted({ accessToken: "fake-slack-user-token-B", expiresIn: 3600 }),
        };
      },
    });
    await store.init();
    await store.set("U1", minted({ refreshToken: "fake-refresh-token-A", expiresIn: 1 }));

    const pending = [
      store.ensureFresh("U1"),
      store.ensureFresh("U1"),
      store.ensureFresh("U1"),
    ];
    // All three must be waiting on the same refresh; release it only after they
    // have started, then let them finish.
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    const results = await Promise.all(pending);
    assert.deepEqual(
      results.map((result) => result.ok),
      [true, true, true],
    );
    // The first call created the lock; the others joined it (all awaited the
    // same promise) so the rotating refresh token is spent exactly once.
    assert.equal(refreshes, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: a rejected refresh deletes the grant; a transient failure keeps it", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-tokens.json");
  try {
    const revoked = new SlackUserTokenStore(file, RING, {
      now: () => 1_000_000,
      refresh: async () => ({ ok: false, error: "invalid_refresh_token" }),
    });
    await revoked.init();
    await revoked.set("U1", minted({ refreshToken: "fake-refresh-token-A", expiresIn: 1 }));
    assert.deepEqual(await revoked.ensureFresh("U1"), { ok: false, reason: "disconnected" });
    assert.equal(revoked.has("U1"), false);

    const transient = new SlackUserTokenStore(file, RING, {
      now: () => 1_000_000,
      refresh: async () => ({ ok: false, error: "service_unavailable" }),
    });
    await transient.init();
    await transient.set("U1", minted({ refreshToken: "fake-refresh-token-A", expiresIn: 1 }));
    assert.deepEqual(await transient.ensureFresh("U1"), { ok: false, reason: "refresh-failed" });
    assert.equal(transient.has("U1"), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: a refresh that returns another user's token is dropped", async () => {
  const dir = await tempDir();
  try {
    const store = new SlackUserTokenStore(path.join(dir, "slack-tokens.json"), RING, {
      now: () => 1_000_000,
      refresh: async () => ({ ok: true, token: minted({ userId: "U2", expiresIn: 3600 }) }),
    });
    await store.init();
    await store.set("U1", minted({ refreshToken: "fake-refresh-token-A", expiresIn: 1 }));
    assert.deepEqual(await store.ensureFresh("U1"), { ok: false, reason: "disconnected" });
    assert.equal(store.has("U1"), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: an expired token without a refresh token is not used", async () => {
  const dir = await tempDir();
  try {
    let now = 1_000_000;
    const store = new SlackUserTokenStore(path.join(dir, "slack-tokens.json"), RING, {
      now: () => now,
    });
    await store.init();
    await store.set("U1", minted({ expiresIn: 10 }));
    now += 20_000;
    assert.deepEqual(await store.ensureFresh("U1"), { ok: false, reason: "expired" });
    assert.equal(store.has("U1"), true, "the record stays, so the status can explain it");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: missing scopes are reported, not hidden", async () => {
  const dir = await tempDir();
  try {
    const store = new SlackUserTokenStore(path.join(dir, "slack-tokens.json"), RING, {
      requestedScopes: ["search:read.public", "search:read.im", "chat:write"],
    });
    await store.init();
    await store.set("U1", minted({ scopes: ["search:read.public"] }));
    const status = await store.status("U1");
    assert.equal(status.state, "connected");
    if (status.state === "connected") {
      assert.deepEqual(status.missingScopes, ["search:read.im", "chat:write"]);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: rotation covers every record and reports counts", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-tokens.json");
  try {
    const store = new SlackUserTokenStore(file, RING);
    await store.init();
    await store.set("U1", minted());
    await store.set("U2", minted({ userId: "U2" }));

    const rotated = new SlackUserTokenStore(file, RING2);
    await rotated.init();
    const report = await rotated.rotateAll();
    assert.equal(report.total, 2);
    assert.equal(report.reencrypted, 2);
    assert.equal(report.failed, 0);
    assert.deepEqual(report.kidsAfter, { k2: 2 });

    const reread = new SlackUserTokenStore(file, RING2);
    await reread.init();
    const bundle = await reread.get("U1");
    assert.equal(bundle?.accessToken, "fake-slack-user-token-A");
    assert.equal((await reread.status("U1")).state, "connected");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("missingScopes: order and contents follow the requested list", () => {
  assert.deepEqual(missingScopes(["a", "b"], ["a", "b"]), []);
  assert.deepEqual(missingScopes(["b"], ["a", "b", "c"]), ["a", "c"]);
});

test("REFRESH_SKEW_MS is a minute", () => {
  assert.equal(REFRESH_SKEW_MS, 60_000);
});

// ---------------------------------------------------------------------------
// Races between a refresh and a reconnect / disconnect (generation checks)
// ---------------------------------------------------------------------------

/** A refresh that waits on a gate, so a reconnect or disconnect can land first. */
function gatedRefresh(outcome: Promise<{ ok: true; token: OAuthTokenResult } | { ok: false; error: string }>): {
  refresh: (refreshToken: string) => Promise<
    { ok: true; token: OAuthTokenResult } | { ok: false; error: string }
  >;
  started: Promise<void>;
  release: () => void;
} {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  return {
    started,
    release,
    refresh: async () => {
      markStarted();
      await gate;
      return outcome;
    },
  };
}

test("tokens: a refresh in flight never overwrites a newer connection", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-tokens.json");
  try {
    const pending = gatedRefresh(
      Promise.resolve({
        ok: true,
        token: minted({ accessToken: "fake-slack-user-token-REFRESHED", expiresIn: 3600 }),
      }),
    );
    const store = new SlackUserTokenStore(file, RING, {
      now: () => 1_000_000,
      refresh: pending.refresh,
    });
    await store.init();
    await store.set("U1", minted({ refreshToken: "fake-refresh-token-A", expiresIn: 1 }));

    const refreshing = store.ensureFresh("U1");
    await pending.started;
    // The user reconnects while the refresh is still in flight.
    await store.set("U1", minted({ accessToken: "fake-slack-user-token-RECONNECTED", expiresIn: 3600 }));
    const before = store.generationOf("U1");
    pending.release();
    const result = await refreshing;

    assert.equal(store.generationOf("U1"), before, "a superseded refresh must not re-seal");
    assert.equal(result.ok, true);
    assert.equal(
      result.ok ? result.bundle.accessToken : null,
      "fake-slack-user-token-RECONNECTED",
      "the newer connection is what the caller gets",
    );
    assert.equal((await store.get("U1"))?.accessToken, "fake-slack-user-token-RECONNECTED");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: a rejected refresh never deletes a newer connection", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-tokens.json");
  try {
    const pending = gatedRefresh(Promise.resolve({ ok: false, error: "invalid_refresh_token" }));
    const store = new SlackUserTokenStore(file, RING, {
      now: () => 1_000_000,
      refresh: pending.refresh,
    });
    await store.init();
    await store.set("U1", minted({ refreshToken: "fake-refresh-token-A", expiresIn: 1 }));

    const refreshing = store.ensureFresh("U1");
    await pending.started;
    await store.set("U1", minted({ accessToken: "fake-slack-user-token-RECONNECTED", expiresIn: 3600 }));
    pending.release();
    const result = await refreshing;

    assert.equal(store.has("U1"), true, "the reconnect must survive the old refresh failing");
    assert.equal((await store.get("U1"))?.accessToken, "fake-slack-user-token-RECONNECTED");
    assert.equal(result.ok, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: a refresh finishing after a disconnect does not resurrect the grant", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-tokens.json");
  try {
    const pending = gatedRefresh(
      Promise.resolve({
        ok: true,
        token: minted({ accessToken: "fake-slack-user-token-REFRESHED", expiresIn: 3600 }),
      }),
    );
    const store = new SlackUserTokenStore(file, RING, {
      now: () => 1_000_000,
      refresh: pending.refresh,
    });
    await store.init();
    await store.set("U1", minted({ refreshToken: "fake-refresh-token-A", expiresIn: 1 }));

    const refreshing = store.ensureFresh("U1");
    await pending.started;
    await store.delete("U1");
    pending.release();
    const result = await refreshing;

    assert.deepEqual(result, { ok: false, reason: "disconnected" });
    assert.equal(store.has("U1"), false);
    const reread = new SlackUserTokenStore(file, RING);
    await reread.init();
    assert.equal(reread.has("U1"), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("tokens: findByAccessToken names the owner, and null for an unknown token", async () => {
  const dir = await tempDir();
  try {
    const store = new SlackUserTokenStore(path.join(dir, "slack-tokens.json"), RING, {
      now: () => 1_000_000,
    });
    await store.init();
    await store.set("U1", minted());
    await store.set("U2", minted({ userId: "U2", accessToken: "fake-slack-user-token-B" }));
    assert.equal(await store.findByAccessToken("fake-slack-user-token-A"), "U1");
    assert.equal(await store.findByAccessToken("fake-slack-user-token-B"), "U2");
    assert.equal(await store.findByAccessToken("fake-slack-user-token-unknown"), null);
    assert.equal(await store.findByAccessToken(""), null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
