import { registerSecret } from "./redact.js";

/**
 * The master-key file and the key ring it describes.
 *
 * Format (one entry per line):
 *
 *     # comments and blank lines are ignored
 *     k1:<64 hex chars>          # kept for decrypting old records
 *     k2:<64 hex chars>          # LAST key line = active key for new records
 *     legacy:<64 hex chars>      # optional: the old ENCRYPTION_KEY (v1 records)
 *
 * Rotation is append-only: add a new key line at the end, restart (or run
 * `bun run rotate-keys`), then delete the old line once nothing uses it any
 * more. A `legacy:` line never becomes active; it only unlocks records written
 * by the pre-v2 format.
 */

export interface MasterKey {
  id: string;
  /** 32 raw bytes. */
  key: Buffer;
}

export interface KeyRing {
  /** Every non-legacy key, in file order. */
  keys: readonly MasterKey[];
  /** Last non-legacy key: used for new encryptions. */
  active: MasterKey;
  byId: ReadonlyMap<string, MasterKey>;
  /** Old ENCRYPTION_KEY for v1 records, when a `legacy:` line exists. */
  legacy: Buffer | null;
}

const KEY_BYTES = 32;
const HEX_64 = /^[0-9a-fA-F]{64}$/;
const KEY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const LEGACY_KEY_ID = "legacy";

/** All-zero or a single repeated byte: not a key anybody generated properly. */
export function isWeakKey(key: Buffer): boolean {
  if (key.length !== KEY_BYTES) return true;
  const first = key[0];
  for (const byte of key) {
    if (byte !== first) return false;
  }
  return true;
}

function sourceName(source: string | undefined): string {
  return source && source.trim().length > 0 ? source : "encryption keys";
}

/**
 * Parse the keys file. Throws on anything ambiguous: an unknown id shape, a
 * duplicate id, duplicate key material, malformed hex, a weak key, or a file
 * with no active (non-legacy) key.
 *
 * Errors name the line and the key id only; they never include key material.
 */
export function parseKeysFile(raw: string, source?: string): KeyRing {
  const where = sourceName(source);
  const keys: MasterKey[] = [];
  const seenIds = new Map<string, number>(); // id -> line number
  const seenMaterial = new Map<string, string>(); // hex -> id
  let legacy: Buffer | null = null;
  let legacyLine: number | null = null;

  const lines = raw.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    // Full-line comments, blank lines, and trailing comments after whitespace
    // are ignored ("k1:<hex>   # kept for old records").
    const line = (lines[index] ?? "").replace(/\s+#.*$/, "").trim();
    if (line.length === 0 || line.startsWith("#")) continue;

    const colon = line.indexOf(":");
    if (colon <= 0) {
      throw new Error(
        `${where}: line ${lineNumber} is not in "<keyId>:<64 hex chars>" form`,
      );
    }

    const id = line.slice(0, colon).trim();
    const hex = line.slice(colon + 1).trim();

    if (!KEY_ID.test(id)) {
      throw new Error(
        `${where}: line ${lineNumber} has an invalid key id "${id}" (use 1-32 letters, digits, "_" or "-")`,
      );
    }

    const previous = seenIds.get(id);
    if (previous !== undefined) {
      throw new Error(
        `${where}: line ${lineNumber} repeats key id "${id}" (first used on line ${previous})`,
      );
    }
    seenIds.set(id, lineNumber);

    if (!HEX_64.test(hex)) {
      throw new Error(
        `${where}: line ${lineNumber} key "${id}" must be exactly 64 hex characters (generate one with: openssl rand -hex 32)`,
      );
    }

    const key = Buffer.from(hex, "hex");
    if (isWeakKey(key)) {
      key.fill(0);
      throw new Error(
        `${where}: line ${lineNumber} key "${id}" is all identical bytes (not a real key); generate one with: openssl rand -hex 32`,
      );
    }

    const normalized = hex.toLowerCase();
    const materialOwner = seenMaterial.get(normalized);
    if (materialOwner !== undefined) {
      key.fill(0);
      throw new Error(
        `${where}: line ${lineNumber} key "${id}" is the same material as "${materialOwner}"; a rotation must use a new key`,
      );
    }
    seenMaterial.set(normalized, id);

    if (id === LEGACY_KEY_ID) {
      legacy = key;
      legacyLine = lineNumber;
      continue;
    }

    keys.push({ id, key });
  }

  if (keys.length === 0) {
    throw new Error(
      `${where}: no keys found; add at least one "<keyId>:<64 hex chars>" line (openssl rand -hex 32)` +
        (legacyLine !== null ? " (a legacy: line alone cannot encrypt new records)" : ""),
    );
  }

  const active = keys[keys.length - 1];
  if (active === undefined) {
    throw new Error(`${where}: no active key`);
  }

  return {
    keys,
    active,
    byId: new Map(keys.map((master) => [master.id, master])),
    legacy,
  };
}

/** Ring for `ALLOW_INSECURE_ENV_SECRETS` local dev, from one ENCRYPTION_KEY. */
export function keyRingFromSingleKey(key: Buffer, id = "k1"): KeyRing {
  if (key.length !== KEY_BYTES) {
    throw new Error(`Encryption key must be ${KEY_BYTES} bytes`);
  }
  const master: MasterKey = { id, key };
  return {
    keys: [master],
    active: master,
    byId: new Map([[id, master]]),
    // The single dev key also unlocks v1 records written before the upgrade.
    legacy: key,
  };
}

/** Log-safe description: key ids only, never material. */
export function describeKeyRing(ring: KeyRing): string {
  const ids = ring.keys.map((master) =>
    master.id === ring.active.id ? `${master.id} (active)` : master.id,
  );
  if (ring.legacy) ids.push(LEGACY_KEY_ID);
  return ids.join(", ");
}

/**
 * Register master-key material (hex and base64 forms) with the redactor, so an
 * accidental log of key bytes is masked. Buffers themselves are deliberately
 * not registered: only their printable encodings can end up in a log line.
 */
export function registerKeyRing(ring: KeyRing): void {
  const remember = (key: Buffer): void => {
    registerSecret(key.toString("hex"));
    registerSecret(key.toString("base64"));
  };
  for (const master of ring.keys) remember(master.key);
  if (ring.legacy) remember(ring.legacy);
}
