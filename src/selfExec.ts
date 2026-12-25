/**
 * Starting this program again as a helper.
 *
 * Some work inside a user's directories is done by a short-lived child that runs
 * as that user's uid (through setpriv). The bot ships as one compiled
 * executable, so that child is the bot's own binary with a subcommand:
 * ./main.ts dispatches it before anything that reads a secret is loaded.
 */

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Subcommands the bot starts itself; never part of the command line for people. */
export const HELPERS = {
  agentFs: "__agent-fs",
  readFile: "__read-file",
  listSkills: "__list-skills",
} as const;

export type Helper = (typeof HELPERS)[keyof typeof HELPERS];

/** True in the `bun build --compile` executable, false under `bun src/main.ts`. */
export function isCompiled(moduleUrl: string = import.meta.url): boolean {
  return moduleUrl.includes("/$bunfs/");
}

/** The argv that runs `helper` with the same runtime and code as this process. */
export function helperArgv(helper: Helper, args: readonly string[]): string[] {
  const program = isCompiled()
    ? [process.execPath]
    : [process.execPath, fileURLToPath(new URL("./main.ts", import.meta.url))];
  return [...program, helper, ...args];
}

/** Helpers act with a user's own permissions; as root they would bypass them. */
export function refuseRoot(): void {
  if (process.getuid?.() === 0) throw new Error("refusing to run as root");
}

/**
 * The Claude Code executable for a compiled bot running outside the container.
 *
 * The Agent SDK finds its bundled CLI by resolving a package next to its own
 * module, which does not work from inside an executable. Null leaves the lookup
 * to the SDK (running from source). In the container the bot always passes
 * claude-as-agent instead.
 */
export function localClaudeExecutable(cwd: string = process.cwd()): string | null {
  if (!isCompiled()) return null;
  const scope = path.join(cwd, "node_modules", "@anthropic-ai");
  try {
    for (const name of readdirSync(scope).sort()) {
      const candidate = path.join(scope, name, "claude");
      if (name.startsWith("claude-agent-sdk-") && existsSync(candidate)) return candidate;
    }
  } catch {
    /* not installed here */
  }
  return "claude";
}
