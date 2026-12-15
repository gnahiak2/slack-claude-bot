/**
 * Which commit this container is running, for the public `/healthz` route.
 *
 * Coolify passes the commit it deployed as `SOURCE_COMMIT` in the container's
 * runtime environment (see `docker-compose.coolify.yml`). The health route
 * reports it so a deployment can be verified from outside: a bare 200 is not
 * proof of anything, because the container that is being replaced answers 200
 * until the swap.
 *
 * Only a full 40-character hex object name is accepted. Anything else — unset,
 * empty, a branch name, Coolify's `unknown` placeholder, a short SHA, a value
 * with anything inside it beyond hex digits — is treated as "no commit": the
 * route then reports just `{"ok":true}`, so an unusable value is never echoed
 * back to the internet as if it identified the build. Surrounding whitespace
 * (a trailing newline from a secret file, say) is trimmed first.
 */

/** Exactly a full Git object name: 40 hex digits, no prefix, no suffix. */
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

/** The commit, lowercased so comparisons are stable, or null when unusable. */
export function parseCommit(raw: string | undefined | null): string | null {
  const value = (raw ?? "").trim().toLowerCase();
  return COMMIT_PATTERN.test(value) ? value : null;
}
