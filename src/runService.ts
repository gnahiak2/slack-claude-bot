/**
 * The bot's normal agent-run path, extracted so interactive prompts and
 * scheduled tasks share exactly the same behaviour: credential checks, channel
 * settings, budgets, model/effort resolution, workspace/uid preparation, thread
 * context, memory/knowledge injection, attachments through promptContent,
 * connectors and skills, Slack tools bound to this run, live rendering, Stop
 * button, concurrency and usage accounting.
 *
 * Dependencies (Slack client, query(), stores) are injected; tests drive the
 * whole run with fakes instead of helpers only.
 */

import { randomUUID } from "node:crypto";
import path from "node:path";

import type { SdkPluginConfig } from "@anthropic-ai/claude-agent-sdk";
import type { WebClient } from "@slack/web-api";

import {
  publicErrorText,
  type RunPromptInput,
  type RunQueryParams,
  type RunQueryResult,
  runQuery,
} from "./agent.js";
import type { ApprovalRegistry } from "./approvals.js";
import {
  type BudgetCheck,
  type BudgetSnapshot,
  BudgetStore,
  type BudgetWarningLevel,
  channelBudgetScope,
  formatBudgetStatus,
  userBudgetScope,
} from "./budget.js";
import { formatChannelInstructions, type ChannelConfig, ChannelConfigStore } from "./channelConfig.js";
import { createConnectorApprovalController } from "./connectorApproval.js";
import type { ConnectorPermissionStore } from "./connectorPermissions.js";
import { ConnectorError, type ConnectorStore, type RemoteMcpServerConfig } from "./connectors.js";
import {
  type CredentialType,
  classifyToken,
  describeCredentialKind,
  disallowedCredentialMessage,
  isCredentialTypeAllowed,
} from "./credentials.js";
import { isEffortLevel, type EffortLevel } from "./effort.js";
import {
  Deadline,
  DEFAULT_INTERACTIVE_TIMEOUT_MS,
  DEFAULT_SCHEDULED_TIMEOUT_MS,
} from "./deadline.js";
import { classifyError, failureMessage } from "./errors.js";
import { MAX_UPLOAD_BYTES, readWorkspaceFile } from "./fileRead.js";
import {
  clearKnowledgeSnapshot,
  formatChannelKnowledgeForPrompt,
  type KnowledgeSnapshot,
  type KnowledgeStore,
  materializeKnowledgeSnapshot,
} from "./knowledge.js";
import { type ActiveRun, LiveRun, type RunRegistry, type StatusSetter } from "./live.js";
import {
  type MemoryEntry,
  type MemoryStore,
  channelScope,
  formatMemoryForPrompt,
  formatWorkspaceFactsForPrompt,
  personalScope,
  workspaceScope,
} from "./memory.js";
import { checkChannelMemoryAccess } from "./memoryTools.js";
import {
  type ModelPolicy,
  extractModelFlag,
  matchAllowedModel,
  modelDisplayName,
  modelRejectionMessage,
  normalizeModel,
  resolveModel,
} from "./models.js";
import { POLICY_AGREEMENT_TEXT } from "./policy.js";
import type { PrefsStore } from "./prefs.js";
import {
  type AgentDirs,
  agentSandboxAvailable,
  ensureAgentDirs,
} from "./privileges.js";
import { redact } from "./redact.js";
import type { ReplyRegistry } from "./replyRegistry.js";
import { estimateCostUsd } from "./pricing.js";
import { buildResearchPrompt, researchReportPath } from "./research.js";
import type { ScheduleStore } from "./schedules.js";
import { SlackAccessLookup } from "./slackApi.js";
import { markdownToMrkdwn, replyChunks, splitForSlack } from "./slackFormat.js";
import { SLACK_MCP_SERVER_NAME, type SlackMcpProxy } from "./slackMcpProxy.js";
import { SLACK_SERVER_NAME, createSlackTools } from "./slackTools.js";
import { pluginsForRun } from "./skills.js";
import {
  type FooterMode,
  type ShowCostMode,
  doneFooter,
  showCostEnabled,
} from "./stats.js";
import { buildThreadContext } from "./threadContext.js";
import {
  fetchThreadWindow,
  THREAD_KEEP_NEWEST,
} from "./threadWindow.js";
import {
  type PromptAttachment,
  buildPromptContent,
} from "./promptContent.js";
import {
  collectUploads,
  formatBytes,
  type SavedUpload,
  type SlackFileLike,
} from "./uploads.js";
import type { UsageStore } from "./usage.js";
import type { SessionStore, UserStore } from "./store.js";
import { sessionKey } from "./store.js";
import type { UidStore } from "./uids.js";

export const THREAD_CONTEXT_MAX_CHARS = 20_000;

export const SHARED_PRIVACY_NOTE =
  "Privacy: this run is in a shared conversation. The requester's personal notes are " +
  "for context only; do not reveal, quote or summarise them unless the requester explicitly asks for them here.";

/**
 * Shown once, in place of a silently lost conversation: a run that used Slack
 * search does not keep its session (Slack's Real-time Search terms), and the
 * next message in the thread is rebuilt from Slack's thread history.
 */
export const SEARCH_SESSION_NOTE =
  "_(I didn't keep this session: my answer used Slack search, and Slack's Real-time Search terms say " +
  "that data must not be stored. Ask me anything about this thread and I'll read its history back from Slack.)_";

export type QueryFn = (params: RunQueryParams) => Promise<RunQueryResult>;

