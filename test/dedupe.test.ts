import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { DedupeStore } from "../src/dedupe.ts";

async function tempFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dedupe-test-"));
  return path.join(dir, "dedupe.json");
}

test("dedupe: first delivery wins, second is rejected", async () => {
  const file = await tempFile();
  const store = new DedupeStore(file);
  await store.init();

  assert.equal(await store.claim("C1:1700000000.000100"), true);
  assert.equal(await store.claim("C1:1700000000.000100"), false);
  // app_mention vs message.im use the same channel+ts; one key covers both.
  assert.equal(store.has("C1:1700000000.000100"), true);

  // A different message is a different key.
  assert.equal(await store.claim("C1:1700000000.000200"), true);
});

test("dedupe: concurrent claims for one key run once", async () => {
  const file = await tempFile();
  const store = new DedupeStore(file);
  await store.init();

  const results = await Promise.all([
    store.claim("C1:1.1"),
    store.claim("C1:1.1"),
    store.claim("C1:1.1"),
  ]);
  assert.equal(results.filter(Boolean).length, 1);
});

test("dedupe: survives a reload", async () => {
  const file = await tempFile();
  const first = new DedupeStore(file);
  await first.init();
  assert.equal(await first.claim("C1:42.000001"), true);

  const second = new DedupeStore(file);
  await second.init();
  assert.equal(await second.claim("C1:42.000001"), false);
  assert.equal(second.has("C1:42.000001"), true);
});

test("dedupe: entries expire after the TTL", async () => {
  const file = await tempFile();
  let now = 1_000_000;
  const store = new DedupeStore(file, { ttlMs: 1000, now: () => now });
  await store.init();

  assert.equal(await store.claim("C1:7.1"), true);
  now += 500;
  assert.equal(await store.claim("C1:7.1"), false);

  now += 600; // 1100ms after the claim
  assert.equal(await store.claim("C1:7.1"), true);
});

test("dedupe: expired entries are pruned on reload", async () => {
  const file = await tempFile();
  let now = 1_000_000;
  const first = new DedupeStore(file, { ttlMs: 1000, now: () => now });
  await first.init();
  await first.claim("C1:8.1");

  now += 5000;
  const second = new DedupeStore(file, { ttlMs: 1000, now: () => now });
  await second.init();
  assert.equal(second.has("C1:8.1"), false);
  assert.equal(await second.claim("C1:8.1"), true);
});

test("dedupe: the map is bounded", async () => {
  const file = await tempFile();
  const store = new DedupeStore(file, { maxEntries: 3 });
  await store.init();

  for (let index = 0; index < 10; index += 1) {
    assert.equal(await store.claim(`C1:${index}.1`), true);
  }
  assert.ok(store.size() <= 3, `size was ${store.size()}`);
});
