import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  loadKeyRing,
  loadOptionalSecret,
  loadRuntimeSecrets,
  readSecretFile,
  resolveSecretPath,
} from "../src/secrets.ts";
import { FAKE_SIGNING_SECRET, hexKey } from "./helpers.ts";

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(tmpdir(), "scb-secrets-"));
}

async function writeSecret(
  dir: string,
  name: string,
  content: string,
  mode = 0o600,
): Promise<string> {
  const file = path.join(dir, name);
  await fs.writeFile(file, content, { mode });
  await fs.chmod(file, mode);
  return file;
}

function keysFileContent(ids: string[]): string {
  return ids.map((id, index) => `${id}:${hexKey(index + 1)}`).join("\n") + "\n";
}

test("resolveSecretPath: <NAME>_FILE wins, otherwise /run/secrets/<name>", () => {
  assert.equal(
    resolveSecretPath("SLACK_BOT_TOKEN", {}),
    "/run/secrets/slack_bot_token",
  );
  assert.equal(
    resolveSecretPath("ENCRYPTION_KEYS", {}),
    "/run/secrets/encryption_keys",
  );
  assert.equal(
    resolveSecretPath("SLACK_BOT_TOKEN", {
      SLACK_BOT_TOKEN_FILE: "/etc/token",
    }),
    "/etc/token",
  );
});

test("secret file: mode 600 is accepted", async () => {
  const dir = await tempDir();
  const file = await writeSecret(dir, "slack_bot_token", "xoxb-test-token\n", 0o600);

  const buffer = await readSecretFile({ path: file, envKey: "SLACK_BOT_TOKEN" });
  assert.equal(buffer.toString("utf8").trim(), "xoxb-test-token");
});

test("secret file: a 0644 file is rejected", async () => {
  const dir = await tempDir();
  const file = await writeSecret(dir, "slack_bot_token", "xoxb-test-token\n", 0o644);

  await assert.rejects(
    readSecretFile({ path: file, envKey: "SLACK_BOT_TOKEN" }),
    /group\/world accessible \(mode 644\).*chmod 600/,
  );
});

test("secret file: a symlink is rejected", async () => {
  const dir = await tempDir();
  const target = await writeSecret(dir, "real-token", "xoxb-test-token\n", 0o600);
  const link = path.join(dir, "slack_bot_token");
  await fs.symlink(target, link);

  await assert.rejects(
    readSecretFile({ path: link, envKey: "SLACK_BOT_TOKEN" }),
    /is a symlink/,
  );
});

test("secret file: a missing file names the file and the fix", async () => {
  const dir = await tempDir();
  const missing = path.join(dir, "nope");

  await assert.rejects(
    readSecretFile({ path: missing, envKey: "SLACK_BOT_TOKEN" }),
    /SLACK_BOT_TOKEN: secret file .*not found .*init-secrets\.sh.*SLACK_BOT_TOKEN_FILE/s,
  );
});

/** `<NAME>_FILE` settings that point at files which do not exist. */
function absentFiles(dir: string): Record<string, string> {
  return {
    SLACK_BOT_TOKEN_FILE: path.join(dir, "absent-bot"),
    SLACK_SIGNING_SECRET_FILE: path.join(dir, "absent-signing"),
    ENCRYPTION_KEYS_FILE: path.join(dir, "absent-keys"),
    SLACK_CLIENT_SECRET_FILE: path.join(dir, "absent-client"),
  };
}

test("secrets are read from the environment when there are no files", async () => {
  const logs: string[] = [];
  const env = {
    ...absentFiles(await tempDir()),
    SLACK_BOT_TOKEN: " xoxb-env-token-value ",
    SLACK_SIGNING_SECRET: FAKE_SIGNING_SECRET,
    ENCRYPTION_KEYS: `k1:${hexKey(1)},k2:${hexKey(2)}`,
    SLACK_CLIENT_SECRET: "client-secret-value",
  };
  const secrets = await loadRuntimeSecrets({ env, log: (message) => logs.push(message) });

  assert.equal(secrets.slackBotToken, "xoxb-env-token-value");
  assert.equal(secrets.slackSigningSecret, FAKE_SIGNING_SECRET);
  assert.equal(secrets.keys.active.id, "k2");
  assert.equal(secrets.keys.keys.length, 2);
  assert.deepEqual(secrets.fromEnv, [
    "SLACK_BOT_TOKEN",
    "SLACK_SIGNING_SECRET",
    "ENCRYPTION_KEYS",
  ]);
  assert.equal(await loadOptionalSecret("SLACK_CLIENT_SECRET", { env }), "client-secret-value");
  assert.ok(!logs.join("\n").includes(hexKey(1)));
});

test("a single ENCRYPTION_KEY still works as k1", async () => {
  const ring = await loadKeyRing({
    env: { ...absentFiles(await tempDir()), ENCRYPTION_KEY: hexKey(1) },
  });
  assert.equal(ring.active.id, "k1");
  assert.equal(ring.legacy?.length, 32);
});

test("a secret file wins over the environment, and says so without the value", async () => {
  const dir = await tempDir();
  const logs: string[] = [];
  const keys = await writeSecret(dir, "keys", keysFileContent(["k1"]));
  const ring = await loadKeyRing({
    env: { ENCRYPTION_KEYS_FILE: keys, ENCRYPTION_KEYS: `other:${hexKey(5)}` },
    log: (message) => logs.push(message),
  });
  assert.equal(ring.active.id, "k1");
  assert.ok(logs.some((m) => /ENCRYPTION_KEYS in the environment is ignored/.test(m)));
  assert.ok(!logs.join("\n").includes(hexKey(5)));
});

