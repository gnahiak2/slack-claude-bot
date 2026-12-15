import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { CorruptStoreError } from "../src/store.ts";
import { AGENT_UID_BASE, AGENT_UID_MAX, UidStore, isValidAgentUid } from "../src/uids.ts";

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "uid-test-"));
}

test("uid allocation: stable per user and unique", async () => {
  const dir = await tempDir();
  const store = new UidStore(path.join(dir, "uids.json"));
  await store.init();

  const u1 = await store.uidFor("U1");
  const u2 = await store.uidFor("U2");

  assert.equal(await store.uidFor("U1"), u1, "same user gets the same uid");
  assert.equal(await store.uidFor("U2"), u2);
  assert.notEqual(u1, u2, "different users get different uids");
  assert.equal(u1, AGENT_UID_BASE);
  assert.equal(u2, AGENT_UID_BASE + 1);

  // Concurrent allocation for a new user still yields one uid.
  const results = await Promise.all([
    store.uidFor("U3"),
    store.uidFor("U3"),
    store.uidFor("U3"),
  ]);
  assert.deepEqual(new Set(results).size, 1);
});

test("uid allocation: persisted across reload and never reused", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "uids.json");

  const first = new UidStore(file);
  await first.init();
  const u1 = await first.uidFor("UALPHA");
  const u2 = await first.uidFor("UBETA");

  // A fresh process sees the same mapping.
  const second = new UidStore(file);
  await second.init();
  assert.equal(await second.uidFor("UALPHA"), u1);
  assert.equal(await second.uidFor("UBETA"), u2);

  // Every uid is at least the base.
  assert.ok(u1 >= AGENT_UID_BASE);
  assert.ok(u2 >= AGENT_UID_BASE);

  // A new user never receives an existing uid.
  const u3 = await second.uidFor("UGAMMA");
  assert.equal(new Set([u1, u2, u3]).size, 3);
});

test("uid allocation: a rewound counter cannot hand out a used uid", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "uids.json");

  await fs.writeFile(
    file,
    JSON.stringify({
      version: 1,
      nextUid: AGENT_UID_BASE,
      users: { UOLD: AGENT_UID_BASE + 7 },
    }),
  );

  const store = new UidStore(file);
  await store.init();
  const next = await store.uidFor("UNEW");
  assert.equal(next, AGENT_UID_BASE + 8);
  assert.notEqual(next, AGENT_UID_BASE + 7);
});

test("uid allocation: a corrupt file refuses to start (uids must never be reissued)", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "uids.json");
  await fs.writeFile(file, "not json at all");

  const store = new UidStore(file);
  await assert.rejects(store.init(), CorruptStoreError);
  assert.equal(await fs.readFile(file, "utf8"), "not json at all");
});

test("uid validation rejects system and out-of-range ids", () => {
  assert.equal(isValidAgentUid(0), false);
  assert.equal(isValidAgentUid(1001), false);
  assert.equal(isValidAgentUid(AGENT_UID_BASE - 1), false);
  assert.equal(isValidAgentUid(AGENT_UID_BASE), true);
  assert.equal(isValidAgentUid(AGENT_UID_MAX), true);
  assert.equal(isValidAgentUid(AGENT_UID_MAX + 1), false);
  assert.equal(isValidAgentUid(20000.5), false);
  assert.equal(isValidAgentUid(Number.NaN), false);
});
