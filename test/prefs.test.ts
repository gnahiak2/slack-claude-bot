import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { PrefsStore } from "../src/prefs.ts";
import { CorruptStoreError, writeJsonAtomic } from "../src/store.ts";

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

test("PrefsStore: a corrupt file refuses to start and is left in place", async () => {
  const file = await tempFile();
  await fs.writeFile(file, "{ not json", { mode: 0o600 });

  const store = new PrefsStore(file);
  await assert.rejects(store.init(), CorruptStoreError);
  assert.equal(await fs.readFile(file, "utf8"), "{ not json");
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

test("PrefsStore: effort is saved per user, persisted and independent of model/footer", async () => {
  const file = await tempFile();
  const store = new PrefsStore(file);
  await store.init();
  assert.equal(store.getEffort("U1"), null);
  await store.setEffort("U1", "xhigh");
  await store.setModel("U1", "claude-sonnet-5-5");
  await store.setFooter("U1", "full");
  assert.equal(store.getEffort("U1"), "xhigh");
  assert.equal(store.getModel("U1"), "claude-sonnet-5-5");
  assert.equal(store.getFooter("U1"), "full");

  await store.clearEffort("U1");
  assert.equal(store.getEffort("U1"), null);
  assert.equal(store.getModel("U1"), "claude-sonnet-5-5");
  assert.equal(store.getFooter("U1"), "full");

  await store.setEffort("U1", "max");
  await store.clearModel("U1");
  assert.equal(store.getEffort("U1"), "max");

  const reloaded = new PrefsStore(file);
  await reloaded.init();
  assert.equal(reloaded.getEffort("U1"), "max");
  await assert.rejects(() => store.setEffort("U1", "enormous" as never));
});

test("PrefsStore: an invalid stored effort value is ignored", async () => {
  const file = await tempFile();
  await writeJsonAtomic(file, {
    version: 1,
    users: {
      U1: { effort: "extreme", updatedAt: "2026-12-13T00:00:00.000Z" },
    },
  });
  const store = new PrefsStore(file);
  await store.init();
  assert.equal(store.getEffort("U1"), null);
});

test("effort helpers: levels, parsing and unsupported-model retry detection", async () => {
  const { EFFORT_LEVELS, parseEffort, effortDisplayName, shouldRetryWithoutEffort } =
    await import("../src/effort.ts");
  assert.deepEqual([...EFFORT_LEVELS], ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(parseEffort("xhigh"), "xhigh");
  assert.equal(parseEffort(" DEFAULT "), "default");
  assert.equal(parseEffort("ultra"), null);
  assert.equal(parseEffort(""), null);
  assert.equal(effortDisplayName("xhigh"), "Extra high (xhigh)");
  assert.equal(effortDisplayName(null), "Default");
  assert.equal(shouldRetryWithoutEffort("effort is not supported for this model"), true);
  assert.equal(shouldRetryWithoutEffort("invalid effort level"), true);
  assert.equal(shouldRetryWithoutEffort("rate limit exceeded"), false);
});
