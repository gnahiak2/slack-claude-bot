import { format } from "node:util";

import type { Logger, LogLevel } from "@slack/logger";

import { redact } from "./redact.js";

/**
 * Logging helpers.
 *
 * Every line goes through `redact()`, so a token that reaches a log message
 * (a thrown error, a Slack API error body, a stray console.log) is masked
 * before it is written. Bolt's own logger is wrapped for the same reason.
 */

export const LOG_PREFIX = "[slack-claude-bot]";

function line(message: string, args: unknown[]): string {
  const body = args.length > 0 ? format(message, ...args) : message;
  return `${LOG_PREFIX} ${redact(body)}`;
}

/** stdout line, redacted. */
export function log(message: string, ...args: unknown[]): void {
  console.log(line(message, args));
}

/** stderr line, redacted (for fatal errors and warnings). */
export function logError(message: string, ...args: unknown[]): void {
  console.error(line(message, args));
}

/** Redacted text for an unhandled promise rejection (never an unredacted value). */
export function formatUnhandledRejection(reason: unknown): string {
  return `unhandledRejection: ${redact(reason)}`;
}

/**
 * Install a process-level unhandledRejection handler that logs through
 * redact() instead of letting Node print an unredacted stack/trace and exit.
 */
export function installUnhandledRejectionHandler(
  writeError: (message: string) => void = logError,
): () => void {
  const handler = (reason: unknown): void => {
    writeError(formatUnhandledRejection(reason));
  };
  process.on("unhandledRejection", handler);
  return () => process.off("unhandledRejection", handler);
}

const SEVERITY: Record<string, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

/**
 * Logger passed to Bolt. It receives the raw message and redacts it, and it
 * honours the level the bot configured (`LOG_LEVEL`).
 */
export function makeBoltLogger(level: LogLevel): Logger {
  let current: LogLevel = level;
  let name = "bolt";

  const write = (at: LogLevel, out: (text: string) => void, args: unknown[]): void => {
    if ((SEVERITY[at] ?? 0) > (SEVERITY[current] ?? 2)) return;
    const body = format(...args);
    out(`${LOG_PREFIX} ${redact(`${name} ${at}: ${body}`)}`);
  };

  return {
    debug: (...args: unknown[]) => write("debug" as LogLevel, console.log, args),
    info: (...args: unknown[]) => write("info" as LogLevel, console.log, args),
    warn: (...args: unknown[]) => write("warn" as LogLevel, console.error, args),
    error: (...args: unknown[]) => write("error" as LogLevel, console.error, args),
    setLevel: (next: LogLevel) => {
      current = next;
    },
    getLevel: () => current,
    setName: (next: string) => {
      name = next;
    },
  };
}
