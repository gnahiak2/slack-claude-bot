import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  isSafeSlackTs,
  sanitizeFilename,
  uniqueFilename,
} from "../src/uploads.ts";

test("sanitizeFilename: path traversal is neutralised", () => {
  const name = sanitizeFilename("../../etc/passwd");
  assert.doesNotMatch(name, /[/\\]/);
  assert.equal(name.includes(".."), false);
  assert.notEqual(name, "..");
  assert.doesNotMatch(name, /^\./);
});

test("sanitizeFilename: separators and nesting collapse to underscores", () => {
  assert.equal(sanitizeFilename("a/b"), "a_b");
  assert.equal(sanitizeFilename("a\\b"), "a_b");
  assert.equal(sanitizeFilename("/etc/shadow"), "_etc_shadow");
  assert.equal(sanitizeFilename(".."), "file");
  assert.equal(sanitizeFilename("../.."), "file");
});

test("sanitizeFilename: control characters, bidi and zero-width are stripped", () => {
  const name = sanitizeFilename("a\u0000b\u001f\u007f\u200bc\u202ed.png");
  assert.equal(name, "abcd.png");
});

test("sanitizeFilename: unicode is kept", () => {
  assert.equal(sanitizeFilename("résumé 你好 (1).png"), "résumé 你好 (1).png");
  // Emoji (surrogate pair) survives the byte-length cap intact.
  const emoji = sanitizeFilename("🐟".repeat(10) + ".png");
  assert.doesNotMatch(emoji, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
});

test("sanitizeFilename: empty and whitespace fall back", () => {
  assert.equal(sanitizeFilename(""), "file");
  assert.equal(sanitizeFilename("   "), "file");
  assert.equal(sanitizeFilename("/"), "file");
  assert.equal(sanitizeFilename("..."), "file");
});

test("sanitizeFilename: long names are capped but keep the extension", () => {
  const name = sanitizeFilename(`${"a".repeat(500)}.png`);
  assert.ok(Buffer.byteLength(name, "utf8") <= 80, `too long: ${name.length}`);
  assert.match(name, /\.png$/);

  const unicode = sanitizeFilename(`${"你".repeat(200)}.pdf`);
  assert.ok(Buffer.byteLength(unicode, "utf8") <= 80);
  assert.match(unicode, /\.pdf$/);
});

test("sanitizeFilename: no absolute path or traversal can survive", () => {
  for (const raw of ["../../etc/passwd", "/app/data/users.json", "..", "a/../../b"]) {
    const name = sanitizeFilename(raw);
    assert.equal(name.startsWith("/"), false);
    assert.equal(name.includes(".."), false);
    assert.equal(name.includes("/"), false);
  }
});

test("uniqueFilename: collisions get a numeric suffix", () => {
  const taken = new Set<string>();
  assert.equal(uniqueFilename("a.png", taken), "a.png");
  assert.equal(uniqueFilename("a.png", taken), "a-2.png");
  assert.equal(uniqueFilename("a.png", taken), "a-3.png");
  assert.equal(uniqueFilename("noext", taken), "noext");
  assert.equal(uniqueFilename("noext", taken), "noext-2");
});

test("isSafeSlackTs: accepts Slack timestamps only", () => {
  assert.equal(isSafeSlackTs("1700000000.000100"), true);
  assert.equal(isSafeSlackTs("../1700000000"), false);
  assert.equal(isSafeSlackTs(""), false);
  assert.equal(isSafeSlackTs("1700000000"), false);
  assert.equal(isSafeSlackTs("1700000000.000100/x"), false);
});
