import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { sealV1 } from "../src/crypto.ts";
import { parseKeysFile } from "../src/keys.ts";
import {
  CorruptStoreError,
  SessionStore,
  UserStore,
  readJsonFile,
  writeJsonAtomic,
} from "../src/store.ts";
import { hexKey } from "./helpers.ts";

const TOKEN = "sk-ant-oat01-storedtokenvalue0123456789";

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(tmpdir(), "scb-store-"));
}

function ringOf(...ids: string[]): ReturnType<typeof parseKeysFile> {
  // Key material is derived from the id ("k2" -> seed 2) so separate rings
  // that share an id share its key, exactly like a real rotated keys file.
  return parseKeysFile(
    ids.map((id) => `${id}:${hexKey(Number(id.replace(/\D/g, "")))}`).join("\n"),
  );
}

async function readUsers(file: string): Promise<Record<string, { sealed: string }>> {
  const parsed = JSON.parse(await fs.readFile(file, "utf8")) as {
    users: Record<string, { sealed: string }>;
  };
  return parsed.users;
}

test("UserStore: set/get round trip writes a 0600 v2 record", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "users.json");
  const store = new UserStore(file, ringOf("k1"));

  await store.init();
  assert.equal(await store.getToken("U1"), null);

  await store.setToken("U1", TOKEN);
  assert.equal(await store.getToken("U1"), TOKEN);
  assert.equal(store.has("U1"), true);

  const info = await fs.stat(file);
  assert.equal(info.mode & 0o777, 0o600);

  const users = await readUsers(file);
  const sealed = JSON.parse(users.U1?.sealed ?? "{}") as { v?: number; kid?: string };
  assert.equal(sealed.v, 2);
  assert.equal(sealed.kid, "k1");

  // The plaintext token is nowhere in the file.
  assert.ok(!(await fs.readFile(file, "utf8")).includes(TOKEN));
});

test("UserStore: v1 records migrate to v2 on read", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "users.json");
  const legacyKey = Buffer.from(hexKey(9), "hex");

  await writeJsonAtomic(file, {
    version: 1,
    users: {
      U1: { sealed: sealV1(legacyKey, TOKEN), updatedAt: new Date(0).toISOString() },
    },
  });

  const store = new UserStore(
    file,
    parseKeysFile([`legacy:${hexKey(9)}`, `k1:${hexKey(1)}`].join("\n")),
  );
  await store.init();

  assert.equal(await store.getToken("U1"), TOKEN);
  const users = await readUsers(file);
  const sealed = JSON.parse(users.U1?.sealed ?? "{}") as { v?: number; kid?: string };
  assert.equal(sealed.v, 2);
  assert.equal(sealed.kid, "k1");
});

test("UserStore: a v2 record under an old key id migrates lazily", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "users.json");

  // Write with k1 active.
  const oldStore = new UserStore(file, ringOf("k1"));
  await oldStore.init();
  await oldStore.setToken("U1", TOKEN);
  assert.equal(keyIdOf((await readUsers(file)).U1), "k1");

  // Read with k1 retained and k2 active.
  const newStore = new UserStore(file, ringOf("k1", "k2"));
  await newStore.init();
  assert.equal(await newStore.getToken("U1"), TOKEN);
  assert.equal(keyIdOf((await readUsers(file)).U1), "k2");
});

test("UserStore: an undecryptable record does not throw, it logs and asks for login", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "users.json");

  // Record sealed under k9, but the store only has k1.
  const writer = new UserStore(file, ringOf("k9"));
  await writer.init();
  await writer.setToken("U1", TOKEN);

  const messages: string[] = [];
  const reader = new UserStore(file, ringOf("k1"), {
    log: (message) => messages.push(message),
  });
  await reader.init();

  assert.equal(await reader.getToken("U1"), null);
  assert.ok(messages.some((m) => /could not decrypt credential for user=U1/.test(m)));
  assert.ok(messages.every((m) => !m.includes(TOKEN)));
});

