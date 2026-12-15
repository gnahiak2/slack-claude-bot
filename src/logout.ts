/**
 * Shared account-logout cleanup for `/claude-logout` and the App Home
 * Disconnect button: delete the credential, pause schedules, deny every pending
 * approval/clarification owned by the user, and stop their running work.
 */

import type { ApprovalRegistry } from "./approvals.js";
import type { RunRegistry } from "./live.js";
import type { ScheduleStore } from "./schedules.js";
import type { UserStore } from "./store.js";

export interface LogoutResult {
  removedCredential: boolean;
  pausedSchedules: number;
  deniedApprovals: number;
  stoppedRuns: number;
  cancelledQueued: number;
}

export async function logoutUser(args: {
  userId: string;
  users: UserStore;
  schedules: ScheduleStore;
  approvals: ApprovalRegistry;
  runs: RunRegistry;
  /** Queue of runs waiting for a slot (their entries are dropped too). */
  queue?: { cancelUser(userId: string): number } | undefined;
}): Promise<LogoutResult> {
  const removedCredential = await args.users.deleteToken(args.userId).catch(() => false);
  const pausedSchedules = await args.schedules
    .pauseAllForUser(args.userId)
    .catch(() => 0);
  const deniedApprovals = args.approvals.denyAllFor(args.userId);
  // Queued runs first: a run that has not started must never begin after the
  // credential is gone. Active runs are aborted by the registry.
  const cancelledQueued = args.queue?.cancelUser(args.userId) ?? 0;
  const stoppedRuns = args.runs.stopAllForUser(args.userId);
  return {
    removedCredential,
    pausedSchedules,
    deniedApprovals,
    stoppedRuns,
    cancelledQueued,
  };
}
