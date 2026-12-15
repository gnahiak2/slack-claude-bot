import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ChannelConfigStore } from "../src/channelConfig.ts";
import { ConnectorStore } from "../src/connectors.ts";
import { parseKeysFile } from "../src/keys.ts";
import { MemoryStore, channelScope, personalScope } from "../src/memory.ts";
import { rotateKeys } from "../src/rotateKeys.ts";
import { ScheduleStore } from "../src/schedules.ts";
import { PendingRevocationStore } from "../src/slackRevocations.ts";
import { UserStore } from "../src/store.js";
import { hexKey } from "./helpers.ts";

test("rotate-keys: re-seals users.json, memory.json and schedules.json and prints no values", async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "scb-rotate-"));
  const keysFile = path.join(dir, "encryption_keys");
  await fs.writeFile(keysFile, `k1:${hexKey(1)}\n`, { mode: 0o600 });
  await fs.chmod(keysFile, 0o600);

  const ring1 = parseKeysFile(`k1:${hexKey(1)}\n`);
  const users = new UserStore(path.join(dir, "users.json"), ring1);
  const memory = new MemoryStore(path.join(dir, "memory.json"), ring1);
  const schedules = new ScheduleStore(path.join(dir, "schedules.json"), ring1);
  const channels = new ChannelConfigStore(path.join(dir, "channels.json"), ring1);
  const connectors = new ConnectorStore(path.join(dir, "connectors.json"), ring1, {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  await Promise.all([
    users.init(),
    memory.init(),
    schedules.init(),
    channels.init(),
    connectors.init(),
  ]);

  const token = "sk-ant-oat01-rotatekeyssecret0123456789";
  await users.setToken("U1", token);
  await memory.add(personalScope("U1"), "remember the milk", "U1");
  await memory.add(channelScope("C1"), "channel note text", "U1");
  const schedule = await schedules.create({
    ownerUserId: "U1",
    channel: "C1",
    prompt: "scheduled prompt secret",
    spec: { kind: "daily", time: "09:00" },
    timezone: "UTC",
  });
  await channels.update("C1", { instructions: "channel instruction secret" }, "U1");
  await connectors.add("U1", {
    name: "stub",
    transport: "http",
    url: "https://mcp.example.com/mcp",
    authHeader: { name: "Authorization", value: "Bearer connector-secret" },
  });

  // A grant still waiting to be revoked is rotated too (else it would be lost
  // when the old key is removed).
  const revocations = new PendingRevocationStore(
    path.join(dir, "slack-pending-revocations.json"),
    parseKeysFile(`k1:${hexKey(1)}\n`),
  );
  await revocations.init();
  await revocations.add({
    accessToken: "fake-slack-user-token-rotate",
    refreshToken: null,
    expiresAt: null,
    scopes: ["search:read.public"],
    userId: "U7",
    teamId: "T1",
    enterpriseId: null,
    appId: "A1",
    connectedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  });

  await fs.writeFile(keysFile, `k1:${hexKey(1)}\nk2:${hexKey(2)}\n`, { mode: 0o600 });
  await fs.chmod(keysFile, 0o600);

  const logs: string[] = [];
  const code = await rotateKeys({
    dataDir: dir,
    env: { ENCRYPTION_KEYS_FILE: keysFile },
    log: (line) => logs.push(line),
    logError: (line) => logs.push(line),
  });
  assert.equal(code, 0);

  const joined = logs.join("\n");
  assert.match(joined, /users: 1 record\(s\): 1 re-encrypted/);
  assert.match(joined, /memory: 2 record\(s\): 2 re-encrypted/);
  assert.match(joined, /schedules: 1 record\(s\): 1 re-encrypted/);
  assert.match(joined, /channels: 1 record\(s\): 1 re-encrypted/);
  assert.match(joined, /connectors: 2 record\(s\): 2 re-encrypted/);
  assert.match(joined, /slack-pending-revocations: 1 record\(s\): 1 re-encrypted/);
  assert.ok(!joined.includes("fake-slack-user-token-rotate"), "never logs a pending token");
  assert.ok(!joined.includes(token), "never logs the token");
  assert.ok(!joined.includes("remember the milk"), "never logs note text");
  assert.ok(!joined.includes("scheduled prompt secret"), "never logs prompt text");
  assert.ok(!joined.includes("channel instruction secret"), "never logs channel instructions");
  assert.ok(!joined.includes("connector-secret"), "never logs connector secrets");

  // Every file is now readable with the new key alone.
  const ring2 = parseKeysFile(`k2:${hexKey(2)}\n`);
  const users2 = new UserStore(path.join(dir, "users.json"), ring2);
  const memory2 = new MemoryStore(path.join(dir, "memory.json"), ring2);
  const schedules2 = new ScheduleStore(path.join(dir, "schedules.json"), ring2);
  const channels2 = new ChannelConfigStore(path.join(dir, "channels.json"), ring2);
  const connectors2 = new ConnectorStore(path.join(dir, "connectors.json"), ring2, {
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
  });
  await Promise.all([
    users2.init(),
    memory2.init(),
    schedules2.init(),
    channels2.init(),
    connectors2.init(),
  ]);
  assert.equal(await users2.getToken("U1"), token);
  assert.equal((await channels2.get("C1")).instructions, "channel instruction secret");
  const servers = await connectors2.toMcpServers("U1");
  assert.equal(servers.stub?.url, "https://mcp.example.com/mcp");
  assert.deepEqual(
    (await memory2.list(personalScope("U1"))).entries.map((entry) => entry.text),
    ["remember the milk"],
  );
  assert.deepEqual(
    (await memory2.list(channelScope("C1"))).entries.map((entry) => entry.text),
    ["channel note text"],
  );
  assert.equal((await schedules2.get(schedule.id))?.prompt, "scheduled prompt secret");
  const revocations2 = new PendingRevocationStore(
    path.join(dir, "slack-pending-revocations.json"),
    ring2,
  );
  await revocations2.init();
  assert.equal((await revocations2.list())[0]?.accessToken, "fake-slack-user-token-rotate");
});

test("rotate-keys: an unreadable record is left alone and makes it exit non-zero", async () => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "scb-rotate-bad-"));
  const keysFile = path.join(dir, "encryption_keys");
  await fs.writeFile(keysFile, `k1:${hexKey(1)}\nk2:${hexKey(2)}\n`, { mode: 0o600 });
  await fs.chmod(keysFile, 0o600);
  // Sealed under an unknown key id (as if a key line were missing).
  await fs.writeFile(
    path.join(dir, "users.json"),
    JSON.stringify({
      version: 1,
      users: {
        U1: {
          sealed: JSON.stringify({ v: 2, kid: "k9" }),
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
    }),
    { mode: 0o600 },
  );
  await fs.chmod(path.join(dir, "users.json"), 0o600);

  const logs: string[] = [];
  const code = await rotateKeys({
    dataDir: dir,
    env: { ENCRYPTION_KEYS_FILE: keysFile },
    log: (line) => logs.push(line),
    logError: (line) => logs.push(line),
  });
  assert.equal(code, 1);
  assert.ok(logs.some((line) => line.includes("could not be decrypted")));
});
