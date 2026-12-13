import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { PrefsStore } from "../src/prefs.ts";
import { readJsonFile, writeJsonAtomic } from "../src/store.ts";

async function tempFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "scb-prefs-"));
  return path.join(dir, "prefs.json");
}

test("PrefsStore: a missing file means no preference", async () => {
  const store = new PrefsStore(await tempFile());
  await store.init();
  assert.equal(store.getModel("U1"), null);
});

test("PrefsStore: the preference survives a reload and is written 0600", async () => {
  const file = await tempFile();

  const writer = new PrefsStore(file);
  await writer.init();
  await writer.setModel("U1", "claude-sonnet-5-5");
  await writer.setModel("U2", "claude-haiku-5-5");

  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);

  // A new process (new store instance, same data/ directory).
  const reader = new PrefsStore(file);
  await reader.init();
  assert.equal(reader.getModel("U1"), "claude-sonnet-5-5");
  assert.equal(reader.getModel("U2"), "claude-haiku-5-5");
  assert.equal(reader.getModel("U3"), null);

  // Replacing keeps only the newest value for that user.
  await reader.setModel("U1", "claude-fable-5-2");
  const again = new PrefsStore(file);
  await again.init();
  assert.equal(again.getModel("U1"), "claude-fable-5-2");
  assert.equal(again.getModel("U2"), "claude-haiku-5-5");
});

test("PrefsStore: clearModel forgets one user only", async () => {
  const file = await tempFile();
  const store = new PrefsStore(file);
  await store.init();
  await store.setModel("U1", "claude-opus-5-5");
  await store.setModel("U2", "claude-sonnet-5-5");

  assert.equal(await store.clearModel("U1"), true);
  assert.equal(await store.clearModel("U1"), false);
  assert.equal(store.getModel("U1"), null);
  assert.equal(store.getModel("U2"), "claude-sonnet-5-5");

  const reloaded = new PrefsStore(file);
  await reloaded.init();
  assert.equal(reloaded.getModel("U1"), null);
  assert.equal(reloaded.getModel("U2"), "claude-sonnet-5-5");
});

test("PrefsStore: a corrupt file starts empty instead of failing startup", async () => {
  const file = await tempFile();
  await fs.writeFile(file, "{ not json", { mode: 0o600 });

  const store = new PrefsStore(file);
  await store.init();
  assert.equal(store.getModel("U1"), null);

  await store.setModel("U1", "claude-haiku-5-5");
  const parsed = await readJsonFile<{ version: number; users: Record<string, unknown> }>(file);
  assert.equal(parsed?.version, 1);
  assert.deepEqual(Object.keys(parsed?.users ?? {}), ["U1"]);
});

test("PrefsStore: a loosened mode is repaired on read", async () => {
  const file = await tempFile();
  await writeJsonAtomic(file, { version: 1, users: {} });
  await fs.chmod(file, 0o644);

  const store = new PrefsStore(file);
  await store.init();
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test("PrefsStore: unsafe user ids are refused", async () => {
  const store = new PrefsStore(await tempFile());
  await store.init();
  await assert.rejects(() => store.setModel("../../etc", "claude-opus-5-5"), /Invalid Slack user id/);
});

test("PrefsStore: the footer preference is independent of the model", async () => {
  const file = await tempFile();
  const store = new PrefsStore(file);
  await store.init();
  assert.equal(store.getFooter("U1"), null);

  await store.setFooter("U1", "full");
  assert.equal(store.getFooter("U1"), "full");

  // Each setter keeps the other setting.
  await store.setModel("U1", "claude-sonnet-5-5");
  assert.equal(store.getFooter("U1"), "full");
  assert.equal(store.getModel("U1"), "claude-sonnet-5-5");

  await store.setFooter("U1", "off");
  assert.equal(store.getModel("U1"), "claude-sonnet-5-5");
  assert.equal(store.getFooter("U1"), "off");

  // Clearing the model keeps the footer choice.
  assert.equal(await store.clearModel("U1"), true);
  assert.equal(store.getModel("U1"), null);
  assert.equal(store.getFooter("U1"), "off");

  // A footer-only user still has a record, and a second clear finds no model.
  assert.equal(await store.clearModel("U1"), false);
  assert.equal(store.getFooter("U1"), "off");

  const reloaded = new PrefsStore(file);
  await reloaded.init();
  assert.equal(reloaded.getFooter("U1"), "off");
  assert.equal(reloaded.getModel("U1"), null);

  await store.setFooter("U2", "compact");
  const again = new PrefsStore(file);
  await again.init();
  assert.equal(again.getFooter("U2"), "compact");
  assert.equal(again.getModel("U2"), null);
});

test("PrefsStore: an unsafe user id is refused for the footer too", async () => {
  const store = new PrefsStore(await tempFile());
  await store.init();
  await assert.rejects(() => store.setFooter("../etc", "off"), /Invalid Slack user id/);
});

test("PrefsStore: a stored footer value that is not a mode is ignored", async () => {
  const file = await tempFile();
  await writeJsonAtomic(file, {
    version: 1,
    users: { U1: { footer: "loud", updatedAt: "2026-12-13T00:00:00.000Z" } },
  });
  const store = new PrefsStore(file);
  await store.init();
  assert.equal(store.getFooter("U1"), null);
});