export interface RunPromptArgs {
  userId: string;
  channel: string;
  threadTs: string;
  triggerTs: string;
  teamId: string;
  isDm: boolean;
  /** Slack `channel_type` (im, channel, group, mpim). */
  channelType: string;
  text: string;
  files: SlackFileLike[];
  /** True for a scheduled task run: no model flag, restricted tool set. */
  scheduled?: boolean;
  /** Aborts this run from outside (scheduler shutdown). */
  abortSignal?: AbortSignal;
  /** Fork an existing session into this (new) thread. */
  forkSession?: boolean;
  forkFromSessionId?: string | null;
  /** `!research`: use the research prompt and upload the report file. */
  research?: boolean;
  /**
   * True for a run the bot started without a mention (thread participation or
   * the auto classifier). Refusals for such runs stay silent: nobody asked, so
   * a "connect your account" or "you're over budget" message would be noise.
   */
  unmentioned?: boolean;
  /**
   * Reports approval/clarifying-question waits to the capacity queue, which can
   * then stop a parked run from holding a slot forever.
   */
  onPauseChange?: (paused: boolean) => void;
}

export type RunPromptOutcome = "ok" | "failed" | "stopped" | "refused";

export interface RunPromptResult {
  status: RunPromptOutcome;
  model: string | null;
  /** Safe explanation for refusals (budget, missing credential, ...). */
  message?: string;
}

export interface RunServiceDeps {
  client: WebClient;
  /** Injected so tests can fake the Claude Agent SDK. Defaults to runQuery. */
  query?: QueryFn;
  users: UserStore;
  sessions: SessionStore;
  prefs: PrefsStore;
  uids: UidStore;
  usage: UsageStore;
  memory: MemoryStore;
  schedules: ScheduleStore;
  approvals: ApprovalRegistry;
  runs: RunRegistry;
  status: StatusSetter;
  allowedUsers: Set<string>;
  allowedCredentialTypes: Set<CredentialType>;
  modelPolicy: ModelPolicy;
  statsFooterMode: FooterMode;
  showCostMode: ShowCostMode;
  activitySteps: number;
  streamResponses: boolean;
  nativeStreaming: boolean;
  schedulesEnabled: boolean;
  slackBotToken: string;
  workspacesDir: string;
  log: (message: string) => void;
  botIdentity: () => { userId: string; teamId: string; enterpriseId: string };
  onSchedulesChanged?: () => void;
  /** Optional stores wired by index.ts; omitted in older unit tests. */
  channels?: ChannelConfigStore | undefined;
  budget?: BudgetStore | undefined;
  connectors?: ConnectorStore | undefined;
  connectorPermissions?: ConnectorPermissionStore | undefined;
  knowledge?: KnowledgeStore | undefined;
  replies?: ReplyRegistry | undefined;
  /** Interactive run wall-clock limit (default 60 minutes). */
  interactiveTimeoutMs?: number;
  /** Scheduled run wall-clock limit (default 30 minutes). */
  scheduledTimeoutMs?: number;
  /**
   * Builds this run's proxy to Slack's hosted MCP server for the requester's
   * own Slack account. Returns null when the user has not connected it.
   */
  slackMcp?:
    | ((args: {
        userId: string;
        channel: string;
        threadTs: string;
        inRequesterDm: boolean;
        scheduled: boolean;
        signal: AbortSignal;
        client: WebClient;
        approvals: ApprovalRegistry;
        /** Slack's view of a conversation, for the public-only read rule. */
        facts: (channelId: string) => Promise<"public" | "private" | "mpim" | "im" | null>;
        log: (message: string) => void;
      }) => Promise<SlackMcpProxy | null>)
    | undefined;
}

function describeUploads(ts: string, saved: SavedUpload[]): string {
  const parts = saved.map(
    (file) => `${file.relPath} (${file.mimetype}, ${formatBytes(file.size)})`,
  );
  return `The user attached files: ${parts.join(", ")}`;
}

function withoutWorkspacePath(text: string, workspaceDir: string): string {
  if (workspaceDir.length === 0) return text;
  return text.split(workspaceDir).join(".");
}

interface BudgetCheckEntry {
  label: string;
  snapshot: BudgetCheck;
  scope: ReturnType<typeof userBudgetScope> | ReturnType<typeof channelBudgetScope>;
  channelScope: boolean;
}

interface BudgetWarningNotice {
  label: string;
  level: BudgetWarningLevel;
  snapshot: BudgetSnapshot;
  channelScope: boolean;
}

export class RunService {
  private readonly query: QueryFn;

  constructor(private readonly deps: RunServiceDeps) {
    this.query = deps.query ?? runQuery;
  }

  private async recordUsage(
    userId: string,
    entry: Parameters<UsageStore["record"]>[1],
  ): Promise<void> {
    try {
      await this.deps.usage.record(userId, entry);
    } catch (err) {
      this.deps.log(
        `could not record usage for user=${userId}: ${publicErrorText(err)}`,
      );
    }
  }

  private async loadChannelSettings(
    channel: string,
    direct: boolean,
  ): Promise<ChannelConfig | null> {
    if (direct || !this.deps.channels) return null;
    try {
      return await this.deps.channels.get(channel);
    } catch (err) {
      this.deps.log(`could not read channel settings for ${channel}: ${publicErrorText(err)}`);
      return null;
    }
  }

