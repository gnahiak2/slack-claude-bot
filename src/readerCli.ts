/**
 * The two read-only helpers. They run as the requester's uid, so the kernel
 * enforces what that user may read, and they answer on stdout.
 */

import fs from "node:fs";
import path from "node:path";

import { refuseRoot } from "./selfExec.js";

/** Write everything to stdout: a pipe may take a large buffer in pieces. */
function writeStdout(data: Uint8Array): void {
  let offset = 0;
  while (offset < data.byteLength) {
    try {
      offset += fs.writeSync(1, data, offset, data.byteLength - offset);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EAGAIN") throw err;
      Bun.sleepSync(1);
    }
  }
}

/** Exit codes of the file reader; ./fileRead.ts turns them into reasons. */
export const READER_EXIT = { unreadable: 3, outside: 4, notAFile: 5, tooLarge: 6 } as const;

class ReaderExit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

/**
 * `<target> <root> <maxBytes>`: write one file to stdout. Containment is checked
 * again on the real path, so a symlink cannot escape; anything that is not a
 * regular file, is over the cap or changes while being read is refused.
 */
export function runFileReader(args: readonly string[]): void {
  try {
    refuseRoot();
    const [target = "", root = "", rawMax = ""] = args;
    const max = Number(rawMax);
    const realRoot = fs.realpathSync(root);
    const real = fs.realpathSync(target);
    const relative = path.relative(realRoot, real);
    if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new ReaderExit(READER_EXIT.outside);
    }
    // Before opening: opening a FIFO would block until a writer appears.
    const info = fs.statSync(real);
    if (!info.isFile()) throw new ReaderExit(READER_EXIT.notAFile);
    if (!(info.size <= max)) throw new ReaderExit(READER_EXIT.tooLarge);

    const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    // One byte more than expected, so a file that grew is noticed.
    const buffer = Buffer.alloc(info.size + 1);
    let total = 0;
    while (total < buffer.length) {
      const count = fs.readSync(fd, buffer, total, buffer.length - total, null);
      if (count <= 0) break;
      total += count;
    }
    fs.closeSync(fd);
    if (total > max) throw new ReaderExit(READER_EXIT.tooLarge);
    if (total !== info.size) throw new ReaderExit(READER_EXIT.unreadable);
    writeStdout(buffer.subarray(0, total));
  } catch (err) {
    process.exit(err instanceof ReaderExit ? err.code : READER_EXIT.unreadable);
  }
}

const MAX_SKILLS = 50;
const MAX_FRONTMATTER_BYTES = 16_384;

function clean(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

/** `<skillsDir>`: print the frontmatter of every `<name>/SKILL.md` as JSON. */
export function runSkillsReader(args: readonly string[]): void {
  refuseRoot();
  const root = args[0] ?? "";
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    process.exit(0);
  }
  const skills: Array<{ name: string; description: string; model: string; source: "user" }> = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || skills.length >= MAX_SKILLS) continue;
    try {
      const markdown = fs
        .readFileSync(path.join(root, entry.name, "SKILL.md"))
        .subarray(0, MAX_FRONTMATTER_BYTES)
        .toString("utf8");
      let name = entry.name;
      let description = "";
      let model = "";
      const frontmatter = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1] ?? "";
      for (const line of frontmatter.split(/\r?\n/)) {
        const field = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)\s*$/.exec(line);
        if (!field) continue;
        const key = field[1]!.toLowerCase();
        let value = field[2]!.trim();
        if (/^(".*"|'.*')$/.test(value)) value = value.slice(1, -1);
        if (value.length === 0) continue;
        if (key === "name") name = value.slice(0, 80);
        if (key === "description") description = value.slice(0, 300);
        if (key === "model") model = value.slice(0, 100);
      }
      skills.push({
        name: clean(name) || entry.name,
        description: clean(description),
        model: clean(model),
        source: "user",
      });
    } catch {
      /* an unreadable skill is skipped */
    }
  }
  writeStdout(Buffer.from(JSON.stringify(skills)));
}
