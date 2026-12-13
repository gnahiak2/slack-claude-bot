import path from "node:path";
import { pathToFileURL } from "node:url";

import { describeKeyRing, registerKeyRing } from "./keys.js";
import { log, logError } from "./logging.js";
import { loadKeyRing } from "./secrets.js";
import { UserStore } from "./store.js";

/**
 * `npm run rotate-keys` / `docker compose run --rm bot node dist/rotateKeys.js`
 *
 * Re-encrypts every stored credential with the active key (the last key line in
 * the keys file) and prints counts only — never a token, never key material.
 *
 * Typical rotation:
 *
 *   1. append `k2:<openssl rand -hex 32>` to ./secrets/encryption_keys
 *   2. restart the bot (records migrate lazily) and/or run this script
 *   3. remove the old `k1:` line once no record references it
 *
 * This script needs the keys file and data/users.json only; it does not touch
 * Slack.
 */

function formatCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts);
  if (entries.length === 0) return "(no records)";
  return entries.map(([kid, count]) => `${kid}=${count}`).join(", ");
}

export async function rotateKeys(): Promise<number> {
  const dataDir = path.resolve(process.env.DATA_DIR ?? "data");
  const keys = await loadKeyRing({ log });
  registerKeyRing(keys);

  const store = new UserStore(path.join(dataDir, "users.json"), keys, { log });
  await store.init();

  const report = await store.rotateAll();

  log(
    `rotate-keys: ${report.total} record(s): ${report.reencrypted} re-encrypted, ` +
      `${report.alreadyActive} already on the active key, ${report.failed} unreadable`,
  );
  log(
    `rotate-keys: keys used before: ${formatCounts(report.kidsBefore)}; ` +
      `after: ${formatCounts(report.kidsAfter)}`,
  );
  log(`rotate-keys: keys file has ${describeKeyRing(keys)}`);

  if (report.failed > 0) {
    logError(
      "rotate-keys: some records could not be decrypted and were left untouched " +
        "(no values printed). Restore the missing key line, or ask those users to " +
        "run /claude-login again.",
    );
    return 1;
  }

  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  rotateKeys()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      logError(
        `rotate-keys: ${err instanceof Error ? err.message : "unknown error"}`,
      );
      process.exitCode = 1;
    });
}