test("a secret in neither place names the variable and the file", async () => {
  const env = { ...absentFiles(await tempDir()), SLACK_BOT_TOKEN: "" };
  await assert.rejects(
    loadRuntimeSecrets({ env }),
    /SLACK_BOT_TOKEN: not set, and secret file .*absent-bot not found .*\.env/,
  );
  assert.equal(await loadOptionalSecret("SLACK_CLIENT_SECRET", { env }), null);
});

test("malformed environment secrets are rejected without echoing them", async () => {
  const files = absentFiles(await tempDir());
  await assert.rejects(
    loadRuntimeSecrets({ env: { ...files, SLACK_BOT_TOKEN: "wrong-value" } }),
    (err: Error) =>
      /does not look like a Slack token/.test(err.message) && !err.message.includes("wrong-value"),
  );
  await assert.rejects(
    loadKeyRing({ env: { ...files, ENCRYPTION_KEYS: hexKey(1) } }),
    (err: Error) =>
      /ENCRYPTION_KEYS: line 1 is not in/.test(err.message) && !err.message.includes(hexKey(1)),
  );
});

test("a token with the wrong prefix is rejected without echoing it", async () => {
  const dir = await tempDir();
  const bad = await writeSecret(dir, "bot", "not-a-slack-token", 0o600);
  const signing = await writeSecret(dir, "signing", FAKE_SIGNING_SECRET, 0o600);
  const keys = await writeSecret(dir, "keys", keysFileContent(["k1"]), 0o600);

  try {
    await loadRuntimeSecrets({
      env: {
        SLACK_BOT_TOKEN_FILE: bad,
        SLACK_SIGNING_SECRET_FILE: signing,
        ENCRYPTION_KEYS_FILE: keys,
      },
      log: () => undefined,
    });
    assert.fail("expected a throw");
  } catch (err) {
    const message = (err as Error).message;
    assert.match(message, /SLACK_BOT_TOKEN/);
    assert.match(message, /does not look like a Slack token/);
    assert.ok(!message.includes("not-a-slack-token"));
  }
});

test("loadKeyRing: reads the keys file (with legacy line)", async () => {
  const dir = await tempDir();
  const keys = await writeSecret(
    dir,
    "encryption_keys",
    `# rotation history\nlegacy:${hexKey(7)}\nk1:${hexKey(1)}\nk2:${hexKey(2)}\n`,
    0o600,
  );

  const ring = await loadKeyRing({
    env: { ENCRYPTION_KEYS_FILE: keys },
    log: () => undefined,
  });

  assert.equal(ring.active.id, "k2");
  assert.equal(ring.keys.length, 2);
  assert.equal(ring.legacy?.length, 32);
});

test("loadKeyRing: a 0644 keys file is rejected", async () => {
  const dir = await tempDir();
  const keys = await writeSecret(dir, "encryption_keys", keysFileContent(["k1"]), 0o644);

  await assert.rejects(
    loadKeyRing({
      env: { ENCRYPTION_KEYS_FILE: keys },
      log: () => undefined,
    }),
    /group\/world accessible/,
  );
});

test("loadKeyRing: an empty keys file is rejected", async () => {
  const dir = await tempDir();
  const keys = await writeSecret(dir, "encryption_keys", "\n\n", 0o600);

  await assert.rejects(
    loadKeyRing({
      env: { ENCRYPTION_KEYS_FILE: keys },
      log: () => undefined,
    }),
    /is empty/,
  );
});

test("loadRuntimeSecrets: full file-based load", async () => {
  const dir = await tempDir();
  const bot = await writeSecret(dir, "bot", "xoxb-test-token\n", 0o600);
  const signing = await writeSecret(dir, "signing", `${FAKE_SIGNING_SECRET}\n`, 0o600);
  const keys = await writeSecret(dir, "keys", keysFileContent(["k1", "k2"]), 0o600);

  const secrets = await loadRuntimeSecrets({
    env: {
      SLACK_BOT_TOKEN_FILE: bot,
      SLACK_SIGNING_SECRET_FILE: signing,
      ENCRYPTION_KEYS_FILE: keys,
    },
    log: () => undefined,
  });

  assert.equal(secrets.slackBotToken, "xoxb-test-token");
  assert.equal(secrets.slackSigningSecret, FAKE_SIGNING_SECRET);
  assert.equal(secrets.keys.active.id, "k2");
  assert.deepEqual(secrets.fromEnv, []);
});

test("a signing secret of the wrong shape is rejected without echoing it", async () => {
  const dir = await tempDir();
  const env = {
    SLACK_BOT_TOKEN_FILE: await writeSecret(dir, "bot", "xoxb-test-token", 0o600),
    // The likely mistake: the old app-level token in the new file.
    SLACK_SIGNING_SECRET_FILE: await writeSecret(dir, "signing", ["xapp", "1", "A1", "2", "abc"].join("-"), 0o600),
    ENCRYPTION_KEYS_FILE: await writeSecret(dir, "keys", keysFileContent(["k1"]), 0o600),
  };
  await assert.rejects(loadRuntimeSecrets({ env, log: () => undefined }), (err: Error) => {
    assert.match(err.message, /does not look like a Slack signing secret.*Basic Information/);
    assert.equal(err.message.includes("xapp-1"), false);
    return true;
  });
});
