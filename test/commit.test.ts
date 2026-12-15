import "./keepAlive.js";
/**
 * The commit `/healthz` reports: only a full 40-character hex object name is
 * accepted, so an unset, truncated or placeholder `SOURCE_COMMIT` never looks
 * like a build identifier.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { parseCommit } from "../src/commit.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

test("commit: a full lower-case SHA is kept as-is", () => {
  assert.equal(parseCommit(SHA), SHA);
});

test("commit: an upper-case SHA is normalized to lower case", () => {
  assert.equal(parseCommit(SHA.toUpperCase()), SHA);
});

test("commit: surrounding whitespace is tolerated", () => {
  assert.equal(parseCommit(`  ${SHA}\n`), SHA);
  assert.equal(parseCommit(`\t${SHA}`), SHA);
});

test("commit: anything that is not exactly 40 hex characters is null", () => {
  for (const value of [
    undefined,
    null,
    "",
    "   ",
    "unknown",
    "UNKNOWN",
    "main",
    "HEAD",
    SHA.slice(0, 7),
    SHA.slice(0, 12),
    SHA.slice(0, 39),
    `${SHA}0`,
    `0${SHA}`,
    `g${SHA.slice(1)}`,
    `${SHA.slice(0, 20)} ${SHA.slice(20)}`,
    `${SHA}\n${SHA}`,
    `commit:${SHA}`,
  ]) {
    assert.equal(parseCommit(value), null, JSON.stringify(value));
  }
});
