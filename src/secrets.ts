import { promises as fs } from "node:fs";
import type { Stats } from "node:fs";

import { loadEncryptionKey } from "./crypto.js";
import {
  type KeyRing,
  describeKeyRing,
  isWeakKey,
  keyRingFromSingleKey,
  parseKeysFile,
} from "./keys.js";

/**
 * Loading secrets from files.
 *
 * Deployment: every secret lives in a file, mounted at /run/secrets/<name> by
 * docker compose (or pointed at with <NAME>_FILE). Secrets are read once at
 * startup, trimmed, and kept in memory only.
 *
 * Plain secret environment variables are refused: an env var shows up in
 * `docker inspect`, in `/proc/<pid>/environ` and in child processes, which is
 * exactly what this module exists to avoid. `ALLOW_INSECURE_ENV_SECRETS=1`
 * re-enables them for local `bun run dev` and logs a loud warning.
 */

export interface SecretOptions {
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

export interface LoadedSecrets {
  slackBotToken: string;
  slackSigningSecret: string;
  keys: KeyRing;
  /** True when at least one secret came from a plain env var (dev only). */
  insecureEnvSecrets: boolean;
}

/** Env vars that must never carry a secret in a deployment. */
export const PLAINTEXT_SECRET_ENV_KEYS = [
  "SLACK_BOT_TOKEN",
  "SLACK_SIGNING_SECRET",
  "ENCRYPTION_KEY",
] as const;

const DEFAULT_SECRETS_DIR = "/run/secrets";
const BOT_TOKEN_PREFIX = "xoxb-";
const SIGNING_SECRET_HELP =
  "see the Slack app's Basic Information -> App Credentials -> Signing Secret";

export function parseInsecureEnvSecrets(env: NodeJS.ProcessEnv): boolean {
  return /^(1|true|yes|on)$/i.test((env.ALLOW_INSECURE_ENV_SECRETS ?? "").trim());
}

/** Plain secret env vars that are present and non-empty. */
export function plaintextSecretEnvKeys(env: NodeJS.ProcessEnv): string[] {
  return PLAINTEXT_SECRET_ENV_KEYS.filter(
    (name) => (env[name] ?? "").trim() !== "",
  );
}

/**
 * Refuse to start when a secret is supplied through the environment, unless
 * the caller explicitly opted into insecure local development.
 */
export function assertNoPlaintextEnvSecrets(
  env: NodeJS.ProcessEnv,
  insecure: boolean,
): void {
  const present = plaintextSecretEnvKeys(env);
  if (present.length === 0 || insecure) return;

  const list = present.join(", ");
  throw new Error(
    `${list} ${present.length === 1 ? "is" : "are"} set in the environment, but ` +
      "secrets must come from files. Remove the variable(s) and put each secret in a " +
      "file (scripts/init-secrets.sh creates ./secrets for docker compose; " +
      "/run/secrets/<name> is the default, or set <NAME>_FILE). " +
      "ALLOW_INSECURE_ENV_SECRETS=1 is only for local development.",
  );
}

/**
 * Where a secret comes from: `<ENV_NAME>_FILE`, otherwise
 * `/run/secrets/<env_name_lowercased>`.
 */
export function resolveSecretPath(envKey: string, env: NodeJS.ProcessEnv): string {
  const override = (env[`${envKey}_FILE`] ?? "").trim();
  if (override.length > 0) return override;
  if (envKey === "ENCRYPTION_KEYS") {
    // Accept the singular spelling too, so an existing ENCRYPTION_KEY_FILE
    // setup keeps working.
    const legacyOverride = (env.ENCRYPTION_KEY_FILE ?? "").trim();
    if (legacyOverride.length > 0) return legacyOverride;
  }
  return `${DEFAULT_SECRETS_DIR}/${envKey.toLowerCase()}`;
}

function modeString(info: Stats): string {
  return (info.mode & 0o777).toString(8).padStart(3, "0");
}

/**
 * Read one secret file, refusing anything that is not a small, regular,
 * owner-only file.
 *
 * Compose `secrets:` are bind mounts that keep the host file's mode, so a host
 * file with mode 0644 stays 0644 inside the container: the mode check here is
 * what keeps that from silently weakening the setup.
 *
 * The returned buffer belongs to the caller (zero it with `.fill(0)` after
 * use). The path and env var name appear in errors; values never do.
 */
export async function readSecretFile(opts: {
  path: string;
  envKey: string;
}): Promise<Buffer> {
  const { path, envKey } = opts;

  let info: Stats;
  try {
    info = await fs.lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `${envKey}: secret file ${path} not found ` +
          "(create it with scripts/init-secrets.sh, or set " +
          `${envKey}_FILE)`,
      );
    }
    throw new Error(`${envKey}: could not stat secret file ${path}`);
  }

  if (info.isSymbolicLink()) {
    throw new Error(
      `${envKey}: ${path} is a symlink; secret files must be regular files (mode 600)`,
    );
  }

  if (!info.isFile()) {
    throw new Error(
      `${envKey}: ${path} is not a regular file; secret files must be regular files (mode 600)`,
    );
  }

  if ((info.mode & 0o077) !== 0) {
    throw new Error(
      `${envKey}: ${path} is group/world accessible (mode ${modeString(info)}); ` +
        "run: chmod 600 " +
        path,
    );
  }

  try {
    return await fs.readFile(path);
  } catch {
    throw new Error(`${envKey}: could not read secret file ${path}`);
  }
}