  /**
   * Pre-run budget check for the user's personal budget and, in a shared
   * channel, the channel's configured monthly budget. Fails closed only when a
   * budget record exists and is at/over its limit; store errors are logged and
   * do not invent a limit.
   */
  private async checkBudgets(args: {
    userId: string;
    channel: string;
    direct: boolean;
    channelSettings: ChannelConfig | null;
  }): Promise<{
    allowed: boolean;
    blockedText: string;
    maxBudgetUsd: number | undefined;
    entries: BudgetCheckEntry[];
    warnings: BudgetWarningNotice[];
  }> {
    const budget = this.deps.budget;
    const entries: BudgetCheckEntry[] = [];
    const warnings: BudgetWarningNotice[] = [];
    if (!budget) {
      return { allowed: true, blockedText: "", maxBudgetUsd: undefined, entries, warnings };
    }

    try {
      const userCheck = await budget.check(userBudgetScope(args.userId));
      entries.push({
        label: "your monthly budget",
        snapshot: userCheck,
        scope: userBudgetScope(args.userId),
        channelScope: false,
      });
      const channelLimit = args.direct ? null : args.channelSettings?.monthlyBudgetUsd ?? null;
      if (!args.direct && channelLimit !== null) {
        const channelScope = channelBudgetScope(args.channel);
        const channelCheck = await budget.check(channelScope, { limitUsd: channelLimit });
        entries.push({
          label: "this channel's monthly budget",
          snapshot: channelCheck,
          scope: channelScope,
          channelScope: true,
        });
      }
    } catch (err) {
      this.deps.log(`could not check budget: ${publicErrorText(err)}`);
      return { allowed: true, blockedText: "", maxBudgetUsd: undefined, entries, warnings };
    }

    const blocked = entries.filter((entry) => !entry.snapshot.allowed);
    let remainingValues: number[] = [];
    for (const entry of entries) {
      for (const level of entry.snapshot.warnings) {
        warnings.push({
          label: entry.label,
          level,
          snapshot: entry.snapshot,
          channelScope: entry.channelScope,
        });
      }
      if (
        !entry.snapshot.allowed ||
        entry.snapshot.remainingUsd === null ||
        entry.snapshot.limitUsd === null
      ) {
        continue;
      }
      if (Number.isFinite(entry.snapshot.remainingUsd)) {
        remainingValues.push(entry.snapshot.remainingUsd);
      }
    }
    if (blocked.length > 0) {
      const lines = blocked.map(
        (entry) =>
          `:no_entry: A run didn't start because ${entry.label} is used up. ${formatBudgetStatus(entry.snapshot)}`,
      );
      return {
        allowed: false,
        blockedText: lines.join("\n\n"),
        maxBudgetUsd: undefined,
        entries,
        warnings,
      };
    }
    remainingValues = remainingValues.filter((value) => value > 0);
    const maxBudgetUsd = remainingValues.length > 0 ? Math.min(...remainingValues) : undefined;
    return {
      allowed: true,
      blockedText: "",
      maxBudgetUsd,
      entries,
      warnings,
    };
  }

  /** Record a finished run's cost in both scopes and collect new warnings. */
  private async recordBudgets(args: {
    userId: string;
    channel: string;
    direct: boolean;
    channelSettings: ChannelConfig | null;
    costUsd: number | null;
    /** True when `costUsd` is an estimate from observed tokens. */
    costEstimated?: boolean;
    billed: boolean;
  }): Promise<BudgetWarningNotice[]> {
    const budget = this.deps.budget;
    if (!budget) return [];
    const notices: BudgetWarningNotice[] = [];
    const entry = {
      costUsd: args.costUsd,
      billed: args.billed,
      estimated: args.costEstimated === true,
    };
    try {
      const userResult = await budget.record(userBudgetScope(args.userId), entry);
      for (const level of userResult.warnings) {
        notices.push({
          label: "your monthly budget",
          level,
          snapshot: userResult,
          channelScope: false,
        });
      }
    } catch (err) {
      this.deps.log(`could not record personal budget for user=${args.userId}: ${publicErrorText(err)}`);
    }
    const channelLimit = args.direct ? null : args.channelSettings?.monthlyBudgetUsd ?? null;
    if (!args.direct && channelLimit !== null) {
      try {
        const channelResult = await budget.record(
          channelBudgetScope(args.channel),
          entry,
          { limitUsd: channelLimit },
        );
        for (const level of channelResult.warnings) {
          notices.push({
            label: "this channel's monthly budget",
            level,
            snapshot: channelResult,
            channelScope: true,
          });
        }
      } catch (err) {
        this.deps.log(`could not record channel budget for ${args.channel}: ${publicErrorText(err)}`);
      }
    }
    return notices;
  }

  private async postBudgetWarnings(args: {
    notices: BudgetWarningNotice[];
    userId: string;
    channel: string;
    threadTs: string;
  }): Promise<void> {
    for (const notice of args.notices) {
      const who = notice.channelScope ? "This channel" : `<@${args.userId}>`;
      const text =
        `:warning: ${who} has used ${notice.level}% of ${notice.label}. ` +
        formatBudgetStatus(notice.snapshot);
      try {
        await this.deps.client.chat.postMessage({
          channel: args.channel,
          thread_ts: args.threadTs,
          text,
        });
      } catch (err) {
        this.deps.log(`could not post budget warning in ${args.channel}:${args.threadTs}: ${publicErrorText(err)}`);
      }
    }
  }

  private async uploadResearchReport(args: {
    channel: string;
    threadTs: string;
    userId: string;
    workspaceDir: string;
    uid: number;
    answerText: string;
    signal: AbortSignal;
    /** This run's own report path (never a shared, possibly stale one). */
    reportPath: string;
  }): Promise<void> {
    const read = await readWorkspaceFile({
      workspaceDir: args.workspaceDir,
      uid: args.uid,
      path: args.reportPath,
      sandboxed: agentSandboxAvailable(),
      signal: args.signal,
      maxBytes: MAX_UPLOAD_BYTES,
    });
    let data: Buffer;
    let fallback = false;
    if (read.ok) {
      data = read.data;
    } else {
      // Deterministic delivery: if the model did not write the report file,
      // send its summary text as the report so the user still gets a file.
      data = Buffer.from(args.answerText, "utf8");
      fallback = true;
    }
    try {
      const files = (this.deps.client as unknown as {
        files?: { uploadV2?: (input: Record<string, unknown>) => Promise<unknown> };
      }).files;
      if (!files?.uploadV2) throw new Error("files.uploadV2 unavailable");
      await files.uploadV2({
        channel_id: args.channel,
        thread_ts: args.threadTs,
        file: data,
        filename: `${args.reportPath.split("/").pop() ?? "research-report.md"}`,
        initial_comment: fallback
          ? `_Research summary for <@${args.userId}> (the model did not write ${args.reportPath})_`
          : `_Research report for <@${args.userId}>_`,
      });
    } catch (err) {
      this.deps.log(`could not upload research report for user=${args.userId}: ${publicErrorText(err)}`);
    }
  }

