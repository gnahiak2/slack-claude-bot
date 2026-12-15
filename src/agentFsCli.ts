import { MAX_FILE_BYTES } from "./uploads.js";
import { prepareState, prepareWorkspace, putUpload } from "./agentFsOps.js";

/**
 * Entry point of the per-user helper. The bot starts it through setpriv as the
 * Slack user's uid (never as root), with no shell, a minimal environment and
 * everything variable passed in argv or on stdin:
 *
 *   agentFsCli.js put <workspaceDir> <messageTs> <fileName>   (file bytes on stdin)
 *   agentFsCli.js prepare-workspace <workspaceDir>
 *   agentFsCli.js prepare-state <agentStateDir/<uid>>
 */

async function readStdin(limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk as Uint8Array);
    total += buffer.byteLength;
    if (total > limit) throw new Error("file is larger than the limit");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function main(): Promise<void> {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    throw new Error("refusing to run as root");
  }
  process.umask(0o077);

  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === "put" && a && b && c) {
    await putUpload({
      workspaceDir: a,
      ts: b,
      name: c,
      data: await readStdin(MAX_FILE_BYTES),
    });
  } else if (cmd === "prepare-workspace" && a) {
    await prepareWorkspace(a);
  } else if (cmd === "prepare-state" && a) {
    await prepareState(a);
  } else {
    throw new Error("usage: put <workspace> <ts> <name> | prepare-workspace <dir> | prepare-state <dir>");
  }
}

main().catch((err: unknown) => {
  const code = (err as NodeJS.ErrnoException).code;
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`agentFs: ${code ? `${code}: ` : ""}${message}\n`);
  process.exit(1);
});
