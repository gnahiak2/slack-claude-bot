import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

import type { KeyRing } from "./keys.js";

/**
 * Credential envelopes stored inside data/users.json.
 *
 * v2 (current)
 * ------------
 *   dataKey = HKDF-SHA256(masterKey, salt = 16 random bytes, info =
 *             "slack-claude-bot/user-token/v2")
 *   AES-256-GCM with a random 12-byte nonce and
 *             AAD = "v2|<keyId>|<slackUserId>"
 *
 * The salt is stored next to the ciphertext. Because the Slack user id and the
 * key id are authenticated as AAD, a record copied onto another user (or
 * relabelled with another key id) fails to decrypt even though the same master
 * key is involved.
 *
 * v1 (legacy)
 * -----------
 *   AES-256-GCM with the raw ENCRYPTION_KEY, no salt, no AAD. Still readable
 *   when the keys file carries a `legacy:<hex>` line; re-encrypted as v2 on the
 *   next successful read.
 *
 * Tokens are never logged, never included in error messages, and never
 * returned to Slack.
 */

export interface SealedSecretV1 {
  v: 1;
  /** base64 IV (12 bytes) */
  iv: string;
  /** base64 GCM auth tag (16 bytes) */
  tag: string;
  /** base64 ciphertext */
  ct: string;
}

export interface SealedSecretV2 {
  v: 2;
  /** Key id from the keys file, e.g. "k1". */
  kid: string;
  /** base64 HKDF salt (16 bytes) */
  salt: string;
  /** base64 IV (12 bytes) */
  iv: string;
  /** base64 GCM auth tag (16 bytes) */
  tag: string;
  /** base64 ciphertext */
  ct: string;
}

const KEY_BYTES = 32;
const IV_BYTES = 12;
const SALT_BYTES = 16;
const TAG_BYTES = 16;
const MAX_CT_BYTES = 16 * 1024;

export const USER_KEY_INFO = "slack-claude-bot/user-token/v2";

export interface OpenedCredential {
  token: string;
  /** Key id that decrypted this record ("legacy" for the v1 format). */
  kid: string;
  /** True when the record should be re-encrypted with the active key. */
  needsRotation: boolean;
}

/**
 * Parse ENCRYPTION_KEY for `ALLOW_INSECURE_ENV_SECRETS=1` local development.
 *
 * The supported deployment path is a keys file (see keys.ts); this only exists
 * so `npm run dev` works without /run/secrets. Accepts 64 hex chars or base64
 * that decodes to exactly 32 bytes.
 */
export function loadEncryptionKey(raw: string | undefined): Buffer {
  if (raw === undefined || raw.trim() === "") {
    throw new Error(
      "ENCRYPTION_KEY is not set. Generate one with: openssl rand -hex 32",
    );
  }

  const trimmed = raw.trim();
  let key: Buffer;

  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    key = Buffer.from(trimmed, "hex");
  } else {
    // Buffer.from(..., "base64") is lenient, so validate the decoded length
    // rather than the character set. A wrong-length result is rejected below.
    key = Buffer.from(trimmed, "base64");
  }

  if (key.length !== KEY_BYTES) {
    throw new Error(
      `ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes (got ${key.length}). ` +
        "Use 64 hex chars (openssl rand -hex 32) or base64 of 32 bytes.",
    );
  }

  return key;
}

/** HKDF-SHA256(masterKey, salt, "slack-claude-bot/user-token/v2") -> 32 bytes. */
export function deriveUserKey(masterKey: Buffer, salt: Buffer): Buffer {
  const derived = hkdfSync("sha256", masterKey, salt, USER_KEY_INFO, KEY_BYTES);
  return Buffer.from(derived);
}

/** AAD binds a record to one user and one key id. */
export function aadFor(kid: string, slackUserId: string): Buffer {
  return Buffer.from(`v2|${kid}|${slackUserId}`, "utf8");
}

/** v1 envelope, kept for reading records written before key rotation existed. */
export function sealV1(key: Buffer, plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  const sealed: SealedSecretV1 = {
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ct: ct.toString("base64"),
  };

  return JSON.stringify(sealed);
}

export function openV1(key: Buffer, blob: string): string {
  const record = parseRecord(blob);
  if (record.v !== 1) {
    throw new Error("Stored credential has an unsupported format");
  }

  const iv = base64Field(record, "iv", IV_BYTES);
  const tag = base64Field(record, "tag", TAG_BYTES);
  const ct = base64Field(record, "ct", null);

  return decrypt(key, iv, tag, ct, null, "the legacy key");
}

