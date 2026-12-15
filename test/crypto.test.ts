import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  keyIdOf,
  openForUser,
  sealForUser,
  sealV1,
} from "../src/crypto.ts";
import { parseKeysFile, type KeyRing } from "../src/keys.ts";
import { hexKey } from "./helpers.ts";

function ringOf(...ids: string[]): KeyRing {
  // Key material follows the id ("k2" -> seed 2), so separate rings that share
  // an id share its key, like a real rotated keys file.
  return parseKeysFile(
    ids.map((id) => `${id}:${hexKey(Number(id.replace(/\D/g, "")))}`).join("\n"),
  );
}

const TOKEN = "sk-ant-oat01-testtokenvalue0123456789";

test("v2: encrypt/decrypt round trip under the active key", () => {
  const ring = ringOf("k1");
  const sealed = sealForUser(ring, "U123", TOKEN);

  const record = JSON.parse(sealed) as Record<string, unknown>;
  assert.equal(record.v, 2);
  assert.equal(record.kid, "k1");
  assert.equal(typeof record.salt, "string");
  assert.equal(Buffer.from(record.salt as string, "base64").length, 16);
  assert.equal(Buffer.from(record.iv as string, "base64").length, 12);
  assert.equal(Buffer.from(record.tag as string, "base64").length, 16);
  assert.equal(keyIdOf(sealed), "k1");

  const opened = openForUser(ring, "U123", sealed);
  assert.equal(opened.token, TOKEN);
  assert.equal(opened.kid, "k1");
  assert.equal(opened.needsRotation, false);
});

test("v2: every record gets a fresh salt and nonce", () => {
  const ring = ringOf("k1");
  const a = JSON.parse(sealForUser(ring, "U1", TOKEN)) as Record<string, string>;
  const b = JSON.parse(sealForUser(ring, "U1", TOKEN)) as Record<string, string>;
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ct, b.ct);
});

test("v2: a record copied to another user does not decrypt (AAD binding)", () => {
  const ring = ringOf("k1");
  const sealed = sealForUser(ring, "U1", TOKEN);

  assert.throws(
    () => openForUser(ring, "U2", sealed),
    /could not be decrypted/,
  );
});

test("v2: a record relabelled with another key id does not decrypt", () => {
  const ring = ringOf("k1", "k2");
  const sealed = sealForUser(ring, "U1", TOKEN); // sealed under k1? active is k2

  // Seal under k1 explicitly (active in a one-key ring), then relabel as k2.
  const underK1 = ringOf("k1");
  const blob = sealForUser(underK1, "U1", TOKEN);
  assert.equal(keyIdOf(blob), "k1");
  assert.equal(openForUser(ring, "U1", blob).token, TOKEN);

  const relabelled = JSON.parse(blob) as Record<string, unknown>;
  relabelled.kid = "k2";
  assert.throws(
    () => openForUser(ring, "U1", JSON.stringify(relabelled)),
    /could not be decrypted/,
  );

  // Sanity: the untouched record still opens.
  assert.equal(openForUser(ring, "U1", sealed).token, TOKEN);
});

test("v2: unknown key ids are reported without values", () => {
  const ring = ringOf("k2");
  const sealed = sealForUser(ringOf("k1"), "U1", TOKEN);
  try {
    openForUser(ring, "U1", sealed);
    assert.fail("expected a throw");
  } catch (err) {
    const message = (err as Error).message;
    assert.match(message, /key id "k1"/);
    assert.ok(!message.includes(TOKEN));
    assert.ok(!message.includes(sealed));
  }
});

test("v1: legacy records decrypt with the legacy key and want rotation", () => {
  const ring = parseKeysFile(
    [`legacy:${hexKey(9)}`, `k1:${hexKey(1)}`].join("\n"),
  );
  const blob = sealV1(Buffer.from(hexKey(9), "hex"), TOKEN);

  const opened = openForUser(ring, "U1", blob);
  assert.equal(opened.token, TOKEN);
  assert.equal(opened.kid, "legacy");
  assert.equal(opened.needsRotation, true);
});

test("v1: without a legacy line the record is refused with a clear error", () => {
  const blob = sealV1(Buffer.from(hexKey(9), "hex"), TOKEN);
  assert.throws(
    () => openForUser(ringOf("k1"), "U1", blob),
    /legacy:<hex> line/,
  );
});

test("v2: a record under a non-active key asks for rotation", () => {
  const oldRing = ringOf("k1");
  const blob = sealForUser(oldRing, "U1", TOKEN);
  const newRing = ringOf("k1", "k2");

  const opened = openForUser(newRing, "U1", blob);
  assert.equal(opened.token, TOKEN);
  assert.equal(opened.kid, "k1");
  assert.equal(opened.needsRotation, true);

  // The active key itself does not need rotation.
  assert.equal(
    openForUser(newRing, "U1", sealForUser(newRing, "U1", TOKEN)).needsRotation,
    false,
  );
});

test("records with unsupported/garbage formats are refused", () => {
  const ring = ringOf("k1");
  assert.throws(() => openForUser(ring, "U1", "not json"), /not valid JSON/);
  assert.throws(() => openForUser(ring, "U1", "[]"), /unsupported format/);
  assert.throws(() => openForUser(ring, "U1", '{"v":3}'), /unsupported format/);
  assert.throws(
    () => openForUser(ring, "U1", '{"v":2,"kid":"k1"}'),
    /missing its salt/,
  );
});
