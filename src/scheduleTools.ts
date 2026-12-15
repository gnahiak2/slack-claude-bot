/**
 * Scheduled-task tools for the in-process Slack MCP server:
 * create_schedule, list_schedules and cancel_schedule.
 *
 * Identity and destination are never tool arguments: the owner is the run's
 * userId, and a new task always targets the current conversation. Creating a
 * task shows the requester the exact rule, timezone, prompt and destination and
 * saves nothing until they approve it through the approval registry. The
 * default timezone is the requester's Slack timezone.
 */

import { tool } from "@anthropic-ai/claude-agent-sdk";
import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import type { WebClient } from "@slack/web-api";
import { z } from "zod";

import {
  type ApprovalRegistry,
  approvalBlocks,
  approvalBodyFits,
  approvalFallbackText,
  approvalResultText,
} from "./approvals.js";
import {
  type ScheduleSpec,
  type ScheduleStore,
  MAX_PROMPT_CHARS,
  describe,
  isValidTimezone,
  parseSpec,
  validateSpec,
} from "./schedules.js";
import { getUserSummary } from "./slackApi.js";
import { errorResult, jsonResult, toolErrorText } from "./toolSupport.js";

export interface ScheduleRunContext {
  userId: string;
  channel: string;
  threadTs: string;
  channelType: string;
  scheduled: boolean;
  signal: AbortSignal;
}

export interface ScheduleToolDeps {
  run: ScheduleRunContext;
  client: WebClient;
  approvals: ApprovalRegistry;
  schedules?: ScheduleStore | undefined;
  schedulesEnabled: boolean;
  destinationLabel: (channel: string, kind: string) => Promise<string>;
  onSchedulesChanged?: () => void;
  log?: (message: string) => void;
}

const SPEC_KIND = z.enum(["once", "hourly", "daily", "weekly"]);

const SPEC_SCHEMA = z.object({
  kind: SPEC_KIND,
  at: z.string().optional().describe("For once: ISO-8601 instant"),
  minute: z.number().int().min(0).max(59).optional().describe("For hourly: minute past the hour"),
  time: z.string().optional().describe('For daily/weekly: local "HH:MM"'),
  days: z.array(z.number().int().min(0).max(6)).optional().describe("For weekly: 0=Sunday..6=Saturday"),
});

function pickSpec(args: {
  spec?: {
    kind: "once" | "hourly" | "daily" | "weekly";
    at?: string;
    minute?: number;
    time?: string;
    days?: number[];
  };
  kind?: "once" | "hourly" | "daily" | "weekly";
  at?: string;
  minute?: number;
  time?: string;
  days?: number[];
}): Record<string, unknown> | null {
  if (args.spec) return args.spec as Record<string, unknown>;
  if (!args.kind) return null;
  const raw: Record<string, unknown> = { kind: args.kind };
  if (args.at !== undefined) raw.at = args.at;
  if (args.minute !== undefined) raw.minute = args.minute;
  if (args.time !== undefined) raw.time = args.time;
  if (args.days !== undefined) raw.days = args.days;
  return raw;
}

function kindLabel(kind: string): string {
  return kind === "im" || kind === "mpim" ? kind : "channel";
}

