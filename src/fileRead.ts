/**
 * Reading one file out of a user's workspace for `send_file`.
 *
 * The bot is root, the workspace belongs to the user's agent uid, and the path
 * is a tool argument (so the model chose it). Two things follow:
 *
 *  - the bot must never read or chown the file as root: the *kernel* is asked,
 *    by running a tiny reader through `setpriv` as the requester's uid with the
 *    same flags as docker/claude-as-agent (empty groups, no capabilities, no
 *    new privileges, umask 077), no shell, the path as an argv element and an
 *    environment that holds no secrets;
 *  - the path must be inside that user's workspace, both textually and after
 *    resolving symlinks, and it must be a regular file, read whole, capped at
 *    25 MB and killed on abort.
 *
 * Outside the container (local development) there is no uid split, so the bot
 * reads the file itself with the same checks.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants, promises as fs } from "node:fs";
import path from "node:path";

import { setprivCapabilityArgs } from "./agentCaps.js";

/** Slack accepts 25 MB uploads on most plans; the read is capped here too. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
/** Installed by the base image (util-linux), same binary the agent wrapper uses. */
export const SETPRIV_BINARY = "/usr/bin/setpriv";
/** A file read is local I/O; anything this slow is a problem, not a big file. */
export const READ_TIMEOUT_MS = 30_000;

export type FileReadResult =
  | { ok: true; data: Buffer; name: string; size: number }
  | { ok: false; reason: string };

export type PathResolution =
  | { ok: true; path: string; name: string }
  | { ok: false; reason: string };

/**
 * Resolve a tool-supplied path against the workspace and prove containment.
 * Pure: the symlink check happens later, against the resolved real path.
 */
export function resolveWorkspacePath(
  workspaceDir: string,
  raw: string,
): PathResolution {
  const value = (raw ?? "").trim();
  if (value.length === 0) return { ok: false, reason: "No file path was given." };
  if (value.includes("\u0000")) return { ok: false, reason: "That path is not valid." };

  const root = path.resolve(workspaceDir);
  const candidate = path.isAbsolute(value)
    ? path.resolve(value)
    : path.resolve(root, value);

  const relative = path.relative(root, candidate);
  if (relative.length === 0) {
    return { ok: false, reason: "That is your workspace directory, not a file." };
  }
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return { ok: false, reason: "That file is outside your workspace, so I won't read it." };
  }

  return { ok: true, path: candidate, name: path.basename(candidate) };
}

/**
 * The reader that runs as the requester's uid. It re-checks containment on the
 * real path (so a symlink cannot escape), refuses anything that is not a
 * regular file, refuses files over the cap, and writes the bytes to stdout.
 *
 * Exit codes: 3 unreadable/changed, 4 outside the workspace, 5 not a regular
 * file, 6 too large.
 */
const READER_SCRIPT = [
  'const fs=require("node:fs"),path=require("node:path");',
  "const a=process.argv.slice(1),target=a[0],root=a[1],max=Number(a[2]);",
  "const fail=(c)=>{process.exit(c)};",
  "try{",
  "const realRoot=fs.realpathSync(root);",
  "const real=fs.realpathSync(target);",
  "const rel=path.relative(realRoot,real);",
  'if(rel.length===0||rel.startsWith("..")||path.isAbsolute(rel))fail(4);',
  "const st=fs.statSync(real);",
  "if(!st.isFile())fail(5);",
  "if(st.size>max)fail(6);",
  "const fd=fs.openSync(real,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));",
  "const buf=Buffer.alloc(Math.min(max+1,st.size+1));",
  "let total=0;",
  "while(total<buf.length){const n=fs.readSync(fd,buf,total,buf.length-total,null);if(n<=0)break;total+=n;}",
  "fs.closeSync(fd);",
  "if(total>max)fail(6);",
  "if(total!==st.size)fail(3);",
  "fs.writeSync(1,buf.subarray(0,total));",
  "}catch(e){fail(3)}",
].join("");

/** Environment for the reader: no tokens, no HOME, no config dirs. */
const READER_ENV = {
  PATH: "/usr/local/bin:/usr/bin:/bin",
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
};

function reasonForExit(code: number | null, signal: string | null, maxBytes: number): string {
  if (signal !== null) {
    return signal === "SIGKILL" || signal === "SIGTERM"
      ? "Reading that file was stopped."
      : `Reading that file failed (${signal}).`;
  }

  switch (code) {
    case 4:
      return "That file is outside your workspace, so I won't read it.";
    case 5:
      return "That path is not a regular file, so I won't read it.";
    case 6:
      return `That file is larger than ${formatByteLimit(maxBytes)}.`;
    case 0:
      return "That file could not be read.";
    default:
      return "That file could not be read (missing, unreadable, or changed while reading).";
  }
}

/** "25 MB", "512 KB", "10 bytes": a size cap a person can read. */
export function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
  }
  if (bytes >= 1024) return `${Math.floor(bytes / 1024)} KB`;
  return `${bytes} bytes`;
}

export interface ReadWorkspaceFileOptions {
  workspaceDir: string;
  /** The requester's agent uid (20000-59999). */
  uid: number;
  path: string;
  /** True inside the container: read through setpriv as `uid`. */
  sandboxed: boolean;
  signal?: AbortSignal;
  maxBytes?: number;
}

