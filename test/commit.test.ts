import "./keepAlive.js";
/**
 * The commit `/healthz` reports: only a full 40-character hex object name is
 * accepted, so an unset, truncated or placeholder `SOURCE_COMMIT` never looks
 * like a build identifier.
 *
 * The image also records the commit it was built from in `/app/COMMIT` (see
 * `docker/resolve-commit.sh`), which is what makes Orchard work: its builder
 * hands the build the literal `unknown` as `GIT_SHA`, and the runtime falls
 * back to that file instead of reporting nothing.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";

import { COMMIT_FILE, parseCommit, readCommitFile, resolveCommit } from "../src/commit.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";

/** Path to the build-time resolver the Dockerfile runs. */
const RESOLVER = fileURLToPath(new URL("../docker/resolve-commit.sh", import.meta.url));

/** A throw-away directory removed when the test finishes. */
function tempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "scb-commit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Write a file, creating its parents. */
function write(file: string, contents: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

/** Run the resolver over `context` and return what it wrote ("<empty>" if nothing). */
function resolve(context: string, outDir: string): string {
  const out = path.join(outDir, "COMMIT");
  const run = spawnSync("sh", [RESOLVER, context, out], { encoding: "utf8" });
  assert.equal(run.status, 0, `resolve-commit.sh failed: ${run.stderr}`);
  return readFileSync(out, "utf8");
}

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

test("commit: the build-time file is read and validated like any other source", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "COMMIT");

  assert.equal(readCommitFile(file), null, "a missing file is no commit");

  write(file, "");
  assert.equal(readCommitFile(file), null, "an empty file is no commit");

  write(file, "unknown\n");
  assert.equal(readCommitFile(file), null, "the placeholder is not a commit");

  write(file, `${SHA.toUpperCase()}\n`);
  assert.equal(readCommitFile(file), SHA, "a real SHA is read, trimmed and lower-cased");
});

test("commit: SOURCE_COMMIT wins over the build-time file only when it is valid", (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, "COMMIT");
  write(file, `${OTHER_SHA}\n`);

  assert.equal(resolveCommit({ SOURCE_COMMIT: SHA }, file), SHA);
  assert.equal(resolveCommit({ SOURCE_COMMIT: SHA.toUpperCase() }, file), SHA);

  // Orchard's builder sends this; the image's own file has to take over.
  assert.equal(resolveCommit({ SOURCE_COMMIT: "unknown" }, file), OTHER_SHA);
  assert.equal(resolveCommit({}, file), OTHER_SHA);
  assert.equal(resolveCommit({ SOURCE_COMMIT: "" }, file), OTHER_SHA);
  assert.equal(resolveCommit({ SOURCE_COMMIT: SHA.slice(0, 7) }, file), OTHER_SHA);

  // Nothing anywhere: no commit, never a blank one.
  assert.equal(resolveCommit({}, path.join(dir, "absent")), null);
  assert.equal(resolveCommit({}, null), null);
});

test("commit: the build-time file has a stable default path", () => {
  assert.equal(COMMIT_FILE, "/app/COMMIT");
});

test("resolve-commit.sh: a detached HEAD is the object name in .git/HEAD", (t) => {
  const dir = tempDir(t);
  const context = path.join(dir, "context");
  write(path.join(context, ".git", "HEAD"), `${SHA.toUpperCase()}\n`);

  assert.equal(resolve(context, dir), `${SHA}\n`);
});

test("resolve-commit.sh: a loose branch ref is read from .git/refs/heads", (t) => {
  const dir = tempDir(t);
  const context = path.join(dir, "context");
  write(path.join(context, ".git", "HEAD"), "ref: refs/heads/production\n");
  write(path.join(context, ".git", "refs", "heads", "production"), `${SHA}\n`);

  assert.equal(resolve(context, dir), `${SHA}\n`);
});

test("resolve-commit.sh: a nested branch name resolves through subdirectories", (t) => {
  const dir = tempDir(t);
  const context = path.join(dir, "context");
  write(path.join(context, ".git", "HEAD"), "ref: refs/heads/feature/one\n");
  write(path.join(context, ".git", "refs", "heads", "feature", "one"), `${OTHER_SHA}\n`);

  assert.equal(resolve(context, dir), `${OTHER_SHA}\n`);
});