export function createScheduleTools(
  deps: ScheduleToolDeps,
): Array<SdkMcpToolDefinition<any>> {
  const { run, client, approvals, schedules } = deps;

  const createSchedule = tool(
    "create_schedule",
    "Create a scheduled prompt in this conversation. Shows the requester the exact schedule, timezone, prompt and destination first; nothing is saved without their approval.",
    {
      prompt: z
        .string()
        .min(1)
        .max(MAX_PROMPT_CHARS)
        .describe("The prompt to run at each scheduled time"),
      spec: SPEC_SCHEMA.optional().describe(
        "Repeat rule: once {at}, hourly {minute}, daily {time}, or weekly {days,time}",
      ),
      kind: SPEC_KIND.optional().describe("Flat alternative to spec.kind"),
      at: z.string().optional(),
      minute: z.number().int().min(0).max(59).optional(),
      time: z.string().optional(),
      days: z.array(z.number().int().min(0).max(6)).optional(),
      timezone: z
        .string()
        .optional()
        .describe("IANA timezone; defaults to the requester's Slack timezone"),
    },
    async (args) => {
      if (run.signal.aborted) return errorResult("That run was stopped, so I did nothing.");
      if (run.scheduled) {
        return errorResult("Scheduled runs cannot create other schedules.");
      }
      if (!deps.schedulesEnabled) {
        return errorResult("Scheduled tasks are disabled on this bot (SCHEDULES_ENABLED).");
      }
      if (!schedules) return errorResult("Scheduled tasks aren't available in this run.");

      const prompt = (args.prompt ?? "").trim();
      if (prompt.length === 0) return errorResult("A scheduled task needs a prompt.");
      if (prompt.length > MAX_PROMPT_CHARS) {
        return errorResult(
          `A scheduled prompt can be at most ${MAX_PROMPT_CHARS} characters (this one is ${prompt.length}).`,
        );
      }

      const rawSpec = pickSpec(args);
      if (rawSpec === null) {
        return errorResult("A schedule needs a repeat rule: once, hourly, daily or weekly.");
      }
      try {
        validateSpec(rawSpec);
      } catch (error) {
        return errorResult(toolErrorText(error));
      }
      const spec = parseSpec(rawSpec) as ScheduleSpec | null;
      if (spec === null) {
        return errorResult("That is not a valid schedule rule.");
      }

      let timezone = (args.timezone ?? "").trim();
      if (timezone.length === 0) {
        try {
          const user = await getUserSummary(client, run.userId, run.signal);
          timezone = user.timezone;
        } catch (error) {
          return errorResult(
            `I couldn't read your Slack timezone (${toolErrorText(error)}); pass timezone explicitly.`,
          );
        }
      }
      if (timezone.length === 0) {
        return errorResult(
          "Your Slack profile has no timezone; pass an IANA timezone such as Europe/London.",
        );
      }
      if (!isValidTimezone(timezone)) {
        return errorResult(`"${timezone}" is not a known IANA time zone (try Europe/London).`);
      }

      const destination = await deps.destinationLabel(
        run.channel,
        kindLabel(run.channelType),
      );
      const description = describe({ spec, timezone });
      const body = [
        `Schedule: ${description}`,
        `Timezone: ${timezone}`,
        `Destination: ${destination}`,
        `Prompt:\n${prompt}`,
      ].join("\n\n");

      if (!approvalBodyFits(body)) {
        return errorResult(
          "That schedule's full details are too long to show in one approval card, so nothing was created.",
        );
      }

      const approval = approvals.create({
        userId: run.userId,
        channel: run.channel,
        threadTs: run.threadTs,
        signal: run.signal,
      });
      const view = {
        id: approval.id,
        requesterId: run.userId,
        title: "Create this scheduled task",
        destination,
        body,
        note: "Nothing is saved until you approve. The task runs with your Claude credential and model.",
      };

      let postedTs: string | null = null;
      try {
        const posted = await client.chat.postMessage({
          channel: run.channel,
          thread_ts: run.threadTs,
          text: approvalFallbackText(view),
          blocks: approvalBlocks(view),
        });
        postedTs = posted.ts ?? null;
      } catch (error) {
        approvals.decide(approval.id, run.userId, "cancel");
        return errorResult(`I couldn't ask for approval in Slack: ${toolErrorText(error)}`);
      }

      let outcome;
      try {
        outcome = await approval.outcome;
      } catch (error) {
        return errorResult(toolErrorText(error));
      }

      if (postedTs) {
        await client.chat
          .update({
            channel: run.channel,
            ts: postedTs,
            text: approvalResultText(outcome),
            blocks: [],
          })
          .catch((error: unknown) => {
            deps.log?.(`could not settle the schedule approval card: ${toolErrorText(error)}`);
          });
      }

      if (outcome.status !== "approved") {
        return errorResult(
          outcome.status === "denied" && outcome.by === "timeout"
            ? "The approval expired, so no schedule was saved."
            : "Nothing was saved: the schedule was not approved.",
        );
      }

      if (run.signal.aborted) return errorResult("That run was stopped, so nothing was saved.");
      if (!deps.schedulesEnabled) {
        return errorResult("Scheduled tasks were disabled before this could be saved.");
      }

      try {
        const created = await schedules.create({
          ownerUserId: run.userId,
          // Destination is always the trusted current conversation; a new
          // top-level message (no threadTs), with replies in its own thread.
          channel: run.channel,
          threadTs: null,
          prompt,
          spec,
          timezone,
        });
        deps.onSchedulesChanged?.();
        return jsonResult({
          created: true,
          id: created.id,
          description: describe(created),
          timezone: created.timezone,
          prompt: created.prompt,
          destination: run.channel,
          destination_label: destination,
          next_run_at: created.nextRunAt,
        });
      } catch (error) {
        return errorResult(toolErrorText(error));
      }
    },
  );

  const listSchedules = tool(
    "list_schedules",
    "List only the requester's own scheduled tasks, with ids and descriptions.",
    {},
    async () => {
      if (run.signal.aborted) return errorResult("That run was stopped, so I did nothing.");
      if (!schedules) return errorResult("Scheduled tasks aren't available in this run.");

      try {
        const list = await schedules.listForUser(run.userId);
        return jsonResult({
          schedules: list.map((schedule) => ({
            id: schedule.id,
            description: describe(schedule),
            prompt: schedule.prompt,
            timezone: schedule.timezone,
            channel: schedule.channel,
            enabled: schedule.enabled,
            next_run_at: schedule.nextRunAt,
            last_run_at: schedule.lastRunAt,
            last_status: schedule.lastStatus,
            consecutive_failures: schedule.consecutiveFailures,
          })),
        });
      } catch (error) {
        return errorResult(toolErrorText(error));
      }
    },
  );

  const cancelSchedule = tool(
    "cancel_schedule",
    "Delete one of the requester's own scheduled tasks by id.",
    {
      id: z.string().describe("The schedule id from list_schedules or create_schedule"),
    },
    async (args) => {
      if (run.signal.aborted) return errorResult("That run was stopped, so I did nothing.");
      if (!schedules) return errorResult("Scheduled tasks aren't available in this run.");

      const id = (args.id ?? "").trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
        return errorResult("That is not a schedule id.");
      }

      try {
        const deleted = await schedules.delete(id, run.userId);
        deps.onSchedulesChanged?.();
        return jsonResult({
          cancelled: true,
          id,
          description: describe(deleted),
        });
      } catch (error) {
        return errorResult(toolErrorText(error));
      }
    },
  );

  return [createSchedule, listSchedules, cancelSchedule];
}
