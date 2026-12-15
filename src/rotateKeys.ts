import path from "node:path";
import { pathToFileURL } from "node:url";

import { ChannelConfigStore } from "./channelConfig.js";
import { ConnectorStore } from "./connectors.js";
import { describeKeyRing, registerKeyRing } from "./keys.js";
import { log, logError } from "./logging.js";
import { MemoryStore } from "./memory.js";
import { ScheduleStore } from "./schedules.js";
import { loadKeyRing } from "./secrets.js";
import { PendingRevocationStore } from "./slackRevocations.js";
import { SlackUserTokenStore } from "./slackUserTokens.js";
import { UserStore } from "./store.js";
import type { RotationReport } from "./store.js";

/**
 * `npm run rotate-keys` / `docker compose run --rm bot node dist/rotateKeys.js`
 *
 * Re-encrypts every sealed store with the active key (the last key line in the
 * keys file): credentials (`users.json`), memory notes (`memory.json`),
 * schedule prompts (`schedules.json`), channel instructions (`channels.json`),
 * connector URLs/auth headers (`connectors.json`), Slack account tokens
 * (`slack-tokens.json`) and grants still waiting to be revoked
 * (`slack-pending-revocations.json`). It prints counts per
 * store only — never a token, note, prompt, instruction, URL or header value,
 * never key material — and exits non-zero if any record still uses an old key
 * or cannot be decrypted.
 *
 * Typical rotation:
 *
 *   1. append `k2:<openssl rand -hex 32>` to ./secrets/encryption_keys
 *   2. STOP the bot (see below), run this script, then start the bot again
 *      (or restart the bot and let records migrate lazily on read)
 *   3. remove the old `k1:` line once no record references it
 *
 * Running it while the bot is live
 * --------------------------------
 * Do not run this against a running bot unless you restarted the bot first so
 * it has loaded the new key. Each store keeps its whole JSON file in memory and
 * rewrites the whole file atomically, so two processes mutating the same store
 * can clobber each other's changes (last writer wins). Worse, a bot still
 * holding only the old key ring treats records freshly re-sealed with the new
 * key as unreadable: users look logged out, memory notes are skipped, and a
 * due schedule can be disabled. The safe sequence is: stop the bot, run
 * rotate-keys, start the bot. Alternatively restart the bot after appending the
 * key (so it has both keys and migrates lazily), then run rotate-keys only if
 * you accept the concurrent-write window.
 *
 * This script needs the keys file and data/*.json only; it does not touch
 * Slack.
 */

export interface RotateKeysOptions {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
  logError?: (message: string) => void;
}

function formatCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts);
  if (entries.length === 0) return "(no records)";
  return entries.map(([kid, count]) => `${kid}=${count}`).join(", ");
}

function logReport(
  write: (message: string) => void,
  label: string,
  report: RotationReport,
): void {
  write(
    `rotate-keys: ${label} ${report.total} record(s): ${report.reencrypted} re-encrypted, ` +
      `${report.alreadyActive} already on the active key, ${report.failed} unreadable; ` +
      `keys before: ${formatCounts(report.kidsBefore)}; after: ${formatCounts(report.kidsAfter)}`,
  );
}

export async function rotateKeys(options: RotateKeysOptions = {}): Promise<number> {
  const write = options.log ?? log;
  const writeError = options.logError ?? logError;
  const env = options.env ?? process.env;
  const dataDir = path.resolve(
    options.dataDir ?? env.DATA_DIR ?? "data",
  );
  const keys = await loadKeyRing({ env, log: write });
  registerKeyRing(keys);

  const users = new UserStore(path.join(dataDir, "users.json"), keys, { log: write });
  const memory = new MemoryStore(path.join(dataDir, "memory.json"), keys, { log: write });
  const schedules = new ScheduleStore(path.join(dataDir, "schedules.json"), keys, { log: write });
  const channels = new ChannelConfigStore(path.join(dataDir, "channels.json"), keys, {
    log: write,
  });
  const connectors = new ConnectorStore(path.join(dataDir, "connectors.json"), keys, {
    log: write,
  });
  const slackTokens = new SlackUserTokenStore(path.join(dataDir, "slack-tokens.json"), keys, {
    log: write,
  });
  const slackRevocations = new PendingRevocationStore(
    path.join(dataDir, "slack-pending-revocations.json"),
    keys,
    { log: write },
  );
  await Promise.all([
    users.init(),
    memory.init(),
    schedules.init(),
    channels.init(),
    connectors.init(),
    slackTokens.init(),
    slackRevocations.init(),
  ]);

  const reports: Array<{ label: string; report: RotationReport }> = [
    { label: "users:", report: await users.rotateAll() },
    { label: "memory:", report: await memory.rotateAll() },
    { label: "schedules:", report: await schedules.rotateAll() },
    { label: "channels:", report: await channels.rotateAll() },
    { label: "connectors:", report: await connectors.rotateAll() },
    { label: "slack-tokens:", report: await slackTokens.rotateAll() },
    { label: "slack-pending-revocations:", report: await slackRevocations.rotateAll() },
  ];

  for (const entry of reports) {
    logReport(write, entry.label, entry.report);
  }
  write(`rotate-keys: keys file has ${describeKeyRing(keys)}`);

  const activeId = keys.active.id;
  const failed = reports.reduce((sum, entry) => sum + entry.report.failed, 0);
  const oldKeyRecords: Array<{ label: string; kid: string; count: number }> = [];
  for (const entry of reports) {
    for (const [kid, count] of Object.entries(entry.report.kidsAfter)) {
      if (kid !== activeId && count > 0) {
        oldKeyRecords.push({ label: entry.label.replace(/:$/, ""), kid, count });
      }
    }
  }

  if (failed > 0) {
    writeError(
      `rotate-keys: ${failed} record(s) could not be decrypted and were left untouched ` +
        "(no values printed). Restore the missing key line, or remove/recreate the " +
        "affected record (users may need /claude-login again).",
    );
  }
  if (oldKeyRecords.length > 0) {
    writeError(
      `rotate-keys: records still reference an old or unknown key id: ` +
        oldKeyRecords
          .map((entry) => `${entry.label} key=${entry.kid} count=${entry.count}`)
          .join("; "),
    );
  }
  return failed > 0 || oldKeyRecords.length > 0 ? 1 : 0;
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