test("resolve-commit.sh: a packed ref is read from packed-refs", (t) => {
  const dir = tempDir(t);
  const context = path.join(dir, "context");
  write(path.join(context, ".git", "HEAD"), "ref: refs/heads/production\n");
  write(
    path.join(context, ".git", "packed-refs"),
    [
      "# pack-refs with: peeled fully-peeled sorted",
      `^${OTHER_SHA}`,
      `${SHA} refs/heads/main`,
      `${OTHER_SHA} refs/heads/production`,
      "",
    ].join("\n"),
  );

  assert.equal(resolve(context, dir), `${OTHER_SHA}\n`);
});

test("resolve-commit.sh: a packed ref on a last line without a newline still resolves", (t) => {
  const dir = tempDir(t);
  const context = path.join(dir, "context");
  write(path.join(context, ".git", "HEAD"), "ref: refs/heads/production\n");
  write(path.join(context, ".git", "packed-refs"), `${SHA} refs/heads/main\n${OTHER_SHA} refs/heads/production`);

  assert.equal(resolve(context, dir), `${OTHER_SHA}\n`);
});

test("resolve-commit.sh: a loose ref wins over a packed one", (t) => {
  const dir = tempDir(t);
  const context = path.join(dir, "context");
  write(path.join(context, ".git", "HEAD"), "ref: refs/heads/production\n");
  write(path.join(context, ".git", "refs", "heads", "production"), `${SHA}\n`);
  write(path.join(context, ".git", "packed-refs"), `${OTHER_SHA} refs/heads/production\n`);

  assert.equal(resolve(context, dir), `${SHA}\n`);
});

test("resolve-commit.sh: no .git at all writes an empty file and succeeds", (t) => {
  const dir = tempDir(t);
  const context = path.join(dir, "context");
  mkdirSync(context, { recursive: true });
  write(path.join(context, "package.json"), "{}\n");

  assert.equal(resolve(context, dir), "");
});

test("resolve-commit.sh: a .git that is a FILE (linked worktree) writes an empty file", (t) => {
  const dir = tempDir(t);
  const context = path.join(dir, "context");
  mkdirSync(context, { recursive: true });
  write(path.join(context, ".git"), "gitdir: /somewhere/else/.git/worktrees/wt\n");

  assert.equal(resolve(context, dir), "");
});

test("resolve-commit.sh: missing or unreadable metadata writes an empty file", (t) => {
  const dir = tempDir(t);

  const noHead = path.join(dir, "no-head");
  write(path.join(noHead, ".git", "packed-refs"), `${SHA} refs/heads/production\n`);
  assert.equal(resolve(noHead, dir), "");

  const emptyHead = path.join(dir, "empty-head");
  write(path.join(emptyHead, ".git", "HEAD"), "");
  assert.equal(resolve(emptyHead, dir), "");

  const unknownRef = path.join(dir, "unknown-ref");
  write(path.join(unknownRef, ".git", "HEAD"), "ref: refs/heads/production\n");
  assert.equal(resolve(unknownRef, dir), "");

  // A shallow clone has HEAD, the ref and a `shallow` file listing the boundary
  // commits; the boundary file is not in the context and must not matter.
  const shallow = path.join(dir, "shallow");
  write(path.join(shallow, ".git", "HEAD"), "ref: refs/heads/production\n");
  write(path.join(shallow, ".git", "refs", "heads", "production"), `${SHA}\n`);
  assert.equal(resolve(shallow, dir), `${SHA}\n`);
});

test("resolve-commit.sh: a malformed ref never becomes a reported commit", (t) => {
  const dir = tempDir(t);
  const context = path.join(dir, "context");

  // A short, a branch-name-ish and an over-long value: all must be dropped, or
  // the health route would echo whatever git metadata happened to hold.
  for (const value of ["abc1234", "ref: refs/heads/main", `${SHA}0`, `g${SHA.slice(1)}`]) {
    write(path.join(context, ".git", "HEAD"), "ref: refs/heads/production\n");
    write(path.join(context, ".git", "refs", "heads", "production"), `${value}\n`);
    assert.equal(resolve(context, dir), "", JSON.stringify(value));
  }
});
