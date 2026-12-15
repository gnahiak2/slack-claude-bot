import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  MAX_KNOWLEDGE_FILE_BYTES,
  KnowledgeError,
  KnowledgeStore,
  clearKnowledgeSnapshot,
  formatChannelKnowledgeForPrompt,
  knowledgeListText,
  materializeKnowledgeSnapshot,
  resetKnowledgeSnapshots,
} from "../src/knowledge.ts";

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-knowledge-"));
  const dataDir = path.join(root, "data");
  await fs.mkdir(dataDir, { recursive: true });
  const store = new KnowledgeStore(
    path.join(dataDir, "knowledge.json"),
    path.join(dataDir, "knowledge"),
  );
  await store.init();
  const workspaceDir = path.join(root, "workspaces", "U1");
  await fs.mkdir(path.join(workspaceDir, "uploads"), { recursive: true });
  const stateDir = path.join(root, "agent-state");
  return {
    root,
    dataDir,
    store,
    workspaceDir,
    stateDir,
    cleanup: async () => fs.rm(root, { recursive: true, force: true }),
  };
}

test("KnowledgeStore: add/list/get/remove with sanitized names, persistence and 0600 files", async () => {
  const h = await setup();
  try {
    assert.deepEqual(await h.store.list("C1"), []);
    const entry = await h.store.add("C1", "U1", "../../Handbook 2026.md", Buffer.from("alpha"));
    assert.ok(entry.name.includes("Handbook 2026.md"));
    assert.ok(!entry.name.includes(".."));
    assert.ok(!entry.name.includes("/"));
    assert.equal(entry.size, 5);
    assert.equal(entry.uploadedBy, "U1");
    assert.equal(entry.id.length > 0, true);

    const second = await h.store.add("C1", "U2", "notes.txt", Buffer.from("beta"));
    assert.equal((await h.store.list("C1")).length, 2);
    assert.equal((await h.store.list("C2")).length, 0);

    const file = await h.store.getFile("C1", entry.id);
    assert.equal(file?.data.toString(), "alpha");
    assert.equal(await h.store.getFile("C2", entry.id), null);

    // Files live under data/ root-only with 0600.
    const fileDir = path.join(h.dataDir, "knowledge", "C1");
    const stored = path.join(fileDir, entry.id);
    const info = await fs.stat(stored);
    assert.equal(info.mode & 0o777, 0o600);
    const meta = await fs.readFile(path.join(h.dataDir, "knowledge.json"), "utf8");
    assert.ok(!meta.includes("alpha"), "metadata never stores file contents");

    // Persist across reload.
    const reloaded = new KnowledgeStore(
      path.join(h.dataDir, "knowledge.json"),
      path.join(h.dataDir, "knowledge"),
    );
    await reloaded.init();
    assert.equal((await reloaded.list("C1")).length, 2);

    assert.equal(await h.store.remove("C1", entry.id), true);
    assert.equal(await h.store.remove("C1", entry.id), false);
    assert.equal((await h.store.list("C1")).length, 1);
    assert.equal((await h.store.list("C1"))[0]!.id, second.id);
  } finally {
    await h.cleanup();
  }
});

test("KnowledgeStore: size, file count and invalid inputs are capped", async () => {
  const h = await setup();
  try {
    await assert.rejects(
      () => h.store.add("C1", "U1", "empty.txt", Buffer.alloc(0)),
      (err: unknown) => err instanceof KnowledgeError && err.code === "invalid-file",
    );
    await assert.rejects(
      () => h.store.add("C1", "U1", "huge.bin", Buffer.alloc(MAX_KNOWLEDGE_FILE_BYTES + 1)),
      (err: unknown) => err instanceof KnowledgeError && err.code === "too-large",
    );
    await assert.rejects(
      () => h.store.add("../C1", "U1", "x.txt", Buffer.from("x")),
      (err: unknown) => err instanceof KnowledgeError && err.code === "invalid-channel",
    );
    await assert.rejects(
      () => h.store.add("C1", "../U1", "x.txt", Buffer.from("x")),
      (err: unknown) => err instanceof KnowledgeError && err.code === "invalid-user",
    );
  } finally {
    await h.cleanup();
  }
});

test("knowledge snapshot: root-controlled per-run tree, read-only and cleaned up", async () => {
  const h = await setup();
  try {
    const entry = await h.store.add("C1", "U1", "guide.md", Buffer.from("# Guide\ncontent"));
    const uid = 20000;
    const runId = "run-one";
    const snapshot = await materializeKnowledgeSnapshot({
      store: h.store,
      channelId: "C1",
      uid,
      runId,
      stateDir: h.stateDir,
    });
    assert.equal(snapshot.files.length, 1);
    const file = snapshot.files[0]!;
    const expectedRoot = path.join(h.stateDir, "knowledge", String(uid), runId, "C1");
    assert.equal(path.dirname(file.path), expectedRoot);
    assert.ok(file.path.startsWith(expectedRoot + path.sep));
    assert.equal(await fs.readFile(file.path, "utf8"), "# Guide\ncontent");
    assert.equal((await fs.stat(file.path)).mode & 0o777, 0o440, "snapshot files are read-only");
    assert.ok(!file.path.startsWith(h.workspaceDir), "never written into an agent-writable workspace");

    const blocked = formatChannelKnowledgeForPrompt(snapshot);
    assert.match(blocked, /untrusted reference data/);
    assert.match(blocked, /root-controlled/);
    assert.ok(blocked.includes(file.path));

    // A second concurrent run gets a separate tree; clearing one leaves the other.
    const second = await materializeKnowledgeSnapshot({
      store: h.store,
      channelId: "C1",
      uid,
      runId: "run-two",
      stateDir: h.stateDir,
    });
    assert.equal(second.files.length, 1);
    assert.notEqual(second.files[0]!.path, file.path);
    await clearKnowledgeSnapshot({ uid, runId, stateDir: h.stateDir });
    await assert.rejects(() => fs.stat(file.path));
    assert.equal(await fs.readFile(second.files[0]!.path, "utf8"), "# Guide\ncontent");
    await clearKnowledgeSnapshot({ uid, runId: "run-two", stateDir: h.stateDir });
    await assert.rejects(() => fs.stat(second.files[0]!.path));

    // A channel with no knowledge leaves no run tree.
    const other = await materializeKnowledgeSnapshot({
      store: h.store,
      channelId: "C2",
      uid,
      runId: "run-empty",
      stateDir: h.stateDir,
    });
    assert.equal(other.files.length, 0);
    await assert.rejects(() =>
      fs.stat(path.join(h.stateDir, "knowledge", String(uid), "run-empty")),
    );

    // Startup cleanup removes stale trees from a crash.
    await materializeKnowledgeSnapshot({
      store: h.store,
      channelId: "C1",
      uid,
      runId: "run-stale",
      stateDir: h.stateDir,
    });
    const removed = await resetKnowledgeSnapshots(h.stateDir);
    assert.ok(removed >= 1);
    await assert.rejects(() =>
      fs.stat(path.join(h.stateDir, "knowledge", String(uid), "run-stale")),
    );

    // Listing text includes ids and removal instructions.
    const text = knowledgeListText(await h.store.list("C1"));
    assert.ok(text.includes(entry.id));
    assert.ok(text.includes("!knowledge remove"));
  } finally {
    await h.cleanup();
  }
});
