/**
 * Executes one claimed scheduled job through the bot's normal run path.
 *
 * Before every run it verifies the owner still has a usable Claude credential
 * and is still in the destination conversation; if not, the owner gets a clear
 * DM and the job fails (which the scheduler counts toward disabling after
 * repeated failures). Each run posts a new top-level message naming the owner
 * and task, then lets RunService answer in that message's thread.
 */

import type { WebClient } from "@slack/web-api";

import {
  type CredentialType,
  classifyToken,
  disallowedCredentialMessage,
  isCredentialTypeAllowed,
} from "./credentials.js";
import type { ModelPolicy } from "./models.js";
import { resolveModel } from "./models.js";
import type { PrefsStore } from "./prefs.js";
import type { RunPromptResult, RunService } from "./runService.js";
import type { ClaimedJob, ScheduleStore, SchedulerNotice } from "./schedules.js";
import { describe } from "./schedules.js";
import { RunQueueCancelledError, type RunQueue } from "./runQueue.js";
import type { SerialQueue } from "./serialQueue.js";
import { SlackAccessLookup } from "./slackApi.js";
import { directMessage } from "./slackNotify.js";
import { neutraliseMentions, truncateText } from "./slackText.js";
import type { UserStore } from "./store.js";

export interface ScheduledRunnerDeps {
  client: WebClient;
  users: UserStore;
  prefs: PrefsStore;
  runService: RunService;
  queue: SerialQueue;
  /** Shared capacity queue for every run the bot starts. */
  runQueue?: RunQueue;
  allowedCredentialTypes: Set<CredentialType>;
  modelPolicy: ModelPolicy;
  log: (message: string) => void;
  botIdentity: () => { userId: string; teamId: string; enterpriseId: string };
}

/** Human label for a scheduled job's task: one neutralised line of its prompt. */
export function scheduledTaskPreview(prompt: string): string {
  const clean = truncateText(
    neutraliseMentions(prompt).text.replace(/\s+/g, " ").trim(),
    140,
  );
  return clean;
}

export function scheduledTaskLabel(job: ClaimedJob): string {
  return scheduledTaskPreview(job.prompt);
}

/** The new top-level message posted before each scheduled run. */
export function scheduledHeaderText(job: ClaimedJob): string {
  const task = scheduledTaskLabel(job);
  const schedule = describe({
    spec: job.spec,
    timezone: job.timezone,
  });
  return `:alarm_clock: Scheduled task for <@${job.ownerUserId}>: ${task}\n_${schedule.replace(/_/g, "")}_`;
}

function channelLabel(channel: string): string {
  return channel.startsWith("D") ? "our DM" : `<#${channel}>`;
}

/**
 * DM the owner when a schedule is disabled after repeated failures. One-off
 * completions ("completed") are not failures and produce no DM.
 */