/** Seal `plaintext` for one Slack user with the ring's active key (v2). */
export function sealForUser(
  ring: KeyRing,
  slackUserId: string,
  plaintext: string,
): string {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const { id: kid, key: masterKey } = ring.active;

  // Per-user data key; zeroed as soon as the cipher is done with it.
  const dataKey = deriveUserKey(masterKey, salt);
  try {
    const cipher = createCipheriv("aes-256-gcm", dataKey, iv);
    cipher.setAAD(aadFor(kid, slackUserId));
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();

    const sealed: SealedSecretV2 = {
      v: 2,
      kid,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ct: ct.toString("base64"),
    };

    return JSON.stringify(sealed);
  } finally {
    dataKey.fill(0);
  }
}

/**
 * Open one user's stored credential.
 *
 * Throws a value-free error when the record is malformed, references an
 * unknown key, or fails authentication (wrong key, tampered payload, or a
 * record moved to another user). Callers treat a throw as "ask for /claude-login
 * again".
 */
export function openForUser(
  ring: KeyRing,
  slackUserId: string,
  blob: string,
): OpenedCredential {
  const record = parseRecord(blob);

  if (record.v === 1) {
    if (ring.legacy === null) {
      throw new Error(
        "Stored credential uses the legacy v1 format, but the keys file has no legacy:<hex> line",
      );
    }
    const token = openV1(ring.legacy, blob);
    return { token, kid: "legacy", needsRotation: true };
  }

  if (record.v !== 2) {
    throw new Error("Stored credential has an unsupported format");
  }

  const kid = record.kid;
  if (typeof kid !== "string" || kid.length === 0) {
    throw new Error("Stored credential is missing its key id");
  }

  const master = ring.byId.get(kid);
  if (master === undefined) {
    throw new Error(
      `Stored credential references key id "${kid}", which is not in the keys file`,
    );
  }

  const salt = base64Field(record, "salt", SALT_BYTES);
  const iv = base64Field(record, "iv", IV_BYTES);
  const tag = base64Field(record, "tag", TAG_BYTES);
  const ct = base64Field(record, "ct", null);

  const dataKey = deriveUserKey(master.key, salt);
  try {
    const token = decrypt(
      dataKey,
      iv,
      tag,
      ct,
      aadFor(kid, slackUserId),
      `key "${kid}"`,
    );
    return { token, kid, needsRotation: kid !== ring.active.id };
  } finally {
    dataKey.fill(0);
  }
}

/** Best-effort key id of a stored record, for reports. Never throws. */
export function keyIdOf(stored: string): string {
  try {
    const record = JSON.parse(stored) as { v?: unknown; kid?: unknown };
    if (record.v === 1) return "legacy";
    if (record.v === 2 && typeof record.kid === "string") return record.kid;
  } catch {
    /* fall through */
  }
  return "unknown";
}

function parseRecord(blob: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(blob);
  } catch {
    throw new Error("Stored credential is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Stored credential has an unsupported format");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Decode a base64 field. `expected` is the exact byte length, or null when any
 * non-empty length is acceptable (ciphertext).
 */
function base64Field(
  record: Record<string, unknown>,
  name: string,
  expected: number | null,
): Buffer {
  const raw = record[name];
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(`Stored credential is missing its ${name}`);
  }
  const value = Buffer.from(raw, "base64");
  if (expected !== null && value.length !== expected) {
    throw new Error(`Stored credential has an invalid ${name}`);
  }
  if (value.length === 0 || value.length > MAX_CT_BYTES) {
    throw new Error(`Stored credential has an invalid ${name}`);
  }
  return value;
}

function decrypt(
  key: Buffer,
  iv: Buffer,
  tag: Buffer,
  ct: Buffer,
  aad: Buffer | null,
  label: string,
): string {
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  if (aad !== null) decipher.setAAD(aad);

  try {
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch {
    // Wrong key, tampered payload, or AAD mismatch (another user / key id).
    // Never include ciphertext or key material in the message.
    throw new Error(
      `Stored credential could not be decrypted with ${label} (wrong key, or the record was copied or altered)`,
    );
  }
}

/**
 * Constant-time string comparison for short secrets. Not currently used for
 * tokens (we never compare them), exported for completeness in callers that
 * need it.
 */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
