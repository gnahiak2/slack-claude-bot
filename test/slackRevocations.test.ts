import "./keepAlive.js";
/**
 * Pending revocations: the record kept when Slack did not confirm a revocation,
 * the backoff retry loop, and the honest per-case disconnect outcome.
 *
 * Everything is local: the tokens are obviously fake and `auth.revoke` is a
 * fake function.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { openForUser, sealForUser } from "../src/crypto.ts";
import { parseKeysFile } from "../src/keys.ts";
import type { OAuthExchangeOutcome, RevokeOutcome } from "../src/slackOAuth.ts";
import {
  PendingRevocationStore,
  PendingRevoker,
  disconnectSlackAccount,
  retryDelayMs,
  revocationBinding,
} from "../src/slackRevocations.ts";
import { SlackUserTokenStore, slackTokenBinding } from "../src/slackUserTokens.ts";
import type { OAuthTokenResult } from "../src/slackOAuth.ts";
import { hexKey, waitFor } from "./helpers.ts";

const RING = parseKeysFile(`k1:${hexKey(11)}\n`);
const RING2 = parseKeysFile(`k1:${hexKey(11)}\nk2:${hexKey(12)}\n`);

function minted(overrides: Partial<OAuthTokenResult> = {}): OAuthTokenResult {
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

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "scb-revocations-"));
}

async function bundleFor(userId: string, overrides: Partial<OAuthTokenResult> = {}) {
  const dir = await tempDir();
  const store = new SlackUserTokenStore(path.join(dir, "slack-tokens.json"), RING, {
    now: () => 1_000_000,
  });
  const bundle = {
    accessToken: "fake-slack-user-token-A",
    refreshToken: null as string | null,
    expiresAt: null as number | null,
    scopes: ["search:read.public"],
    userId,
    teamId: "T1",
    enterpriseId: null,
    appId: "A1",
    connectedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
  await fs.rm(dir, { recursive: true, force: true });
  return bundle;
}

test("revocations: records are sealed under their own purpose and rotate with the keys", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-pending-revocations.json");
  try {
    const store = new PendingRevocationStore(file, RING, { now: () => 1_000_000 });
    await store.init();
    const bundle = await bundleFor("U1");
    await store.add(bundle);
    assert.equal(store.has("U1"), true);
    assert.deepEqual((await store.list()).map((record) => record.userId), ["U1"]);

    // The ciphertext on disk is not usable as a Slack token record, and a token
    // record is not usable here: the two purpose bindings do not overlap.
    const raw = JSON.parse(await fs.readFile(file, "utf8")) as {
      users: Record<string, { sealed: string }>;
    };
    const sealed = raw.users.U1!.sealed;
    assert.throws(() => openForUser(RING, slackTokenBinding("U1"), sealed));
    assert.throws(() =>
      openForUser(
        RING,
        revocationBinding("U1"),
        sealForUser(RING, slackTokenBinding("U1"), JSON.stringify(bundle)),
      ),
    );

    const rotated = new PendingRevocationStore(file, RING2, { now: () => 1_000_000 });
    await rotated.init();
    const report = await rotated.rotateAll();
    assert.equal(report.total, 1);
    assert.equal(report.reencrypted, 1);
    assert.deepEqual(report.kidsAfter, { k2: 1 });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("revocations: retries back off until Slack confirms, then the record is gone", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-pending-revocations.json");
  try {
    let now = 1_000_000;
    const store = new PendingRevocationStore(file, RING, { now: () => now });
    await store.init();
    await store.add(await bundleFor("U1"));

    const attempts: Array<{ token: string; at: number }> = [];
    let answer: RevokeOutcome = { ok: false, error: "ratelimited" };
    const revoker = new PendingRevoker({
      store,
      revoke: async ({ token }) => {
        attempts.push({ token, at: now });
        return answer;
      },
      log: () => undefined,
      now: () => now,
      firstRetryMs: 30_000,
      maxRetryMs: 6 * 60 * 60 * 1000,
    });

    const first = await revoker.runOnce();
    assert.deepEqual(first, { attempted: 1, done: 0, pending: 1, abandoned: 0 });
    let record = (await store.list())[0]!;
    assert.equal(record.attempts, 1);
    assert.equal(record.nextAttemptAt, now + 30_000);
    assert.equal(record.refreshToken, null);
    assert.equal(attempts[0]!.token, "fake-slack-user-token-A");

    // Not due yet: nothing is attempted.
    assert.deepEqual(await revoker.runOnce(), {
      attempted: 0,
      done: 0,
      pending: 0,
      abandoned: 0,
    });
    assert.equal(attempts.length, 1);

    // Due again: the backoff doubled.
    now += 30_000;
    await revoker.runOnce();
    record = (await store.list())[0]!;
    assert.equal(record.attempts, 2);
    assert.equal(record.nextAttemptAt, now + 60_000);
    assert.equal(retryDelayMs(2), 60_000);
    assert.equal(retryDelayMs(1), 30_000);

    // Slack finally confirms: the record is removed, and no further attempt is
    // made.
    answer = { ok: true };
    now += 60_000;
    const done = await revoker.runOnce();
    assert.deepEqual(done, { attempted: 1, done: 1, pending: 0, abandoned: 0 });
    assert.equal(store.has("U1"), false);
    assert.equal(attempts.length, 3);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("revocations: an expired token is refreshed before revoking; a gone refresh is success", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-pending-revocations.json");
  try {
    let now = 2_000_000;
    const store = new PendingRevocationStore(file, RING, { now: () => now });
    await store.init();
    await store.add(
      await bundleFor("U1", {
        refreshToken: "fake-refresh-token-A",
        expiresAt: now - 1, // already expired
      }),
    );

    const revoked: string[] = [];
    let refreshOutcome: OAuthExchangeOutcome = {
      ok: true,
      token: { ...minted(), accessToken: "fake-slack-user-token-REFRESHED", expiresIn: 3600 },
    };
    const revoker = new PendingRevoker({
      store,
      revoke: async ({ token }) => {
        revoked.push(token);
        return { ok: true };
      },
      refresh: async () => refreshOutcome,
      log: () => undefined,
      now: () => now,
    });

    await revoker.runOnce();
    // The expired token could not be revoked; the refreshed one was.
    assert.deepEqual(revoked, ["fake-slack-user-token-REFRESHED"]);
    assert.equal(store.has("U1"), false);

    // A refresh Slack no longer knows means the grant is already gone.
    await store.add(
      await bundleFor("U2", { refreshToken: "fake-refresh-token-B", expiresAt: now - 1 }),
    );
    refreshOutcome = { ok: false, error: "invalid_refresh_token" };
    revoked.length = 0;
    const second = await revoker.runOnce();
    assert.deepEqual(second, { attempted: 1, done: 1, pending: 0, abandoned: 0 });
    assert.deepEqual(revoked, []);
    assert.equal(store.has("U2"), false);

    // A transient refresh failure keeps the record for a retry.
    await store.add(
      await bundleFor("U3", { refreshToken: "fake-refresh-token-C", expiresAt: now - 1 }),
    );
    refreshOutcome = { ok: false, error: "network" };
    const third = await revoker.runOnce();
    assert.deepEqual(third, { attempted: 1, done: 0, pending: 1, abandoned: 0 });
    assert.equal(store.has("U3"), true);
    now += 1000;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("revocations: a record is given up after the TTL, loudly", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-pending-revocations.json");
  try {
    const now = 5_000_000;
    const store = new PendingRevocationStore(file, RING, { now: () => now });
    await store.init();
    await store.add(await bundleFor("U1"));
    const logs: string[] = [];
    const revoker = new PendingRevoker({
      store,
      revoke: async () => ({ ok: false, error: "network" }),
      log: (message) => logs.push(message),
      now: () => now + 31 * 24 * 60 * 60 * 1000,
      ttlMs: 30 * 24 * 60 * 60 * 1000,
    });
    const report = await revoker.runOnce();
    assert.deepEqual(report, { attempted: 1, done: 0, pending: 0, abandoned: 1 });
    assert.equal(store.has("U1"), false);
    assert.ok(
      logs.some((line) => line.includes("gave up") && line.includes("remove the app's access")),
      logs.join("\n"),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("revocations: start() retries right away, then on its sweep (startup retry)", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-pending-revocations.json");
  try {
    const store = new PendingRevocationStore(file, RING, { now: () => 1_000_000 });
    await store.init();
    await store.add(await bundleFor("U1"));
    let calls = 0;
    const revoker = new PendingRevoker({
      store,
      revoke: async () => {
        calls += 1;
        return { ok: true };
      },
      log: () => undefined,
      now: () => 1_000_000,
      sweepMs: 60_000,
    });
    revoker.start();
    try {
      await waitFor(() => calls === 1 && !store.has("U1"), "the startup retry to revoke");
    } finally {
      revoker.stop();
    }
    // A second start is a no-op (one timer only).
    revoker.start();
    revoker.stop();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// disconnectSlackAccount
// ---------------------------------------------------------------------------

async function disconnectHarness(
  options: {
    existed?: boolean;
    bundle?: Awaited<ReturnType<typeof bundleFor>> | null;
    revoke?: (args: { token: string }) => Promise<RevokeOutcome>;
    refresh?: (refreshToken: string) => Promise<OAuthExchangeOutcome>;
  } = {},
) {
  const dir = await tempDir();
  const store = new PendingRevocationStore(
    path.join(dir, "slack-pending-revocations.json"),
    RING,
    { now: () => 1_000_000 },
  );
  await store.init();
  const logs: string[] = [];
  let removed = 0;
  const result = await disconnectSlackAccount({
    userId: "U1",
    existed: options.existed ?? true,
    bundle:
      options.bundle === undefined ? await bundleFor("U1") : options.bundle,
    remove: async () => {
      removed += 1;
      return true;
    },
    pending: store,
    revoke: options.revoke ?? (async () => ({ ok: true })),
    ...(options.refresh ? { refresh: options.refresh } : {}),
    now: () => 1_000_000,
    log: (message) => logs.push(message),
  });
  return { dir, store, logs, result, removed: () => removed };
}

test("revocations: a second disconnect replaces a pending record and says so", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "slack-pending-revocations.json");
  try {
    const logs: string[] = [];
    const store = new PendingRevocationStore(file, RING, {
      now: () => 1_000_000,
      log: (message) => logs.push(message),
    });
    await store.init();
    await store.add(await bundleFor("U1"));
    await store.add(await bundleFor("U1", { accessToken: "fake-slack-user-token-B" }));
    const records = await store.list();
    assert.equal(records.length, 1, "one record per user");
    assert.equal(records[0]!.accessToken, "fake-slack-user-token-B");
    assert.ok(
      logs.some((line) => line.includes("disconnected again before the previous grant was revoked")),
      logs.join("\n"),
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("disconnect: success is the only case called 'revoked'", async () => {
  const harness = await disconnectHarness();
  try {
    assert.deepEqual(harness.result, {
      state: "revoked",
      removed: true,
      revoked: true,
      existed: true,
    });
    assert.equal(harness.removed(), 1);
    assert.equal(harness.store.has("U1"), false);
  } finally {
    await fs.rm(harness.dir, { recursive: true, force: true });
  }
});

test("disconnect: a failed revoke is queued and reported as pending, never as revoked", async () => {
  const harness = await disconnectHarness({
    revoke: async () => ({ ok: false, error: "ratelimited" }),
  });
  try {
    assert.deepEqual(harness.result, {
      state: "pending",
      removed: true,
      revoked: false,
      existed: true,
    });
    const pending = await harness.store.list();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.userId, "U1");
    assert.equal(pending[0]!.accessToken, "fake-slack-user-token-A");
    assert.ok(
      harness.logs.some((line) => line.includes("queued for retry")),
      harness.logs.join("\n"),
    );
  } finally {
    await fs.rm(harness.dir, { recursive: true, force: true });
  }
});

test("disconnect: nothing stored is 'none', an unreadable record is 'unreadable'", async () => {
  const nothing = await disconnectHarness({ existed: false, bundle: null });
  try {
    assert.deepEqual(nothing.result, {
      state: "none",
      removed: true,
      revoked: false,
      existed: false,
    });
  } finally {
    await fs.rm(nothing.dir, { recursive: true, force: true });
  }

  const unreadable = await disconnectHarness({ existed: true, bundle: null });
  try {
    assert.deepEqual(unreadable.result, {
      state: "unreadable",
      removed: true,
      revoked: false,
      existed: true,
    });
    assert.equal(unreadable.store.has("U1"), false);
  } finally {
    await fs.rm(unreadable.dir, { recursive: true, force: true });
  }
});

test("disconnect: an expired token is refreshed so the revoke has something live", async () => {
  const bundle = await bundleFor("U1", {
    refreshToken: "fake-refresh-token-A",
    expiresAt: 999, // long expired
  });
  const revoked: string[] = [];
  const harness = await disconnectHarness({
    bundle,
    revoke: async ({ token }) => {
      revoked.push(token);
      return { ok: true };
    },
    refresh: async () => ({
      ok: true,
      token: { ...minted(), accessToken: "fake-slack-user-token-REFRESHED", expiresIn: 3600 },
    }),
  });
  try {
    assert.equal(harness.result.state, "revoked");
    assert.deepEqual(revoked, ["fake-slack-user-token-REFRESHED"]);
  } finally {
    await fs.rm(harness.dir, { recursive: true, force: true });
  }
});

test("disconnect: a refresh Slack rejects means the grant is already gone", async () => {
  const bundle = await bundleFor("U1", {
    refreshToken: "fake-refresh-token-A",
    expiresAt: 999,
  });
  let revokeCalls = 0;
  const harness = await disconnectHarness({
    bundle,
    revoke: async () => {
      revokeCalls += 1;
      return { ok: true };
    },
    refresh: async () => ({ ok: false, error: "invalid_refresh_token" }),
  });
  try {
    assert.equal(harness.result.state, "revoked");
    assert.equal(revokeCalls, 0);
  } finally {
    await fs.rm(harness.dir, { recursive: true, force: true });
  }
});

test("disconnect: a queued record is cleared when a later attempt succeeds", async () => {
  const first = await disconnectHarness({
    revoke: async () => ({ ok: false, error: "network" }),
  });
  try {
    assert.equal(first.result.state, "pending");
    // Same store, revoke works this time: the leftover record is settled.
    const result = await disconnectSlackAccount({
      userId: "U1",
      existed: false,
      bundle: await bundleFor("U1"),
      remove: async () => false,
      pending: first.store,
      revoke: async () => ({ ok: true }),
      now: () => 1_000_000,
      log: () => undefined,
    });
    assert.equal(result.state, "revoked");
    assert.equal(first.store.has("U1"), false);
  } finally {
    await fs.rm(first.dir, { recursive: true, force: true });
  }
});