/**
 * Slack token shape check. Returns a problem description (no value) or null.
 * Deliberately lenient about length so test/dummy tokens still exercise the
 * rest of startup.
 */
export function validateSlackToken(
  value: string,
  prefix: string,
): string | null {
  if (!value.startsWith(prefix)) {
    return `expected a value starting with "${prefix}"`;
  }
  if (value.length <= prefix.length) {
    return `expected something after "${prefix}"`;
  }
  if (/\s/.test(value)) {
    return "value contains whitespace";
  }
  return null;
}

interface SecretValue {
  value: string;
  /** "file" or "env" (env only with ALLOW_INSECURE_ENV_SECRETS). */
  source: "file" | "env";
  path: string;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    return true; // let readSecretFile produce the precise error
  }
}

/** Read one secret from its file, or from the plain env in insecure dev mode. */
async function readSecret(
  envKey: string,
  opts: Required<Pick<SecretOptions, "env">> & {
    insecure: boolean;
    log: (message: string) => void;
  },
): Promise<SecretValue> {
  const { env, insecure, log } = opts;
  const path = resolveSecretPath(envKey, env);

  if (await fileExists(path)) {
    // Zero the buffer once the value has been decoded into a string. (A JS
    // string cannot be reliably zeroed; the file buffer at least can.)
    const buffer = await readSecretFile({ path, envKey });
    try {
      const value = buffer.toString("utf8").trim();
      if (value.length === 0) {
        throw new Error(`${envKey}: secret file ${path} is empty`);
      }
      return { value, source: "file", path };
    } finally {
      buffer.fill(0);
    }
  }

  if (!insecure) {
    throw new Error(
      `${envKey}: secret file ${path} not found ` +
        "(create it with scripts/init-secrets.sh, or set " +
        `${envKey}_FILE)` +
        (envKey === "SLACK_SIGNING_SECRET" ? `; ${SIGNING_SECRET_HELP}` : ""),
    );
  }

  const fromEnv = (env[envKey] ?? "").trim();
  if (fromEnv.length === 0) {
    throw new Error(
      `${envKey}: secret file ${path} not found and ${envKey} is not set`,
    );
  }

  log(
    `WARNING: ALLOW_INSECURE_ENV_SECRETS is set, so ${envKey} is read from the ` +
      "plain environment. This is for local development only; deployments must " +
      "use secret files.",
  );
  return { value: fromEnv, source: "env", path };
}

async function loadSlackSecret(
  envKey: "SLACK_BOT_TOKEN" | "SLACK_SIGNING_SECRET",
  validate: (value: string) => string | null,
  opts: SecretOptions,
): Promise<{ value: string; insecure: boolean }> {
  const env = opts.env ?? process.env;
  const insecure = parseInsecureEnvSecrets(env);
  assertNoPlaintextEnvSecrets(env, insecure);

  const secret = await readSecret(envKey, {
    env,
    insecure,
    log: opts.log ?? (() => undefined),
  });

  const problem = validate(secret.value);
  if (problem !== null) {
    // Never echo the value; the source path is enough to fix it.
    throw new Error(
      `${envKey}: ${secret.source === "file" ? secret.path : "environment"} ` +
        problem,
    );
  }

  return { value: secret.value, insecure: secret.source === "env" };
}

/** Slack's signing secret is 32 hex characters; a token pasted by mistake is not. */
function signingSecretProblem(value: string): string | null {
  return /^[0-9a-f]{32}$/i.test(value)
    ? null
    : `does not look like a Slack signing secret (32 hex characters; ${SIGNING_SECRET_HELP})`;
}