/**
 * Read one file for upload. Never throws: a refusal is a tool error with a
 * reason the model can relay.
 */
export async function readWorkspaceFile(
  options: ReadWorkspaceFileOptions,
): Promise<FileReadResult> {
  const maxBytes = options.maxBytes ?? MAX_UPLOAD_BYTES;
  const resolved = resolveWorkspacePath(options.workspaceDir, options.path);
  if (!resolved.ok) return resolved;

  const root = path.resolve(options.workspaceDir);

  return options.sandboxed
    ? readAsUid({
        target: resolved.path,
        root,
        uid: options.uid,
        maxBytes,
        ...(options.signal ? { signal: options.signal } : {}),
      })
    : readDirect({
        target: resolved.path,
        root,
        maxBytes,
        ...(options.signal ? { signal: options.signal } : {}),
      });
}

interface ReadTarget {
  target: string;
  root: string;
  maxBytes: number;
  signal?: AbortSignal;
}

/** Inside the container: let the kernel enforce the uid's own permissions. */
function readAsUid(input: ReadTarget & { uid: number }): Promise<FileReadResult> {
  return new Promise((resolve) => {
    if (!existsSync(SETPRIV_BINARY)) {
      resolve({ ok: false, reason: "The sandbox file reader is not available." });
      return;
    }
    if (input.signal?.aborted) {
      resolve({ ok: false, reason: "That run was stopped." });
      return;
    }

    const child = spawn(
      SETPRIV_BINARY,
      [
        `--reuid=${input.uid}`,
        `--regid=${input.uid}`,
        "--clear-groups",
        ...setprivCapabilityArgs(),
        "--no-new-privs",
        "--",
        process.execPath,
        "-e",
        READER_SCRIPT,
        input.target,
        input.root,
        String(input.maxBytes),
      ],
      {
        env: READER_ENV,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: READ_TIMEOUT_MS,
        killSignal: "SIGKILL",
        ...(input.signal ? { signal: input.signal } : {}),
      },
    );

    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;

    child.stdout?.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > input.maxBytes) {
        // Cap during the read, not after: a huge file must never be buffered.
        tooLarge = true;
        child.kill("SIGKILL");
        return;
      }
      chunks.push(chunk);
    });

    // Stderr is diagnostic only: it may contain a path, so it is never shown.
    child.stderr?.resume();

    let settled = false;
    const finish = (result: FileReadResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    child.on("error", () => {
      finish({ ok: false, reason: "That file could not be read." });
    });

    child.on("close", (code, signal) => {
      if (tooLarge) {
        finish({
          ok: false,
          reason: `That file is larger than ${formatByteLimit(input.maxBytes)}.`,
        });
        return;
      }
      if (code !== 0 || signal !== null) {
        if (input.signal?.aborted) {
          finish({ ok: false, reason: "That run was stopped." });
          return;
        }
        finish({ ok: false, reason: reasonForExit(code, signal, input.maxBytes) });
        return;
      }
      const data = Buffer.concat(chunks);
      finish({
        ok: true,
        data,
        name: path.basename(input.target),
        size: data.byteLength,
      });
    });
  });
}

/** Local development: no uid split, same checks done directly. */
async function readDirect(input: ReadTarget): Promise<FileReadResult> {
  if (input.signal?.aborted) return { ok: false, reason: "That run was stopped." };

  let realRoot: string;
  let real: string;
  try {
    realRoot = await fs.realpath(input.root);
    real = await fs.realpath(input.target);
  } catch {
    return { ok: false, reason: "That file could not be read." };
  }

  const relative = path.relative(realRoot, real);
  if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) {
    return { ok: false, reason: "That file is outside your workspace, so I won't read it." };
  }

  // Check the type before opening: opening a FIFO read-only blocks until a
  // writer appears, which would hang the tool instead of refusing it.
  try {
    const stat = await fs.stat(real);
    if (!stat.isFile()) {
      return { ok: false, reason: "That path is not a regular file, so I won't read it." };
    }
    if (stat.size > input.maxBytes) {
      return {
        ok: false,
        reason: `That file is larger than ${formatByteLimit(input.maxBytes)}.`,
      };
    }
  } catch {
    return { ok: false, reason: "That file could not be read." };
  }

  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(real, flags);
  } catch {
    return { ok: false, reason: "That file could not be read." };
  }

  try {
    // The type is re-checked on the open handle: the path could have been
    // swapped between the stat above and the open.
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return { ok: false, reason: "That path is not a regular file, so I won't read it." };
    }
    if (stat.size > input.maxBytes) {
      return {
        ok: false,
        reason: `That file is larger than ${formatByteLimit(input.maxBytes)}.`,
      };
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      if (input.signal?.aborted) return { ok: false, reason: "That run was stopped." };
      const buffer = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > input.maxBytes) {
        return {
          ok: false,
          reason: `That file is larger than ${formatByteLimit(input.maxBytes)}.`,
        };
      }
      chunks.push(buffer.subarray(0, bytesRead));
    }

    const data = Buffer.concat(chunks);
    return { ok: true, data, name: path.basename(real), size: data.byteLength };
  } catch {
    return { ok: false, reason: "That file could not be read." };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