export async function notifyScheduleDisabled(args: {
  client: WebClient;
  schedules: ScheduleStore;
  notice: SchedulerNotice;
  log: (message: string) => void;
}): Promise<void> {
  const { notice } = args;
  if (notice.reason !== "failures") return;

  let preview = "your task";
  try {
    const schedule = await args.schedules.get(notice.id);
    if (schedule) preview = scheduledTaskPreview(schedule.prompt);
  } catch {
    /* the DM still makes sense without the preview */
  }
  const where = channelLabel(notice.channel);
  try {
    await directMessage(
      args.client,
      notice.ownerUserId,
      `:warning: Your scheduled task "${preview}" in ${where} was paused after ${notice.failures} failed runs. Fix the problem, then resume it with \`!tasks resume ${notice.id}\`.`,
    );
  } catch (err) {
    args.log(
      `could not DM owner=${notice.ownerUserId} about disabled schedule ${notice.id}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Tell the owner when a scheduled run that had already started was interrupted
 * (crash recovery, shutdown, or the wall-clock limit). It is never repeated.
 */
export async function notifyScheduleInterrupted(args: {
  client: WebClient;
  job: ClaimedJob;
  reason: "restart" | "shutdown" | "timeout";
  log: (message: string) => void;
}): Promise<void> {
  const preview = scheduledTaskLabel(args.job) || "your task";
  const where = channelLabel(args.job.channel);
  const what =
    args.reason === "restart"
      ? "was interrupted by a restart and will not run again for that slot"
      : args.reason === "shutdown"
        ? "was stopped during shutdown and will not run again for that slot"
        : "hit its wall-clock time limit and was stopped";
  try {
    await directMessage(
      args.client,
      args.job.ownerUserId,
      `:warning: Your scheduled task "${preview}" in ${where} ${what}.`,
    );
  } catch (err) {
    args.log(
      `could not DM owner=${args.job.ownerUserId} about interrupted schedule ${args.job.id}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/** Errors that mean "try again later", never "this schedule is broken". */
export function isTransientSlackError(error: unknown): boolean {
  const text =
    error instanceof Error
      ? `${error.name} ${error.message}`
      : typeof error === "string"
        ? error
        : JSON.stringify(error ?? "");
  return /ratelimit|rate_limit|rate limited|429|timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|service_unavailable|internal_error|temporarily unavailable|try again/i.test(
    text,
  );
}

export function createScheduledRunner(
  deps: ScheduledRunnerDeps,
): (job: ClaimedJob, signal?: AbortSignal) => Promise<void> {
  const { client, users, prefs, runService, queue, log } = deps;

  const notifyOwner = async (job: ClaimedJob, message: string): Promise<void> => {
    try {
      await directMessage(client, job.ownerUserId, message);
    } catch (err) {
      log(
        `scheduled task ${job.id.slice(0, 8)}: could not DM owner=${job.ownerUserId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };

  return async (job: ClaimedJob, signal?: AbortSignal): Promise<void> => {
    const task = scheduledTaskLabel(job);
    const where = channelLabel(job.channel);
    if (signal?.aborted) throw new Error("scheduled task aborted before starting");

    // 1. The owner must still have a usable credential.
    const read = await users.readCredential(job.ownerUserId);
    if (read.state === "missing") {
      await notifyOwner(
        job,
        `:warning: Your scheduled task "${task}" in ${where} didn't run because you're not connected to Claude any more. Run \`/claude-login\` and resume the task with \`!tasks resume <id>\`.`,
      );
      throw new Error("scheduled task owner has no credential");
    }
    if (read.state === "unreadable") {
      await notifyOwner(
        job,
        `:warning: Your scheduled task "${task}" in ${where} didn't run because your stored Claude credential couldn't be read. Connect again with \`/claude-login\`.`,
      );
      throw new Error("scheduled task owner credential is unreadable");
    }
    const kind = classifyToken(read.token);
    if (!kind) {
      await notifyOwner(
        job,
        `:warning: Your scheduled task "${task}" in ${where} didn't run because your stored Claude credential isn't in a recognised format. Run \`/claude-login\` again.`,
      );
      throw new Error("scheduled task owner credential is malformed");
    }
    if (!isCredentialTypeAllowed(kind, deps.allowedCredentialTypes)) {
      await notifyOwner(
        job,
        `:warning: Your scheduled task "${task}" in ${where} didn't run: ${disallowedCredentialMessage(kind, deps.allowedCredentialTypes)}`,
      );
      throw new Error("scheduled task owner credential is disallowed");
    }

    // 2. The owner must still be in the destination conversation, and the bot
    // must still be there to post. Unknown membership fails closed.
    const identity = deps.botIdentity();
    const direct = job.channel.startsWith("D");
    let channelType = "im";
    if (!direct) {
      const access = new SlackAccessLookup(client, {
        teamId: identity.teamId,
        enterpriseId: identity.enterpriseId,
      });
      // Membership checks can fail transiently (Slack 429s, DNS blips). Retry a
      // couple of times; a temporary failure skips this slot quietly instead of
      // counting toward the "pause after repeated failures" counter.
      let facts: Awaited<ReturnType<SlackAccessLookup["facts"]>> | null = null;
      let lastError: unknown = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          facts = await access.facts(job.channel);
          break;
        } catch (err) {
          lastError = err;
          if (attempt === 3 || !isTransientSlackError(err)) break;
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 250 * attempt).unref?.();
          });
        }
      }
      if (facts === null) {
        if (isTransientSlackError(lastError)) {
          log(
            `scheduled task ${job.id.slice(0, 8)}: skipping this slot, Slack could not be checked (${lastError instanceof Error ? lastError.message : String(lastError)})`,
          );
          return;
        }
        await notifyOwner(
          job,
          `:warning: Your scheduled task "${task}" didn't run because I couldn't check ${where}.`,
        );
        throw new Error("scheduled task channel could not be checked");
      }
      if (!facts.botIsMember) {
        await notifyOwner(
          job,
          `:warning: Your scheduled task "${task}" didn't run because I'm no longer in ${where}.`,
        );
        throw new Error("bot is no longer in scheduled task channel");
      }
      // A null answer means "could not tell" (an error or a bounded listing),
      // which is retried; a definitive `false` means the owner really left.
      let member: boolean | null = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          member = await access.isMember(job.channel, job.ownerUserId);
        } catch {
          member = null;
        }
        if (member !== null) break;
        if (attempt < 3) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 250 * attempt).unref?.();
          });
        }
      }
      if (member === null) {
        log(
          `scheduled task ${job.id.slice(0, 8)}: skipping this slot, membership could not be checked`,
        );
        return;
      }
      if (member === false) {
        await notifyOwner(
          job,
          `:warning: Your scheduled task "${task}" in ${where} didn't run because you're no longer a member of that conversation.`,
        );
        throw new Error("scheduled task owner is no longer in channel");
      }
      channelType =
        facts.kind === "public"
          ? "channel"
          : facts.kind === "private"
            ? "group"
            : facts.kind;
    }

    // 3. Validate the owner's saved model preference (the run itself resolves
    // the same preference).
    const resolution = resolveModel({
      preference: prefs.getModel(job.ownerUserId),
      policy: deps.modelPolicy,
    });
    if (!resolution.ok) {
      log(`scheduled task ${job.id.slice(0, 8)}: model preference invalid, using default`);
    }

    // 4. Post a new top-level message naming the owner and task, then run the
    // normal path in that message's thread.
    const posted = await client.chat.postMessage({
      channel: job.channel,
      text: scheduledHeaderText(job),
    });
    const threadTs = posted.ts;
    if (!threadTs) throw new Error("Slack returned no ts for the scheduled task message");

    const runKey = `${job.channel}:${threadTs}`;
    const runOnce = (hooks?: { setPaused: (paused: boolean) => void }) =>
      runService.runPrompt({
        userId: job.ownerUserId,
        channel: job.channel,
        threadTs,
        triggerTs: threadTs,
        teamId: identity.teamId || "unknown",
        isDm: direct,
        channelType,
        text: job.prompt,
        files: [],
        scheduled: true,
        ...(hooks ? { onPauseChange: hooks.setPaused } : {}),
        ...(signal ? { abortSignal: signal } : {}),
      });
    let result: RunPromptResult;
    try {
      result = await queue.enqueue(runKey, () =>
        deps.runQueue
          ? (deps.runQueue.enqueue({
              key: runKey,
              userId: job.ownerUserId,
              run: (hooks) => runOnce(hooks),
            }) as Promise<RunPromptResult>)
          : runOnce(),
      );
    } catch (err) {
      // A queued run removed by logout or shutdown did not fail: skip the slot.
      if (err instanceof RunQueueCancelledError) {
        log(`scheduled task ${job.id.slice(0, 8)}: queued run cancelled (${err.reason})`);
        return;
      }
      throw err;
    }

    if (result.status === "refused" && result.message) {
      await notifyOwner(
        job,
        `:warning: Your scheduled task "${task}" in ${where} didn't run. ${result.message}`,
      );
    }

    if (
      result.status === "failed" ||
      result.status === "refused" ||
      result.status === "stopped"
    ) {
      throw new Error(
        `scheduled run ${job.id.slice(0, 8)} ${result.status}${
          result.model ? ` (model ${result.model})` : ""
        }`,
      );
    }
  };
}