  private recordReplies(
    replies: ReplyRegistry | undefined,
    live: LiveRun,
    channel: string,
    threadTs: string,
    userId: string,
  ): void {
    if (!replies) return;
    for (const ts of live.answerMessageTs) {
      replies.record(channel, ts, { channel, threadTs, userId });
    }
  }

  /**
   * Run one prompt in one conversation. Callers that need serialization use the
   * shared SerialQueue (and the capacity RunQueue) around this call; a scheduled
   * run posts its own new message first and then calls this in that message's
   * thread.
   *
   * The run is registered *before* any preparation work (credential read, budget
   * check, workspace setup). Logout, Stop and shutdown can then see a run that
   * is still preparing and abort it; `runRegisteredPrompt` checks the signal
   * again right before the query starts.
   */
  async runPrompt(args: RunPromptArgs): Promise<RunPromptResult> {
    const registration = this.deps.runs.create({
      userId: args.userId,
      channel: args.channel,
      threadTs: args.threadTs,
    });
    const onExternalAbort = (): void => registration.controller.abort();
    if (args.abortSignal) {
      if (args.abortSignal.aborted) registration.controller.abort();
      else args.abortSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    try {
      return await this.runRegisteredPrompt(args, registration);
    } finally {
      args.abortSignal?.removeEventListener("abort", onExternalAbort);
      this.deps.runs.remove(registration);
    }
  }

  private async runRegisteredPrompt(
    args: RunPromptArgs,
    registration: ActiveRun,
  ): Promise<RunPromptResult> {
    const {
      userId,
      channel,
      threadTs,
      triggerTs,
      teamId,
      text,
      files,
      scheduled,
    } = args;
    const {
      client,
      users,
      sessions,
      prefs,
      uids,
      memory,
      approvals,
      runs,
      status,
      allowedUsers,
      allowedCredentialTypes,
      modelPolicy,
      statsFooterMode,
      showCostMode,
      activitySteps,
      streamResponses,
      nativeStreaming,
      slackBotToken,
      workspacesDir,
      log,
    } = this.deps;

    const direct =
      args.isDm || args.channelType === "im" || channel.startsWith("D");
    const shared = !direct;
    const channelType =
      args.channelType || (channel.startsWith("D") ? "im" : "channel");
    const threadKey = `${channel}:${threadTs}`;
    const refuse = async (message: string): Promise<RunPromptResult> => {
      // A run nobody asked for (thread participation, auto classifier) stays
      // silent: "not connected", "not allowed" or "over budget" would be noise
      // in a conversation the requester did not start, and no work may start.
      if (args.unmentioned !== true) {
        try {
          await client.chat.postMessage({
            channel,
            thread_ts: threadTs,
            text: message,
          });
        } catch (err) {
          log(`could not post refusal in ${threadKey}: ${publicErrorText(err)}`);
        }
      } else {
        log(`silent refusal for unmentioned run in ${threadKey}: ${message}`);
      }
      return { status: "refused", model: null, message };
    };

    const stoppedDuringPrep = (): RunPromptResult => ({ status: "stopped", model: null });

    if (registration.controller.signal.aborted) return stoppedDuringPrep();

    if (allowedUsers.size > 0 && !allowedUsers.has(userId)) {
      return refuse(
        "Sorry — this bot is limited to an approved list of users. Ask an admin to add your Slack user ID.",
      );
    }

    if (!/^[A-Za-z0-9_-]{1,64}$/.test(userId)) {
      return refuse("That user id doesn't look valid.");
    }

    const token = await users.getToken(userId);
    if (registration.controller.signal.aborted) return stoppedDuringPrep();
    if (!token) {
      return refuse(
        `I don't have a Claude credential for you yet. Run \`/claude-login\` and paste your token.\n\n${POLICY_AGREEMENT_TEXT}`,
      );
    }

    const credentialKind = classifyToken(token);
    if (!credentialKind) {
      return refuse(
        ":warning: Your stored Claude credential isn't in a format I recognise. Run `/claude-login` again to replace it.",
      );
    }

    if (!isCredentialTypeAllowed(credentialKind, allowedCredentialTypes)) {
      return refuse(
        disallowedCredentialMessage(credentialKind, allowedCredentialTypes),
      );
    }

    const footerMode = prefs.getFooter(userId) ?? statsFooterMode;
    const footerShowsCost = showCostEnabled(showCostMode, credentialKind);
    const billed = credentialKind === "api_key";

    const channelSettings = await this.loadChannelSettings(channel, direct);

    // A leading `--model` overrides the preference for one interactive run.
    // Scheduled tasks always use the owner's saved model.
    const modelFlag = scheduled
      ? { text, value: null, missingValue: false }
      : extractModelFlag(text, { allowed: modelPolicy.allowed });
    const hasModelFlag = !scheduled && (modelFlag.missingValue || modelFlag.value !== null);

    // Resolution: --model flag > user's saved preference > this channel's
    // default model > server default. A saved preference that is no longer
    // allowed is ignored, so the channel/default still applies.
    const savedModel = prefs.getModel(userId);
    const normalizedSaved = savedModel ? normalizeModel(savedModel) : null;
    const savedAllowed =
      normalizedSaved && normalizedSaved !== "default"
        ? matchAllowedModel(normalizedSaved, modelPolicy.allowed)
        : null;
    const preference = savedAllowed ?? channelSettings?.defaultModel ?? null;
    const resolution = modelFlag.missingValue
      ? {
          ok: false as const,
          source: "flag" as const,
          message: modelRejectionMessage("", modelPolicy, "flag"),
        }
      : resolveModel({
          flag: modelFlag.value,
          preference,
          policy: modelPolicy,
        });

    if (!resolution.ok) return refuse(resolution.message);
    const model = resolution.model;

    if (hasModelFlag && modelFlag.text.length === 0 && files.length === 0) {
      return refuse(
        `:gear: This run is set to \`${modelDisplayName(model)}\`, but there's no message. Ask me something and I'll use it.`,
      );
    }

    if (args.forkSession && !args.forkFromSessionId) {
      return refuse("I don't have a session in this thread to fork.");
    }

    // Effort: user's own preference wins over the channel default.
    const channelEffort =
      channelSettings?.defaultEffort && isEffortLevel(channelSettings.defaultEffort)
        ? channelSettings.defaultEffort
        : null;
    const effort: EffortLevel | undefined = prefs.getEffort(userId) ?? channelEffort ?? undefined;

    // Budget check before any workspace/agent work, including scheduled runs.
    const budgetState = await this.checkBudgets({
      userId,
      channel,
      direct,
      channelSettings,
    });
    if (!budgetState.allowed) {
      await this.postBudgetWarnings({
        notices: budgetState.warnings,
        userId,
        channel,
        threadTs,
      });
      return refuse(budgetState.blockedText);
    }

    const uid = await uids.uidFor(userId);
    const workspace = path.join(workspacesDir, userId);

    let agent: AgentDirs;
    try {
      agent = await ensureAgentDirs({
        slackUserId: userId,
        uid,
        workspaceDir: workspace,
        log,
      });
    } catch (err) {
      log(`could not prepare dirs for user=${userId}: ${publicErrorText(err)}`);
      return refuse(
        ":warning: I couldn't prepare your workspace. Ask an admin to check the bot logs.",
      );
    }

    let uploads: SavedUpload[] = [];
    const notes: string[] = [];
    if (files.length > 0) {
      try {
        const collected = await collectUploads({
          workspaceDir: agent.workspaceDir,
          ts: triggerTs,
          files,
          token: slackBotToken,
          uid,
        });
        uploads = collected.saved;
        notes.push(...collected.notes);
      } catch (err) {
        log(`file upload failed for user=${userId}: ${publicErrorText(err)}`);
        notes.push("The attached files could not be saved.");
      }
    }

    const key = sessionKey(channel, threadTs, userId);
    const existing = sessions.get(key);
    const resumeFrom = args.forkSession
      ? args.forkFromSessionId ?? null
      : existing?.sessionId ?? null;

    // A run that used Slack search does not keep its session (Slack's Real-time
    // Search terms). The thread mark remembers that, so the next message here
    // is not answered from nothing: its prompt carries the thread from Slack.
    const threadMark = sessions.threadMark(channel, threadTs);
    const searchDroppedAt =
      threadMark?.searchDroppedAt !== undefined ? Date.parse(threadMark.searchDroppedAt) : NaN;
    const recoverAfterSearch =
      !args.forkSession &&
      Number.isFinite(searchDroppedAt) &&
      (existing === null || Date.parse(existing.updatedAt) < searchDroppedAt);
    if (recoverAfterSearch) {
      log(
        `thread ${threadKey} rebuilding context from Slack after a search-dropped session`,
      );
    }

    let contextText = "";
    if (!args.forkSession) {
      const resumed = existing !== null;
      const shouldFetch = resumed || triggerTs !== threadTs || recoverAfterSearch;
      if (shouldFetch) {
        // On a resumed session, include messages others posted since the last
        // turn (the previous trigger ts, or the record's updatedAt for older
        // records). On a fresh session include the earlier thread before the
        // trigger message.
        const lastTs = resumed
          ? existing.lastTs ??
            (() => {
              const ms = Date.parse(existing.updatedAt);
              return Number.isFinite(ms)
                ? `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, "0")}000`
                : undefined;
            })()
          : undefined;
        try {
          const fetched = await fetchThreadWindow({
            channel,
            threadTs,
            keepNewest: THREAD_KEEP_NEWEST,
            client,
          });
          if (!fetched.complete) {
            log(`thread context for ${threadKey} may be incomplete (tail probe bounded)`);
          }
          contextText = buildThreadContext(fetched.messages, {
            beforeTs: triggerTs,
            ...(lastTs ? { afterTs: lastTs } : {}),
            maxChars: THREAD_CONTEXT_MAX_CHARS,
            botUserId: this.deps.botIdentity().userId,
          });
        } catch (err) {
          log(`could not fetch thread context for ${threadKey}: ${publicErrorText(err)}`);
        }
      }
    }

    // Notes are injected for every run (including resumed sessions) so changes
    // to memory are visible without resetting the session.
    let personalNotes: MemoryEntry[] = [];
    let channelNotes: MemoryEntry[] = [];
    let channelKnowledge: KnowledgeSnapshot = { files: [] };
    let workspaceFacts: MemoryEntry[] = [];
    try {
      workspaceFacts = (await memory.list(workspaceScope())).entries;
    } catch (err) {
      log(`could not read workspace facts: ${publicErrorText(err)}`);
    }
    try {
      personalNotes = (await memory.list(personalScope(userId))).entries;
    } catch (err) {
      log(`could not read personal notes for user=${userId}: ${publicErrorText(err)}`);
    }
    let channelAllowed = false;
    if (shared) {
      // Channel notes and knowledge are visible only in that channel's runs
      // and only to a verified non-guest member; unknown status fails closed.
      const identity = this.deps.botIdentity();
      const memoryAccess = new SlackAccessLookup(client, {
        teamId: identity.teamId,
        enterpriseId: identity.enterpriseId,
      });
      const decision = await checkChannelMemoryAccess(
        {
          userId,
          channel,
          channelType,
          signal: new AbortController().signal,
        },
        memoryAccess,
      );
      if (decision.allowed) {
        channelAllowed = true;
        try {
          channelNotes = (await memory.list(channelScope(channel))).entries;
        } catch (err) {
          log(`could not read channel notes for ${channel}: ${publicErrorText(err)}`);
        }
      } else {
        log(`channel notes skipped for ${threadKey}: ${decision.reason ?? "not allowed"}`);
      }
    }

    const knowledgeRunId = randomUUID();
    if (this.deps.knowledge && shared && channelAllowed) {
      try {
        channelKnowledge = await materializeKnowledgeSnapshot({
          store: this.deps.knowledge,
          channelId: channel,
          uid,
          runId: knowledgeRunId,
          stateDir: agent.stateDir,
        });
      } catch (err) {
        log(`could not prepare channel knowledge for ${threadKey}: ${publicErrorText(err)}`);
        await clearKnowledgeSnapshot({
          uid,
          runId: knowledgeRunId,
          stateDir: agent.stateDir,
        }).catch(() => undefined);
        channelKnowledge = { files: [] };
      }
    }

    const promptParts: string[] = [];
    if (contextText.length > 0) promptParts.push(contextText);
    const channelInstructions = formatChannelInstructions(channelSettings?.instructions ?? "");
    if (channelInstructions.length > 0) promptParts.push(channelInstructions);
    const factsBlock = formatWorkspaceFactsForPrompt(workspaceFacts);
    if (factsBlock.length > 0) promptParts.push(factsBlock);
    const memoryBlock = formatMemoryForPrompt(personalNotes, channelNotes);
    if (memoryBlock.length > 0) promptParts.push(memoryBlock);
    const knowledgeBlock = formatChannelKnowledgeForPrompt(channelKnowledge);
    if (knowledgeBlock.length > 0) promptParts.push(knowledgeBlock);
    if (shared) promptParts.push(SHARED_PRIVACY_NOTE);

    const bodyText =
      modelFlag.text.length > 0 ? modelFlag.text : "Look at the attached file(s).";
    // One report path per research run: an old report file can never be
    // uploaded as if it were this run's output.
    const reportPath = args.research ? researchReportPath(randomUUID()) : null;
    const body =
      args.research && reportPath !== null
        ? buildResearchPrompt(bodyText, reportPath)
        : bodyText;
    promptParts.push(body);

    if (uploads.length > 0) promptParts.push(describeUploads(triggerTs, uploads));
    if (notes.length > 0) promptParts.push(`Attachment notes: ${notes.join(" ")}`);

    // Inline images/PDFs (magic-byte checked in promptContent) as SDK content
    // blocks in addition to saving them in the workspace. Unsupported/oversize
    // files are reported back to the user and remain readable from the
    // workspace.
    const attachments: PromptAttachment[] = uploads.flatMap((upload) =>
      upload.data
        ? [{ name: upload.relPath, mimetype: upload.mimetype, data: upload.data }]
        : [],
    );
    const basePrompt = promptParts.join("\n\n");
    const builtPrompt = buildPromptContent(basePrompt, attachments);
    const skippedByContent = builtPrompt.skipped;

    const skippedLines = [
      ...notes.map((note) => `• ${note}`),
      ...skippedByContent.map((entry) => `• ${entry.name}: ${entry.reason}`),
    ];
    if (skippedLines.length > 0) {
      try {
        await client.chat.postMessage({
          channel,
          thread_ts: threadTs,
          text:
            ":warning: Some attachments weren't attached inline (they are still in your workspace):\n" +
            skippedLines.join("\n"),
        });
      } catch (err) {
        log(`could not post attachment notes in ${threadKey}: ${publicErrorText(err)}`);
      }
    }

    const live = new LiveRun({
      client,
      channel,
      threadTs,
      userId,
      teamId,
      isDm: direct,
      // The registry entry was created before preparation; reuse it so Stop and
      // logout can abort a run that has not started yet.
      preparedRun: registration,
      model,
      workspaceDir: agent.workspaceDir,
      activitySteps,
      streamResponses,
      nativeStreaming,
      registry: runs,
      status,
      log,
    });

    let actualModel: string | null = null;
    const effectiveModel = (fromResult: string | null): string =>
      actualModel ?? fromResult ?? model;

    const finishWarnings = async (
      notices: BudgetWarningNotice[],
      all: BudgetWarningNotice[],
    ): Promise<void> => {
      const seen = new Set(
        notices.map(
          (notice) => `${notice.channelScope ? "c" : "u"}:${notice.level}:${notice.snapshot.month}`,
        ),
      );
      for (const notice of all) {
        const id = `${notice.channelScope ? "c" : "u"}:${notice.level}:${notice.snapshot.month}`;
        if (seen.has(id)) continue;
        seen.add(id);
        notices.push(notice);
      }
      await this.postBudgetWarnings({ notices, userId, channel, threadTs });
    };

    // Wall-clock limit. Interactive runs default to 60 minutes and exclude
    // time spent waiting on approvals/clarifying questions; scheduled runs use
    // the 30-minute default (the scheduler also enforces a hard timeout).
    const limitMs = scheduled
      ? this.deps.scheduledTimeoutMs ?? DEFAULT_SCHEDULED_TIMEOUT_MS
      : this.deps.interactiveTimeoutMs ?? DEFAULT_INTERACTIVE_TIMEOUT_MS;
    const deadline = new Deadline(limitMs, () => {
      log(`run time limit reached for ${threadKey} (${Math.round(limitMs / 1000)}s)`);
      live.controller.abort();
    });
    let unwatchApprovals: () => void = () => undefined;
    let startedDeadline = false;
    let slackProxy: SlackMcpProxy | null = null;

    try {
      await live.start();

      const identity = this.deps.botIdentity();
      const access = new SlackAccessLookup(client, {
        signal: live.controller.signal,
        teamId: identity.teamId,
        enterpriseId: identity.enterpriseId,
      });
      const tools = createSlackTools({
        client,
        approvals,
        access,
        conversations: () => access.conversations(),
        freshAccess: () => access.fresh(),
        sandboxed: agentSandboxAvailable(),
        context: {
          userId,
          channel,
          threadTs,
          triggerTs,
          channelType,
          workspaceDir: agent.workspaceDir,
          uid,
          signal: live.controller.signal,
          scheduled: scheduled === true,
        },
        memory,
        schedules: this.deps.schedules,
        schedulesEnabled: this.deps.schedulesEnabled,
        onSchedulesChanged: this.deps.onSchedulesChanged,
        log,
      });

      // The requester's own Slack account, when they connected one: an
      // in-process proxy to Slack's hosted MCP server. Built for scheduled runs
      // too (they may read, never write). Any failure means the run simply has
      // no Slack-account tools: never a half-configured server.
      if (this.deps.slackMcp) {
        try {
          slackProxy = await this.deps.slackMcp({
            userId,
            channel,
            threadTs,
            inRequesterDm: direct,
            scheduled: scheduled === true,
            signal: live.controller.signal,
            client,
            approvals,
            facts: async (channelId: string) => {
              const facts = await access.facts(channelId);
              return facts.kind;
            },
            log,
          });
        } catch (err) {
          log(`Slack account tools not loaded for user=${userId}: ${publicErrorText(err)}`);
        }
      }

      // This user's enabled remote MCP connectors, merged with the in-process
      // Slack tools. Never shared with another user's run.
      //
      // Fail closed: connector tools are only passed when the approval
      // controller exists. Without the permission store there is no way to ask
      // for approval, so the connectors are not loaded at all instead of
      // running with tools that bypass it.
      let connectorConfigs: Record<string, RemoteMcpServerConfig> = {};
      if (this.deps.connectors && this.deps.connectorPermissions) {
        try {
          connectorConfigs = await this.deps.connectors.toMcpServers(userId);
        } catch (err) {
          log(`could not load connectors for user=${userId}: ${publicErrorText(err)}`);
        }
      } else if (this.deps.connectors && !this.deps.connectorPermissions) {
        log(
          `connectors not loaded for user=${userId}: the permission store is unavailable, so approvals cannot be enforced`,
        );
      }
      const connectorNames = Object.keys(connectorConfigs);
      const approvalController =
        connectorNames.length > 0 && this.deps.connectorPermissions
          ? createConnectorApprovalController({
              client,
              approvals,
              permissions: this.deps.connectorPermissions,
              userId,
              channel,
              threadTs,
              signal: live.controller.signal,
              connectorServers: connectorNames,
              scheduled: scheduled === true,
              log,
            })
          : null;
      const mcpServers: Record<string, RunQueryParams["mcpServers"] extends infer T
        ? T extends Record<string, infer V>
          ? V
          : never
        : never> = {
        [SLACK_SERVER_NAME]: tools.server,
        ...(slackProxy ? { [SLACK_MCP_SERVER_NAME]: slackProxy.server } : {}),
        ...connectorConfigs,
      };

      let plugins: SdkPluginConfig[] = [];
      try {
        plugins = await pluginsForRun({
          uid,
          workspaceDir: agent.workspaceDir,
          log,
          // A skill's `model:` frontmatter cannot escape ALLOWED_MODELS.
          allowedModels: modelPolicy.allowed,
        });
      } catch (err) {
        log(`could not load skills plugins for user=${userId}: ${publicErrorText(err)}`);
      }

      unwatchApprovals = approvals.watch(live.controller.signal, (pending) => {
        // A run parked on a human pauses its wall-clock budget and tells the
        // capacity queue, which may admit other work while this slot is parked.
        deadline.setPaused(pending > 0);
        args.onPauseChange?.(pending > 0);
      });
      deadline.start();
      startedDeadline = true;

      // A Stop, logout or shutdown may have arrived while this run was still
      // preparing. Checked again immediately before the query starts, so no
      // Claude work begins for a run that was already stopped.
      if (live.controller.signal.aborted) {
        await live.finish({
          state: "stopped",
          chunks: [
            live.stoppedByUser
              ? "_stopped._"
              : "_that run stopped before it started._",
          ],
        });
        return { status: "stopped", model };
      }

      const result = await this.query({
        prompt: builtPrompt.prompt,
        buildPrompt: (): RunPromptInput => buildPromptContent(basePrompt, attachments).prompt,
        agent,
        token,
        model,
        ...(effort ? { effort } : {}),
        ...(budgetState.maxBudgetUsd !== undefined
          ? { maxBudgetUsd: budgetState.maxBudgetUsd }
          : {}),
        ...(args.forkSession ? { forkSession: true } : {}),
        resumeSessionId: resumeFrom,
        onEvent: (event) => {
          if (event.type === "done" && event.model.length > 0) {
            actualModel = event.model;
          }
          live.onEvent(event);
        },
        onModel: (reported) => {
          actualModel = reported;
        },
        abortController: live.controller,
        mcpServers,
        extraTools: [...tools.allowedTools, ...(slackProxy?.toolNames ?? [])],
        ...(plugins.length > 0 ? { plugins } : {}),
        ...(approvalController
          ? {
              extraPreToolUseHooks: [approvalController.hook],
              onMcpServerStatus: (statuses) => approvalController.setMcpStatus(statuses),
            }
          : {}),
      });

      const reportedModel = effectiveModel(result.model);

      // Best known cost for every outcome, including stopped and failed runs.
      // The SDK's own number wins; otherwise the observed token usage is priced
      // (subagent usage included when reported) and marked as an estimate, so
      // pressing Stop cannot make a run invisible to budgets.
      const sdkCost =
        typeof result.totalCostUsd === "number" && Number.isFinite(result.totalCostUsd)
          ? result.totalCostUsd
          : typeof result.usage?.costUsd === "number" &&
              Number.isFinite(result.usage.costUsd)
            ? result.usage.costUsd
            : null;
      let costUsd: number | null = sdkCost;
      let costEstimated = false;
      if (costUsd === null) {
        const estimate = estimateCostUsd(result.usage, reportedModel);
        if (estimate !== null) {
          costUsd = estimate;
          costEstimated = true;
        }
      }
      const costLabel = costEstimated
        ? `~$${costUsd?.toFixed(4) ?? "?"} (estimate)`
        : costUsd === null
          ? "unknown"
          : `$${costUsd.toFixed(4)}`;
      const accountingUsage =
        result.usage !== null && costEstimated && costUsd !== null
          ? { ...result.usage, costUsd }
          : result.usage;

      // Slack's Real-time Search terms say retrieved data must not be stored or
      // copied. The bot never persists a tool result, but the CLI writes its
      // own session transcript into the user's private config directory, which
      // the bot deliberately cannot read or delete (and editing another uid's
      // files is not something this bot does). So a run that used search does
      // not keep its session — and the thread is marked, so the next message
      // here is answered with the thread's history fetched from Slack instead of
      // from nothing.
      const usedSearch = slackProxy?.usedSearch() === true;
      const droppedForSearch = usedSearch;
      if (usedSearch) {
        await sessions.delete(key).catch(() => false);
        await sessions
          .markThread(channel, threadTs, { searchDropped: true })
          .catch(() => undefined);
        log(
          `thread ${threadKey} used Slack search user=${userId}: session not kept; the next message re-reads the thread from Slack (Real-time Search terms)`,
        );
      }

      if (result.sessionId && (result.ok || result.aborted) && !usedSearch) {
        await sessions.set(key, result.sessionId, userId, triggerTs);
        log(
          `thread ${threadKey} ${result.aborted ? "stopped" : "ok"} user=${userId} uid=${uid} model=${reportedModel} session=${result.sessionId.slice(0, 8)} cost=${costLabel}`,
        );
      }

      if (result.aborted) {
        const partial = live.answerText.trim();
        const chunks =
          partial.length > 0
            ? splitForSlack(markdownToMrkdwn(redact(partial)))
            : [];
        chunks.push(
          live.stoppedByUser
            ? "_stopped._"
            : "_that run stopped before I finished. ask again to pick it back up._",
        );
        if (droppedForSearch) chunks.push(SEARCH_SESSION_NOTE);
        await this.recordUsage(userId, {
          outcome: "stopped",
          model: reportedModel,
          usage: accountingUsage,
          billed,
          costEstimated,
        });
        log(
          `thread ${threadKey} stopped user=${userId} model=${reportedModel} cost=${costLabel}`,
        );
        const warnings = await this.recordBudgets({
          userId,
          channel,
          direct,
          channelSettings,
          costUsd,
          costEstimated,
          billed,
        });
        await live.finish({ state: "stopped", chunks });
        this.recordReplies(this.deps.replies, live, channel, threadTs, userId);
        await finishWarnings(budgetState.warnings, warnings);
        return { status: "stopped", model: reportedModel };
      }

      if (!result.ok) {
        const detail = withoutWorkspacePath(
          publicErrorText(new Error(result.text)),
          agent.workspaceDir,
        );
        const failureText = failureMessage(
          result.errorKind,
          detail,
          describeCredentialKind(credentialKind),
        );
        await this.recordUsage(userId, {
          outcome: "failed",
          model: reportedModel,
          usage: accountingUsage,
          billed,
          costEstimated,
        });
        log(
          `thread ${threadKey} failed user=${userId} model=${reportedModel} cost=${costLabel}`,
        );
        const warnings = await this.recordBudgets({
          userId,
          channel,
          direct,
          channelSettings,
          costUsd,
          costEstimated,
          billed,
        });
        await live.finish({ state: "failed", chunks: [failureText] });
        this.recordReplies(this.deps.replies, live, channel, threadTs, userId);
        await finishWarnings(budgetState.warnings, warnings);
        return { status: "failed", model: reportedModel };
      }

      const footer = doneFooter(live.elapsedMs, reportedModel, {
        usage: result.usage,
        mode: footerMode,
        showCost: footerShowsCost,
      });

      await this.recordUsage(userId, {
        outcome: "ok",
        model: reportedModel,
        usage: accountingUsage,
        billed,
        costEstimated,
      });
      const warnings = await this.recordBudgets({
        userId,
        channel,
        direct,
        channelSettings,
        costUsd,
        costEstimated,
        billed,
      });

      await live.finish({
        state: "ok",
        chunks: [
          ...replyChunks(result.text, footer),
          ...(droppedForSearch ? [SEARCH_SESSION_NOTE] : []),
        ],
        model: reportedModel,
        tail: footer.length > 0 ? `\n\n${footer}` : "",
      });
      this.recordReplies(this.deps.replies, live, channel, threadTs, userId);

      if (args.research && reportPath !== null) {
        await this.uploadResearchReport({
          channel,
          threadTs,
          userId,
          workspaceDir: agent.workspaceDir,
          uid,
          answerText: result.text,
          signal: live.controller.signal,
          reportPath,
        });
      }

      await finishWarnings(budgetState.warnings, warnings);
      return { status: "ok", model: reportedModel };
    } catch (err) {
      const reportedModel = effectiveModel(null);
      const raw = withoutWorkspacePath(publicErrorText(err), agent.workspaceDir);
      const failureText = failureMessage(
        classifyError(raw),
        raw,
        describeCredentialKind(credentialKind),
      );
      await this.recordUsage(userId, {
        outcome: "failed",
        model: reportedModel,
        usage: null,
        billed,
        costEstimated: false,
      });
      const warnings = await this.recordBudgets({
        userId,
        channel,
        direct,
        channelSettings,
        costUsd: null,
        costEstimated: false,
        billed,
      });
      await live.finish({ state: "failed", chunks: [failureText] });
      this.recordReplies(this.deps.replies, live, channel, threadTs, userId);
      await finishWarnings(budgetState.warnings, warnings);
      log(`thread ${threadKey} failed user=${userId}: ${raw}`);
      return { status: "failed", model: reportedModel };
    } finally {
      if (startedDeadline) deadline.cancel();
      unwatchApprovals();
      if (slackProxy) {
        await slackProxy.close().catch((err: unknown) => {
          log(`could not close the Slack account proxy for ${threadKey}: ${publicErrorText(err)}`);
        });
      }
      if (this.deps.knowledge) {
        await clearKnowledgeSnapshot({
          uid,
          runId: knowledgeRunId,
          stateDir: agent.stateDir,
        }).catch((err: unknown) => {
          log(`could not clean knowledge snapshot for ${threadKey}: ${publicErrorText(err)}`);
        });
      }
    }
  }
}
