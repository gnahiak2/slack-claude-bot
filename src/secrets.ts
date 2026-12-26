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
 * Loading secrets.
 *
 * Each secret comes from its file when that file exists (`<NAME>_FILE`,
 * otherwise /run/secrets/<name>), and from the environment variable of the same
 * name otherwise, which is how `.env` supplies it. Secrets are read once at
 * startup and trimmed.
 *
 * The file wins so that an install with secret files keeps its master key
 * whatever `.env` says; a variable ignored that way is logged by name.
 *
 * A secret in the environment is visible in `docker inspect` and to root in
 * `/proc/<pid>/environ`. Agents never see it: their environment is built from an
 * allowlist (`buildAgentEnv`) and they run under another uid.
 */

export interface SecretOptions {
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

export interface LoadedSecrets {
  slackBotToken: string;
  slackSigningSecret: string;
  keys: KeyRing;
  /** Names of the secrets that came from the environment instead of a file. */
  fromEnv: string[];
}

const DEFAULT_SECRETS_DIR = "/run/secrets";
const BOT_TOKEN_PREFIX = "xoxb-";
const SIGNING_SECRET_HELP =
  "see the Slack app's Basic Information -> App Credentials -> Signing Secret";

function envValue(env: NodeJS.ProcessEnv, name: string): string {
  return (env[name] ?? "").trim();
}

function logIgnoredEnv(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
  path: string,
  log: (message: string) => void,
): void {
  for (const name of names) {
    if (envValue(env, name) !== "") {
      log(`secrets: ${name} in the environment is ignored because ${path} exists`);
    }
  }
}

function missingSecretError(envKey: string, path: string, hint = ""): Error {
  return new Error(
    `${envKey}: not set, and secret file ${path} not found ` +
      `(set ${envKey} in .env, or create the file with scripts/init-secrets.sh)${hint}`,
  );
}

/**
 * Where a secret's file is: `<ENV_NAME>_FILE`, otherwise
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

/** Read one secret from its file or the environment; null when neither has it. */
async function readSecret(
  envKey: string,
  opts: SecretOptions,
): Promise<SecretValue | null> {
  const env = opts.env ?? process.env;
  const path = resolveSecretPath(envKey, env);

  if (await fileExists(path)) {
    // Zero the buffer once the value has been decoded into a string. (A JS
    // string cannot be reliably zeroed; the file buffer at least can.)
    const buffer = await readSecretFile({ path, envKey });
    try {
      logIgnoredEnv(env, [envKey], path, opts.log ?? (() => undefined));
      return { value: buffer.toString("utf8").trim(), source: "file", path };
    } finally {
      buffer.fill(0);
    }
  }

  const value = envValue(env, envKey);
  return value === "" ? null : { value, source: "env", path };
}

async function loadSlackSecret(
  envKey: "SLACK_BOT_TOKEN" | "SLACK_SIGNING_SECRET",
  validate: (value: string) => string | null,
  opts: SecretOptions,
): Promise<SecretValue> {
  const secret = await readSecret(envKey, opts);
  if (secret === null) {
    throw missingSecretError(
      envKey,
      resolveSecretPath(envKey, opts.env ?? process.env),
      envKey === "SLACK_SIGNING_SECRET" ? `; ${SIGNING_SECRET_HELP}` : "",
    );
  }
  if (secret.value === "") {
    throw new Error(`${envKey}: secret file ${secret.path} is empty`);
  }

  const problem = validate(secret.value);
  if (problem !== null) {
    // Never echo the value; the source is enough to fix it.
    throw new Error(
      `${envKey}: ${secret.source === "file" ? secret.path : "the environment value"} ` +
        problem,
    );
  }
  return secret;
}

/** Slack's signing secret is 32 hex characters; a token pasted by mistake is not. */
function signingSecretProblem(value: string): string | null {
  return /^[0-9a-f]{32}$/i.test(value)
    ? null
    : `does not look like a Slack signing secret (32 hex characters; ${SIGNING_SECRET_HELP})`;
}

/** Load and validate the master keys, from the keys file or the environment. */
export async function loadKeyRing(opts: SecretOptions = {}): Promise<KeyRing> {
  return (await loadKeyRingWithSource(opts)).ring;
}

async function loadKeyRingWithSource(
  opts: SecretOptions,
): Promise<{ ring: KeyRing; fromEnv: string | null }> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? (() => undefined);
  const path = resolveSecretPath("ENCRYPTION_KEYS", env);

  let ring: KeyRing;
  let fromEnv: string | null = null;
  if (await fileExists(path)) {
    ring = await readKeyRingFile(path);
    logIgnoredEnv(env, ["ENCRYPTION_KEYS", "ENCRYPTION_KEY"], path, log);
  } else if (envValue(env, "ENCRYPTION_KEYS") !== "") {
    fromEnv = "ENCRYPTION_KEYS";
    // A .env value is one line, so entries are separated by commas there.
    ring = parseKeysFile(envValue(env, fromEnv).replaceAll(",", "\n"), fromEnv);
  } else if (envValue(env, "ENCRYPTION_KEY") !== "") {
    fromEnv = "ENCRYPTION_KEY";
    ring = singleKeyRing(envValue(env, fromEnv));
  } else {
    throw missingSecretError("ENCRYPTION_KEYS", path);
  }

  log(`encryption keys: ${describeKeyRing(ring)}`);
  return { ring, fromEnv };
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

/** ENCRYPTION_KEY: one bare key, id "k1", which also reads legacy v1 records. */
function singleKeyRing(raw: string): KeyRing {
  const key = loadEncryptionKey(raw);
  if (isWeakKey(key)) {
    key.fill(0);
    throw new Error(
      "ENCRYPTION_KEY is all identical bytes (not a real key); generate one with: openssl rand -hex 32",
    );
  }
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
  const keys = await loadKeyRingWithSource(opts);

  return {
    slackBotToken: bot.value,
    slackSigningSecret: signing.value,
    keys: keys.ring,
    fromEnv: [
      ...(bot.source === "env" ? ["SLACK_BOT_TOKEN"] : []),
      ...(signing.source === "env" ? ["SLACK_SIGNING_SECRET"] : []),
      ...(keys.fromEnv === null ? [] : [keys.fromEnv]),
    ],
  };
}

/**
 * Load a secret the bot can run without.
 *
 * Returns null when it is in neither place, so an optional feature can turn
 * itself off instead of failing startup. The same file rules apply when a file
 * is present: regular file, no symlink, owner-only mode.
 */
export async function loadOptionalSecret(
  envKey: string,
  opts: SecretOptions = {},
): Promise<string | null> {
  return (await readSecret(envKey, opts))?.value || null;
}
