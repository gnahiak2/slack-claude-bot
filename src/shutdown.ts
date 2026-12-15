/**
 * Graceful shutdown: deny every pending approval, stop all running work, stop
 * the scheduler, and wait a bounded time for runs to settle before exiting.
 */

import type { ApprovalRegistry } from "./approvals.js";
import type { RunRegistry } from "./live.js";

/**
 * How long shutdown waits for stopped runs to settle. Docker sends SIGKILL once
 * the service's `stop_grace_period` expires (30s in docker-compose.yml), so this
 * plus `app.stop()` must stay comfortably below it: the ceiling here is 20s.
 */
export const DEFAULT_SHUTDOWN_WAIT_MS = 10_000;
export const MAX_SHUTDOWN_WAIT_MS = 20_000;

/** `SHUTDOWN_WAIT_MS` in milliseconds, defaulting and capped as above. */
export function parseShutdownWaitMs(raw: string | undefined): number {
  const value = Number.parseInt((raw ?? "").trim(), 10);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_SHUTDOWN_WAIT_MS;
  return Math.min(value, MAX_SHUTDOWN_WAIT_MS);
}

export interface ShutdownScheduler {
  stop(): Promise<void>;
}

export interface ShutdownRuntimeArgs {
  approvals: ApprovalRegistry;
  runs: RunRegistry;
  scheduler?: ShutdownScheduler | null;
  stopApp?: () => Promise<void>;
  waitMs?: number;
  log: (message: string) => void;
}

export interface ShutdownResult {
  deniedApprovals: number;
  stoppedRuns: number;
  runsSettled: boolean;
}

/** Wait until `isIdle()` or the bounded timeout; returns whether it became idle. */
export async function waitBoundedIdle(
  isIdle: () => boolean,
  timeoutMs: number,
  pollMs = 20,
): Promise<boolean> {
  const deadline = Date.now() + Math.max(1, timeoutMs);
  for (;;) {
    if (isIdle()) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.min(pollMs, remaining));
      timer.unref?.();
    });
  }
}

export async function shutdownRuntime(args: ShutdownRuntimeArgs): Promise<ShutdownResult> {
  const { approvals, runs, scheduler, stopApp, log } = args;
  const waitMs = Math.max(1, args.waitMs ?? DEFAULT_SHUTDOWN_WAIT_MS);

  // Deny pending approvals first so runs blocked on them settle immediately.
  const deniedApprovals = approvals.denyAll();
  const stoppedRuns = runs.stopAll();

  if (scheduler) {
    try {
      await scheduler.stop();
    } catch (err) {
      log(
        `could not stop scheduler cleanly: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const runsSettled = await waitBoundedIdle(() => runs.size === 0, waitMs);
  if (!runsSettled) {
    log(`shutdown: ${runs.size} run(s) still settling after ${waitMs}ms; exiting anyway`);
  }

  if (stopApp) {
    try {
      await stopApp();
    } catch {
      /* ignore */
    }
  }

  return { deniedApprovals, stoppedRuns, runsSettled };
}
