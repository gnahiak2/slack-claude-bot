import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { readWorkspaceFile, resolveWorkspacePath } from "../src/fileRead.ts";

async function workspace(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "claude-ws-"));
  return root;
}

test("fileRead: relative paths resolve inside the workspace", () => {
  const resolved = resolveWorkspacePath("/w/U1", "reports/summary.md");
  assert.equal(resolved.ok, true);
  assert.equal(resolved.ok && resolved.path, "/w/U1/reports/summary.md");
  assert.equal(resolved.ok && resolved.name, "summary.md");
});

test("fileRead: traversal and absolute paths outside the workspace are refused", () => {
  for (const raw of [
    "../etc/passwd",
    "../../etc/passwd",
    "/etc/passwd",
    "a/../../b",
    "/w/U2/secret.txt",
    "/w/U1/../U2/secret.txt",
  ]) {
    const resolved = resolveWorkspacePath("/w/U1", raw);
    assert.equal(resolved.ok, false, `expected ${raw} to be refused`);
    assert.match(resolved.ok === false ? resolved.reason : "", /outside your workspace/);
  }
});

test("fileRead: an absolute path inside the workspace is allowed", () => {
  const resolved = resolveWorkspacePath("/w/U1", "/w/U1/a.txt");
  assert.equal(resolved.ok, true);
  assert.equal(resolved.ok && resolved.path, "/w/U1/a.txt");
});

test("fileRead: empty, NUL and the workspace root itself are refused", () => {
  assert.equal(resolveWorkspacePath("/w/U1", "").ok, false);
  assert.equal(resolveWorkspacePath("/w/U1", "a\u0000b").ok, false);
  assert.equal(resolveWorkspacePath("/w/U1", ".").ok, false);
  assert.equal(resolveWorkspacePath("/w/U1", "/w/U1").ok, false);
});

test("fileRead: a normal file is read whole", async () => {
  const root = await workspace();
  try {
    await fs.writeFile(path.join(root, "note.txt"), "hello");
    const result = await readWorkspaceFile({
      workspaceDir: root,
      uid: 20000,
      path: "note.txt",
      sandboxed: false,
    });

    assert.equal(result.ok, true);
    assert.equal(result.ok && result.data.toString("utf8"), "hello");
    assert.equal(result.ok && result.name, "note.txt");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("fileRead: a symlink that leaves the workspace is refused", async () => {
  const root = await workspace();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "claude-outside-"));
  try {
    await fs.writeFile(path.join(outside, "secret.txt"), "secret");
    await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "link.txt"));

    const result = await readWorkspaceFile({
      workspaceDir: root,
      uid: 20000,
      path: "link.txt",
      sandboxed: false,
    });

    assert.equal(result.ok, false);
    assert.match(result.ok === false ? result.reason : "", /outside your workspace/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("fileRead: a symlink that stays inside the workspace is followed", async () => {
  const root = await workspace();
  try {
    await fs.writeFile(path.join(root, "real.txt"), "inside");
    await fs.symlink(path.join(root, "real.txt"), path.join(root, "link.txt"));

    const result = await readWorkspaceFile({
      workspaceDir: root,
      uid: 20000,
      path: "link.txt",
      sandboxed: false,
    });

    assert.equal(result.ok, true);
    assert.equal(result.ok && result.data.toString("utf8"), "inside");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("fileRead: directories and special files are refused", async () => {
  const root = await workspace();
  try {
    await fs.mkdir(path.join(root, "dir"));

    const directory = await readWorkspaceFile({
      workspaceDir: root,
      uid: 20000,
      path: "dir",
      sandboxed: false,
    });
    assert.equal(directory.ok, false);
    assert.match(directory.ok === false ? directory.reason : "", /not a regular file/);

    // A FIFO would block a naive read; the check must happen first.
    const fifo = path.join(root, "pipe");
    try {
      execFileSync("mkfifo", [fifo]);
    } catch {
      return; // mkfifo is not available here; nothing to test.
    }

    const special = await readWorkspaceFile({
      workspaceDir: root,
      uid: 20000,
      path: "pipe",
      sandboxed: false,
    });
    assert.equal(special.ok, false);
    assert.match(special.ok === false ? special.reason : "", /not a regular file/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("fileRead: the size cap is enforced during the read", async () => {
  const root = await workspace();
  try {
    await fs.writeFile(path.join(root, "big.bin"), Buffer.alloc(4096, 1));

    const result = await readWorkspaceFile({
      workspaceDir: root,
      uid: 20000,
      path: "big.bin",
      sandboxed: false,
      maxBytes: 1024,
    });

    assert.equal(result.ok, false);
    assert.match(result.ok === false ? result.reason : "", /larger than/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("fileRead: a missing file and an aborted run are refusals, not crashes", async () => {
  const root = await workspace();
  try {
    const missing = await readWorkspaceFile({
      workspaceDir: root,
      uid: 20000,
      path: "nope.txt",
      sandboxed: false,
    });
    assert.equal(missing.ok, false);

    const controller = new AbortController();
    controller.abort();
    await fs.writeFile(path.join(root, "a.txt"), "x");
    const aborted = await readWorkspaceFile({
      workspaceDir: root,
      uid: 20000,
      path: "a.txt",
      sandboxed: false,
      signal: controller.signal,
    });
    assert.equal(aborted.ok, false);
    assert.match(aborted.ok === false ? aborted.reason : "", /stopped/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