/** Load and validate the master keys file. */
export async function loadKeyRing(opts: SecretOptions = {}): Promise<KeyRing> {
  const env = opts.env ?? process.env;
  const insecure = parseInsecureEnvSecrets(env);
  assertNoPlaintextEnvSecrets(env, insecure);
  const log = opts.log ?? (() => undefined);

  const envKey = "ENCRYPTION_KEYS";
  const path = resolveSecretPath(envKey, env);

  const ring = (await fileExists(path))
    ? await readKeyRingFile(path)
    : await insecureKeyRingFromEnv(env, path, insecure, log);

  log(`encryption keys: ${describeKeyRing(ring)}`);
  return ring;
}

async function readKeyRingFile(path: string): Promise<KeyRing> {
  const buffer = await readSecretFile({ path, envKey: "ENCRYPTION_KEYS" });
  let text: string;
  try {
    text = buffer.toString("utf8");
  } finally {
    buffer.fill(0);
  }
  if (text.trim().length === 0) {
    throw new Error(`ENCRYPTION_KEYS: secret file ${path} is empty`);
  }
  return parseKeysFile(text, path);
}

async function insecureKeyRingFromEnv(
  env: NodeJS.ProcessEnv,
  path: string,
  insecure: boolean,
  log: (message: string) => void,
): Promise<KeyRing> {
  if (!insecure) {
    throw new Error(
      `ENCRYPTION_KEYS: secret file ${path} not found ` +
        "(create it with scripts/init-secrets.sh, or set " +
        "ENCRYPTION_KEYS_FILE)",
    );
  }

  const raw = (env.ENCRYPTION_KEY ?? "").trim();
  if (raw.length === 0) {
    throw new Error(
      `ENCRYPTION_KEYS: secret file ${path} not found and ENCRYPTION_KEY is not set`,
    );
  }

  const key = loadEncryptionKey(raw);
  if (isWeakKey(key)) {
    key.fill(0);
    throw new Error(
      "ENCRYPTION_KEY is all identical bytes (not a real key); generate one with: openssl rand -hex 32",
    );
  }

  log(
    "WARNING: ALLOW_INSECURE_ENV_SECRETS is set, so ENCRYPTION_KEY is read from " +
      "the plain environment (single key id \"k1\", also used for legacy v1 " +
      "records). Deployments must use a keys file.",
  );

  return keyRingFromSingleKey(key);
}

/** Load everything the bot needs to start. */
export async function loadRuntimeSecrets(
  opts: SecretOptions = {},
): Promise<LoadedSecrets> {
  const bot = await loadSlackSecret(
    "SLACK_BOT_TOKEN",
    (value) => {
      const problem = validateSlackToken(value, BOT_TOKEN_PREFIX);
      return problem === null ? null : `does not look like a Slack token: ${problem}`;
    },
    opts,
  );
  const signing = await loadSlackSecret("SLACK_SIGNING_SECRET", signingSecretProblem, opts);
  const keys = await loadKeyRing(opts);

  return {
    slackBotToken: bot.value,
    slackSigningSecret: signing.value,
    keys,
    insecureEnvSecrets: bot.insecure || signing.insecure,
  };
}

/**
 * Load a secret the bot can run without.
 *
 * Returns null when the file is missing and (in insecure dev mode) the variable
 * is unset, so an optional feature can turn itself off instead of failing
 * startup. The same file rules apply when it *is* present: regular file, no
 * symlink, owner-only mode.
 */
export async function loadOptionalSecret(
  envKey: string,
  opts: SecretOptions = {},
): Promise<string | null> {
  const env = opts.env ?? process.env;
  const insecure = parseInsecureEnvSecrets(env);
  const log = opts.log ?? (() => undefined);
  const path = resolveSecretPath(envKey, env);

  if (await fileExists(path)) {
    const buffer = await readSecretFile({ path, envKey });
    try {
      const value = buffer.toString("utf8").trim();
      return value.length > 0 ? value : null;
    } finally {
      buffer.fill(0);
    }
  }

  const fromEnv = (env[envKey] ?? "").trim();
  if (fromEnv.length === 0) return null;
  if (!insecure) {
    // This feature is optional, so a misplaced secret must not stop the bot:
    // the caller logs this and leaves the feature off. Secrets go in files
    // (an env var is visible in `docker inspect` and /proc/<pid>/environ).
    throw new Error(
      `${envKey}: secret file ${path} not found; put the secret in that file ` +
        "(mode 600) instead of the environment",
    );
  }
  log(
    `WARNING: ALLOW_INSECURE_ENV_SECRETS is set, so ${envKey} is read from the plain ` +
      "environment. This is for local development only; deployments must use secret files.",
  );
  return fromEnv;
}