test("UserStore.rotateAll: re-encrypts under the active key; old records still decrypt first", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "users.json");

  const ring1 = ringOf("k1");
  const writer = new UserStore(file, ring1);
  await writer.init();
  await writer.setToken("U1", TOKEN);
  await writer.setToken("U2", TOKEN);

  const ring2 = ringOf("k1", "k2");
  const before = new UserStore(file, ring2);
  await before.init();

  // Before rotation the old records still decrypt (k1 is retained).
  assert.equal(await before.getToken("U1"), TOKEN);
  // getToken above migrated U1 lazily; U2 is still on k1.
  const preRotation = await readUsers(file);
  assert.equal(keyIdOf(preRotation.U1), "k2");
  assert.equal(keyIdOf(preRotation.U2), "k1");

  const store = new UserStore(file, ring2);
  await store.init();
  const report = await store.rotateAll();

  assert.equal(report.total, 2);
  assert.equal(report.failed, 0);
  assert.equal(report.reencrypted, 1);
  assert.equal(report.alreadyActive, 1);
  assert.deepEqual(report.kidsAfter, { k2: 2 });

  const after = await readUsers(file);
  assert.equal(keyIdOf(after.U1), "k2");
  assert.equal(keyIdOf(after.U2), "k2");

  // With only k2 present, both records still decrypt.
  const ring3 = new UserStore(file, ringOf("k2"));
  await ring3.init();
  assert.equal(await ring3.getToken("U1"), TOKEN);
  assert.equal(await ring3.getToken("U2"), TOKEN);
});

test("UserStore.rotateAll: counts failures instead of aborting", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "users.json");

  await writeJsonAtomic(file, {
    version: 1,
    users: {
      U1: { sealed: sealV1(Buffer.from(hexKey(9), "hex"), TOKEN), updatedAt: "" },
      U2: { sealed: "not-json", updatedAt: "" },
    },
  });

  const store = new UserStore(file, ringOf("k1"), { log: () => undefined });
  await store.init();
  const report = await store.rotateAll();

  assert.equal(report.total, 2);
  assert.equal(report.failed, 2);
  assert.equal(report.reencrypted, 0);
});

test("store files: writes are 0600 and reads repair a loosened mode", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "sessions.json");

  await writeJsonAtomic(file, { version: 1, sessions: {} });
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);

  await fs.chmod(file, 0o644);
  assert.deepEqual(await readJsonFile(file), { version: 1, sessions: {} });
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

function keyIdOf(record: { sealed: string } | undefined): string {
  assert.ok(record, "missing record");
  const parsed = JSON.parse(record.sealed) as { v?: number; kid?: string };
  return parsed.v === 1 ? "legacy" : (parsed.kid ?? "unknown");
}

test("UserStore: a saved credential records savedAt, and rotation keeps it", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "users.json");

  const store = new UserStore(file, ringOf("k1", "k2"));
  await store.init();
  await store.setToken("U1", TOKEN);

  const written = JSON.parse(await fs.readFile(file, "utf8")) as {
    users: Record<string, { savedAt?: string; updatedAt?: string }>;
  };
  const savedAt = written.users.U1?.savedAt;
  assert.ok(typeof savedAt === "string" && !Number.isNaN(new Date(savedAt).getTime()));

  const read = await store.readCredential("U1");
  assert.equal(read.state, "ok");
  assert.equal(read.state === "ok" ? read.token : null, TOKEN);
  assert.equal(read.state === "ok" ? read.savedAt : null, savedAt);

  // A rotation re-seals the record but the credential was not saved again.
  await store.rotateAll();
  const after = await store.readCredential("U1");
  assert.equal(after.state === "ok" ? after.savedAt : null, savedAt);

  assert.deepEqual(await store.readCredential("U2"), { state: "missing" });
});

