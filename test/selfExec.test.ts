import "./keepAlive.js";
/**
 * The program as it is started: its helper subcommands, and what a compiled
 * build must not pick up from its working directory. `bun run test:compiled`
 * runs this file against the binary.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { READER_EXIT } from "../src/readerCli.ts";
import { HELPERS } from "../src/selfExec.ts";
import { BOT_COMMAND, assertReady, startBot } from "./botProcess.ts";

function run(args: string[], input?: Buffer): Promise<{ code: number | null; out: Buffer; err: string }> {
  return new Promise((resolve, reject) => {
    const [command, ...rest] = BOT_COMMAND;
    const child = spawn(command, [...rest, ...args], { cwd: "/", env: { PATH: "/usr/bin:/bin" } });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out: Buffer.concat(out), err }));
    child.stdin.end(input ?? Buffer.alloc(0));
  });
}

async function tempDir(): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "scb-self-")));
}

test("read-file: a large file arrives intact, and every refusal has its exit code", async () => {
  const root = await tempDir();
  try {
    const workspace = path.join(root, "ws");
    await fs.mkdir(workspace);
    const data = Buffer.alloc(20 * 1024 * 1024, "0123456789abcde");
    await fs.writeFile(path.join(workspace, "big.bin"), data);
    await fs.writeFile(path.join(root, "outside.txt"), "secret");
    await fs.symlink(path.join(root, "outside.txt"), path.join(workspace, "link"));
    const read = (name: string, max = data.length) =>
      run([HELPERS.readFile, path.join(workspace, name), workspace, String(max)]);

    const big = await read("big.bin");
    assert.equal(big.code, 0, big.err);
    const sha = (value: Buffer) => createHash("sha256").update(value).digest("hex");
    assert.equal(sha(big.out), sha(data));

    const link = await read("link");
    assert.equal(link.code, READER_EXIT.outside);
    assert.equal(link.out.length, 0);
    assert.equal((await read("big.bin", data.length - 1)).code, READER_EXIT.tooLarge);
    assert.equal((await read("missing")).code, READER_EXIT.unreadable);
    await fs.mkdir(path.join(workspace, "dir"));
    assert.equal((await read("dir")).code, READER_EXIT.notAFile);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("agent-fs: an upload arrives through stdin, and bad usage fails", async () => {
  const root = await tempDir();
  try {
    const prepared = await run([HELPERS.agentFs, "prepare-workspace", root]);
    assert.equal(prepared.code, 0, prepared.err);
    const put = await run(
      [HELPERS.agentFs, "put", root, "1700000000.000100", "note.txt"],
      Buffer.from("hello"),
    );
    assert.equal(put.code, 0, put.err);
    const files = await fs.readdir(root, { recursive: true });
    const saved = files.find((file) => file.endsWith("note.txt"));
    assert.ok(saved, files.join(","));
    assert.equal(await fs.readFile(path.join(root, saved), "utf8"), "hello");
    assert.equal((await run([HELPERS.agentFs, "nope"])).code, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("rotate-keys: runs as a subcommand, and an unknown command is refused", async () => {
  const rotate = await run(["rotate-keys"]);
  assert.equal(rotate.code, 1);
  assert.match(rotate.err + rotate.out.toString("utf8"), /rotate-keys: ENCRYPTION_KEYS/);
  assert.equal((await run(["start"])).code, 2);
});

test(
  "compiled: .env and bunfig.toml in the working directory are ignored",
  { skip: process.env.BOT_EXECUTABLE ? false : "needs BOT_EXECUTABLE" },
  async () => {
    const cwd = await tempDir();
    try {
      // Either one would stop startup if the executable loaded it.
      await fs.writeFile(path.join(cwd, ".env"), "CLAUDE_MODEL=not-an-allowed-model\n");
      await fs.writeFile(path.join(cwd, "bunfig.toml"), 'preload = ["./evil.js"]\n');
      await fs.writeFile(path.join(cwd, "evil.js"), "process.exit(99);\n");
      const bot = await startBot({ cwd });
      try {
        assertReady(bot);
      } finally {
        await bot.stop();
      }
    } finally {
      await fs.rm(cwd, { recursive: true, force: true });
    }
  },
);
