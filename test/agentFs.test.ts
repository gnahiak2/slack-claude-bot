import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { ensureOwnDir, putUpload } from "../src/agentFsOps.ts";
import { agentSetprivArgs } from "../src/privileges.ts";
import { collectUploads } from "../src/uploads.ts";

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(tmpdir(), "scb-agentfs-"));
}

const TS = "1700000000.000100";

test("putUpload: creates user-owned 0700 dirs and a 0600 file", async () => {
  const ws = await tempDir();
  const target = await putUpload({
    workspaceDir: ws,
    ts: TS,
    name: "a.png",
    data: Buffer.from("hello"),
  });

  assert.equal(target, path.join(ws, "uploads", TS, "a.png"));
  assert.equal(await fs.readFile(target, "utf8"), "hello");
  assert.equal((await fs.stat(target)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.join(ws, "uploads"))).mode & 0o777, 0o700);
  assert.equal((await fs.stat(path.join(ws, "uploads", TS))).mode & 0o777, 0o700);
});

test("putUpload: a symlink planted at the destination is never followed", async () => {
  const ws = await tempDir();
  const canary = await tempDir();
  await fs.writeFile(path.join(canary, "secret"), "keep");
  await fs.mkdir(path.join(ws, "uploads", TS), { recursive: true });
  await fs.symlink(path.join(canary, "secret"), path.join(ws, "uploads", TS, "a.png"));

  await assert.rejects(
    putUpload({ workspaceDir: ws, ts: TS, name: "a.png", data: Buffer.from("evil") }),
  );
  assert.equal(await fs.readFile(path.join(canary, "secret"), "utf8"), "keep");
});

test("putUpload: an existing file is not overwritten", async () => {
  const ws = await tempDir();
  await putUpload({ workspaceDir: ws, ts: TS, name: "a.txt", data: Buffer.from("one") });
  await assert.rejects(
    putUpload({ workspaceDir: ws, ts: TS, name: "a.txt", data: Buffer.from("two") }),
  );
  assert.equal(await fs.readFile(path.join(ws, "uploads", TS, "a.txt"), "utf8"), "one");
});

test("putUpload: uploads/ replaced by a symlink is moved aside, not followed", async () => {
  const ws = await tempDir();
  const canary = await tempDir();
  await fs.symlink(canary, path.join(ws, "uploads"));

  await putUpload({ workspaceDir: ws, ts: TS, name: "a.txt", data: Buffer.from("x") });

  assert.deepEqual(await fs.readdir(canary), []);
  const info = await fs.lstat(path.join(ws, "uploads"));
  assert.ok(info.isDirectory() && !info.isSymbolicLink());
  const names = await fs.readdir(ws);
  assert.ok(names.some((n) => n.startsWith("uploads.legacy-")), names.join(","));
});

test("putUpload: unsafe names, timestamps and oversize data are rejected", async () => {
  const ws = await tempDir();
  for (const name of ["", "../x", "a/b", "..", ".hidden"]) {
    await assert.rejects(
      putUpload({ workspaceDir: ws, ts: TS, name, data: Buffer.from("x") }),
      undefined,
      name,
    );
  }
  await assert.rejects(
    putUpload({ workspaceDir: ws, ts: "../1.1", name: "a", data: Buffer.from("x") }),
  );
  await assert.rejects(
    putUpload({ workspaceDir: "relative", ts: TS, name: "a", data: Buffer.from("x") }),
  );
  await assert.rejects(
    putUpload({ workspaceDir: ws, ts: TS, name: "a", data: Buffer.alloc(11), maxBytes: 10 }),
  );
  assert.deepEqual(await fs.readdir(ws), []);
});

test("ensureOwnDir: a plain file in the way is renamed aside", async () => {
  const dir = await tempDir();
  const target = path.join(dir, "uploads");
  await fs.writeFile(target, "not a dir");
  const { movedAside } = await ensureOwnDir(target, 0o700);
  assert.ok(movedAside);
  assert.equal(await fs.readFile(movedAside, "utf8"), "not a dir");
  assert.ok((await fs.lstat(target)).isDirectory());
});

test("collectUploads: saves files through the helper, with unique names and notes", async () => {
  const ws = await tempDir();
  const notes: unknown[] = [];
  const result = await collectUploads({
    workspaceDir: ws,
    ts: TS,
    token: "xoxb-fake",
    uid: 20001,
    maxBytes: 100,
    download: async () => Buffer.from("data"),
    onWriteError: (err) => notes.push(err),
    files: [
      { name: "a.txt", url_private: "https://files.slack.com/a", mimetype: "text/plain" },
      { name: "a.txt", url_private: "https://files.slack.com/b" },
      { name: "big.bin", size: 1000, url_private: "https://files.slack.com/c" },
      { name: "nourl.txt" },
    ],
  });

  assert.deepEqual(
    result.saved.map((s) => s.relPath),
    [`uploads/${TS}/a.txt`, `uploads/${TS}/a-2.txt`],
  );
  assert.equal(result.notes.length, 2);
  assert.equal(notes.length, 0);
  assert.equal(await fs.readFile(path.join(ws, result.saved[1]!.relPath), "utf8"), "data");
});

test("collectUploads: a failed write becomes a note and does not abort the rest", async () => {
  const ws = await tempDir();
  await fs.mkdir(path.join(ws, "uploads", TS), { recursive: true });
  await fs.writeFile(path.join(ws, "uploads", TS, "a.txt"), "existing");

  const errors: unknown[] = [];
  const result = await collectUploads({
    workspaceDir: ws,
    ts: TS,
    token: "t",
    uid: 20001,
    download: async () => Buffer.from("new"),
    onWriteError: (e) => errors.push(e),
    files: [
      { name: "a.txt", url_private: "https://files.slack.com/a" },
      { name: "b.txt", url_private: "https://files.slack.com/b" },
    ],
  });
  // a.txt already exists (O_EXCL) -> skipped; b.txt still saved.
  assert.equal(result.saved.length, 1);
  assert.equal(errors.length, 1);
  assert.match(result.notes[0] ?? "", /could not be saved/);
});

test("uploads.ts: root-side code contains no path-based writes, chown or chmod", async () => {
  const source = await fs.readFile(new URL("../src/uploads.ts", import.meta.url), "utf8");
  const code = source
    .split("\n")
    .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
    .join("\n");
  for (const forbidden of [/chown/i, /chmod/, /mkdir/, /writeFile/, /fs\.open/, /O_CREAT/]) {
    assert.doesNotMatch(code, forbidden);
  }
});

test("helper runs with the same privilege drop as docker/claude-as-agent", async () => {
  const wrapper = await fs.readFile(
    new URL("../docker/claude-as-agent", import.meta.url),
    "utf8",
  );
  const flags = agentSetprivArgs(20001).filter((a) => a !== "--");
  assert.deepEqual(flags.slice(0, 2), ["--reuid=20001", "--regid=20001"]);
  for (const flag of flags.slice(2)) {
    assert.ok(wrapper.includes(flag), `wrapper lacks ${flag}`);
  }
  assert.throws(() => agentSetprivArgs(0));
  assert.throws(() => agentSetprivArgs(19999));
});