test("UserStore: records from before savedAt existed still read, with no date", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "users.json");
  const legacyKey = Buffer.from(hexKey(7), "hex");

  // A v1 record, and a v2 record copied from an older release: neither has a
  // savedAt field, which must not break the App Home.
  await writeJsonAtomic(file, {
    version: 1,
    users: {
      U1: { sealed: sealV1(legacyKey, TOKEN), updatedAt: new Date(0).toISOString() },
    },
  });

  const store = new UserStore(
    file,
    parseKeysFile([`legacy:${hexKey(7)}`, `k1:${hexKey(1)}`].join("\n")),
  );
  await store.init();

  const read = await store.readCredential("U1");
  assert.equal(read.state, "ok");
  assert.equal(read.state === "ok" ? read.savedAt : "x", null);

  // The lazy v2 rewrite must not invent a date either.
  const written = JSON.parse(await fs.readFile(file, "utf8")) as {
    users: Record<string, { savedAt?: string }>;
  };
  assert.equal(written.users.U1?.savedAt, undefined);
});

test("UserStore: an unreadable record reports unreadable, not missing", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "users.json");

  const writer = new UserStore(file, ringOf("k9"));
  await writer.init();
  await writer.setToken("U1", TOKEN);

  const reader = new UserStore(file, ringOf("k1"), { log: () => undefined });
  await reader.init();

  assert.deepEqual(await reader.readCredential("U1"), { state: "unreadable" });
  assert.equal(await reader.getToken("U1"), null);
});

test("SessionStore: counts only the sessions a user owns", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "sessions.json");
  const store = new SessionStore(file);
  await store.init();

  await store.set("C1:1.1:U1", "s1", "U1");
  await store.set("C1:1.2:U1", "s2", "U1");
  await store.set("C1:1.1:U2", "s3", "U2");

  assert.equal(store.countForUser("U1"), 2);
  assert.equal(store.countForUser("U2"), 1);
  assert.equal(store.countForUser("U3"), 0);

  assert.equal(await store.deleteAllForUser("U1"), 2);
  assert.equal(store.countForUser("U1"), 0);
  assert.equal(store.countForUser("U2"), 1);
});


test("readJsonFile: a missing file is empty (ENOENT)", async () => {
  const dir = await tempDir();
  assert.equal(await readJsonFile(path.join(dir, "nope.json")), null);
});

test("readJsonFile: a corrupt file is kept as .corrupt-<ts> (0600) and the read refuses", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "users.json");
  const bad = '{"version":1,"users":{"U1":';
  await fs.writeFile(file, bad, { mode: 0o600 });

  await assert.rejects(
    readJsonFile(file),
    (err: unknown) =>
      err instanceof CorruptStoreError &&
      err.backupPath !== null &&
      /not valid JSON/.test(err.message),
  );

  // The original stays in place, so a restart cannot silently start empty.
  assert.equal(await fs.readFile(file, "utf8"), bad);
  const copies = (await fs.readdir(dir)).filter((n) => n.startsWith("users.json.corrupt-"));
  assert.equal(copies.length, 1);
  const copy = path.join(dir, copies[0]!);
  assert.equal(await fs.readFile(copy, "utf8"), bad);
  assert.equal((await fs.stat(copy)).mode & 0o777, 0o600);

  // And it keeps refusing on every start, without piling up identical copies.
  await assert.rejects(readJsonFile(file), CorruptStoreError);
  await assert.rejects(readJsonFile(file), CorruptStoreError);
  assert.equal(
    (await fs.readdir(dir)).filter((n) => n.startsWith("users.json.corrupt-")).length,
    1,
  );
});

test("UserStore.init: corrupt users.json is not treated as empty and is never overwritten", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "users.json");
  await fs.writeFile(file, "{truncated", { mode: 0o600 });

  const store = new UserStore(file, ringOf("k1"));
  await assert.rejects(store.init(), CorruptStoreError);
  assert.equal(await fs.readFile(file, "utf8"), "{truncated");
});

test("SessionStore.init: corrupt sessions.json refuses to start", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "sessions.json");
  await fs.writeFile(file, "", { mode: 0o600 });
  const store = new SessionStore(file);
  await assert.rejects(store.init(), CorruptStoreError);
});
