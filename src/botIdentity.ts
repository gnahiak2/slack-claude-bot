/**
 * The bot's own Slack identity (`auth.test`), and what to do while it is
 * unknown.
 *
 * The connect link pins the workspace with the documented `team` parameter, and
 * the OAuth `state` is bound to the bot's team/enterprise. Both need `auth.test`
 * to have answered. `auth.test` is also the one call startup makes that can fail
 * for a transient reason, and issuing a link with no team would let Slack pick
 * any workspace the user has a session on — so the answer is retried, and no
 * link is issued until it is known.
 */

export interface BotIdentity {
  userId: string;
  /** The bot's own username, when Slack reports one (for the startup log). */
  userName: string;
  teamId: string;
  enterpriseId: string;
}

export const UNKNOWN_IDENTITY: BotIdentity = Object.freeze({
  userId: "",
  userName: "",
  teamId: "",
  enterpriseId: "",
});

function nonEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** Normalize an `auth.test` body (or anything shaped like one). */
export function identityFromAuthTest(response: unknown): BotIdentity {
  if (typeof response !== "object" || response === null) return { ...UNKNOWN_IDENTITY };
  const body = response as {
    user_id?: unknown;
    user?: unknown;
    team_id?: unknown;
    enterprise_id?: unknown;
  };
  return {
    userId: nonEmpty(body.user_id),
    userName: nonEmpty(body.user),
    teamId: nonEmpty(body.team_id),
    enterpriseId: nonEmpty(body.enterprise_id),
  };
}

/** True when the identity is complete enough to issue a connect link. */
export function canPinWorkspace(identity: { teamId: string }): boolean {
  return identity.teamId.length > 0;
}

export const IDENTITY_ATTEMPTS = 3;
export const IDENTITY_RETRY_MS = 500;

/** `auth.test` errors that mean the bot token itself will never work. */
const REJECTED_TOKEN_ERRORS: ReadonlySet<string> = new Set([
  "invalid_auth",
  "not_authed",
  "account_inactive",
  "token_revoked",
  "token_expired",
]);

/** True when Slack answered and refused the token, as opposed to being unreachable. */
function isRejectedToken(error: unknown): boolean {
  const code = (error as { data?: { error?: unknown } } | null)?.data?.error;
  return typeof code === "string" && REJECTED_TOKEN_ERRORS.has(code);
}

/**
 * Ask for the identity up to `attempts` times. A refused token is thrown: over
 * HTTP nothing else at startup would notice it, and the bot would look healthy
 * without being able to answer. Any other failure is not fatal: the
 * caller keeps whatever it already knew and can ask again later (that is how
 * `createConnectUrl` recovers without a restart).
 */
export async function fetchBotIdentity(args: {
  call: () => Promise<unknown>;
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}): Promise<BotIdentity> {
  const attempts = Math.max(1, args.attempts ?? IDENTITY_ATTEMPTS);
  const delayMs = Math.max(0, args.delayMs ?? IDENTITY_RETRY_MS);
  const sleep =
    args.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => {
        // Not unref'd: at startup nothing else keeps the process alive yet.
        setTimeout(resolve, ms);
      }));

  let last: BotIdentity = { ...UNKNOWN_IDENTITY };
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const identity = identityFromAuthTest(await args.call());
      if (canPinWorkspace(identity)) return identity;
      last = identity;
      args.log?.(
        `auth.test answered without a team id (attempt ${attempt}/${attempts}); retrying`,
      );
    } catch (error) {
      if (isRejectedToken(error)) throw error;
      args.log?.(
        `auth.test failed (attempt ${attempt}/${attempts}): ${
          error instanceof Error ? error.message : "unknown error"
        }`,
      );
    }
    if (attempt < attempts && delayMs > 0) await sleep(delayMs * 2 ** (attempt - 1));
  }
  return last;
}
