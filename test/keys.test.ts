import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import { describeKeyRing, isWeakKey, parseKeysFile } from "../src/keys.ts";
import { hexKey } from "./helpers.ts";

test("parseKeysFile: comments, blank lines, active key is the last key line", () => {
  const raw = [
    "# master keys",
    "",
    `k1:${hexKey(1)}   # kept for old records`,
    `k2:${hexKey(2)}`,
    "",
  ].join("\n");

  const ring = parseKeysFile(raw, "test keys");

  assert.equal(ring.keys.length, 2);
  assert.equal(ring.active.id, "k2");
  assert.equal(ring.byId.get("k1")?.key.toString("hex"), hexKey(1));
  assert.equal(ring.byId.get("k2")?.key.toString("hex"), hexKey(2));
  assert.equal(ring.legacy, null);
  assert.equal(describeKeyRing(ring), "k1, k2 (active)");
});

test("parseKeysFile: legacy line unlocks v1 records and never becomes active", () => {
  const raw = [
    `legacy:${hexKey(9)}`,
    `k1:${hexKey(1)}`,
    `k2:${hexKey(2)}`,
  ].join("\n");

  const ring = parseKeysFile(raw);

  assert.equal(ring.active.id, "k2");
  assert.equal(ring.legacy?.toString("hex"), hexKey(9));
  assert.equal(ring.byId.has("legacy"), false);
  assert.match(describeKeyRing(ring), /legacy/);
});

test("parseKeysFile: duplicate key id is rejected", () => {
  const raw = [`k1:${hexKey(1)}`, `k1:${hexKey(2)}`].join("\n");
  assert.throws(() => parseKeysFile(raw), /duplicate key id "k1"|repeats key id "k1"/);
});

test("parseKeysFile: bad hex is rejected", () => {
  assert.throws(() => parseKeysFile(`k1:${"a".repeat(63)}`), /64 hex characters/);
  assert.throws(() => parseKeysFile(`k1:${"zz".repeat(32)}`), /64 hex characters/);

  // The offending material must never be echoed back.
  const bad = "zz".repeat(32);
  try {
    parseKeysFile(`k1:${bad}`);
    assert.fail("expected a throw");
  } catch (err) {
    assert.ok(!(err as Error).message.includes(bad));
  }
});

test("parseKeysFile: weak keys are rejected (all zero, one repeated byte)", () => {
  assert.throws(() => parseKeysFile(`k1:${"00".repeat(32)}`), /identical bytes/);
  assert.throws(() => parseKeysFile(`k1:${"11".repeat(32)}`), /identical bytes/);
  assert.equal(isWeakKey(Buffer.alloc(32, 0x41)), true);
  assert.equal(isWeakKey(Buffer.from(hexKey(1), "hex")), false);
});

test("parseKeysFile: two ids may not share the same key material", () => {
  const raw = [`k1:${hexKey(1)}`, `k2:${hexKey(1)}`].join("\n");
  assert.throws(() => parseKeysFile(raw), /same material/);
});

test("parseKeysFile: invalid ids and empty files are rejected", () => {
  assert.throws(
    () => parseKeysFile(`bad id:${hexKey(1)}`),
    /invalid key id/,
  );
  assert.throws(() => parseKeysFile("# only comments\n\n"), /no keys found/);
  assert.throws(
    () => parseKeysFile(`legacy:${hexKey(9)}`),
    /no keys found/,
  );
});

test("parseKeysFile: a line without the id separator is rejected", () => {
  assert.throws(() => parseKeysFile(hexKey(1)), /not in/);
});
