import { MAX_FILE_BYTES } from "./uploads.js";
import { refuseRoot } from "./selfExec.js";
import { prepareState, prepareWorkspace, putUpload } from "./agentFsOps.js";

/**
 * The per-user file helper (`__agent-fs`). The bot starts it through setpriv as the
 * Slack user's uid (never as root), with no shell, a minimal environment and
 * everything variable passed in argv or on stdin:
 *
 *   put <workspaceDir> <messageTs> <fileName>   (file bytes on stdin)
 *   prepare-workspace <workspaceDir>
 *   prepare-state <agentStateDir/<uid>>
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

async function run(args: readonly string[]): Promise<void> {
  refuseRoot();
  process.umask(0o077);

  const [cmd, a, b, c] = args;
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

export async function runAgentFs(args: readonly string[]): Promise<void> {
  try {
    await run(args);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`agentFs: ${code ? `${code}: ` : ""}${message}\n`);
    process.exit(1);
  }
}
