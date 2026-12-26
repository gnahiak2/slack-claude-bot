/**
 * Which commit this container is running, for the public `/healthz` route.
 *
 * Two sources, most specific first:
 *
 *  1. `SOURCE_COMMIT` in the container's runtime environment — what Coolify
 *     puts in its `.env` for the container it deployed, and what the image ENV
 *     built from Orchard's `GIT_SHA` build arg contains;
 *  2. `/app/COMMIT` in the image itself, written at build time by
 *     `docker/resolve-commit.sh` from the git metadata of the build context.
 *
 * The health route reports whichever it finds so a deployment can be verified
 * from outside: a bare 200 is not proof of anything, because the container that
 * is being replaced answers 200 until the swap.
 *
 * Orchard passes `GIT_SHA` as a build arg, but its builder produces the literal
 * `unknown` when its own `git rev-parse HEAD` fails, which is why (2) exists: it
 * needs no build argument at all and no git binary in the image.
 *
 * Only a full 40-character hex object name is accepted, from any source.
 * Anything else — unset, empty, a branch name, that `unknown` placeholder, a
 * short SHA, a value with anything inside it beyond hex digits — is treated as
 * "no commit": the route then reports just `{"ok":true}`, so an unusable value
 * is never echoed back to the internet as if it identified the build.
 * Surrounding whitespace (a trailing newline from a secret file, say) is
 * trimmed first.
 */

import { readFileSync } from "node:fs";

/** Where the image records the commit it was built from (empty when unknown). */
export const COMMIT_FILE = "/app/COMMIT";

/** Exactly a full Git object name: 40 hex digits, no prefix, no suffix. */
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

/** The commit, lowercased so comparisons are stable, or null when unusable. */
export function parseCommit(raw: string | undefined | null): string | null {
  const value = (raw ?? "").trim().toLowerCase();
  return COMMIT_PATTERN.test(value) ? value : null;
}

/**
 * The commit recorded at build time, or null when the file is missing, empty,
 * unreadable or does not hold a full SHA. Never throws: a build without git
 * metadata is normal and leaves the file empty.
 */
export function readCommitFile(file: string = COMMIT_FILE): string | null {
  try {
    return parseCommit(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * The commit to report: a valid runtime `SOURCE_COMMIT` wins, otherwise the
 * build-time file, otherwise null. Every value goes through `parseCommit`, so
 * an unvalidated string can never reach the health route.
 *
 * `file` is the build-time file to consult; `null` skips it, which is what
 * `parseRuntimeConfig` callers that have no image around them want.
 */
export function resolveCommit(
  env: Record<string, string | undefined>,
  file: string | null = COMMIT_FILE,
): string | null {
  const fromEnv = parseCommit(env.SOURCE_COMMIT);
  if (fromEnv !== null) return fromEnv;
  return file === null ? null : readCommitFile(file);
}
