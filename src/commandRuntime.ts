/**
 * Runtime for text/bang commands and App Home publishing.
 *
 * All identity comes from the Slack event/action (`body.user.id` or the event's
 * user id) supplied by index.ts; command arguments and button values are never
 * trusted for identity. Slack mutations are re-checked server-side (channel
 * membership via SlackAccessLookup, admin/owner via users.info).
 */

import path from "node:path";

import type { types } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";

import { publicErrorText } from "./agent.js";
import type { ApprovalRegistry } from "./approvals.js";
import {
  BudgetStore,
  type BudgetSnapshot,
  channelBudgetScope,
  formatBudgetStatus,
  userBudgetScope,
} from "./budget.js";
import { ChannelConfigStore } from "./channelConfig.js";
import {
  CFG_BUDGET_BLOCK,
  CFG_INSTRUCTIONS_BLOCK,
  CFG_PARTICIPATION_BLOCK,
  CONFIGURE_ACTION_ID,
  ConfigureFormValues,
  isWorkspaceAdmin,
  parseBudgetInput,
  parseConfigureSubmit,
  requiresAdminChange,
  configureModal,
} from "./channelPolicy.js";
import {
  CHANNEL_INSTRUCTIONS_MAX_CHARS,
  channelSettingsAnnouncement,
  type InstructionsEditors,
} from "./channelConfig.js";
import type { ConnectorPermissionStore } from "./connectorPermissions.js";
import {
  CONNECTOR_NAME_BLOCK,
  CONNECTOR_URL_BLOCK,
  CONNECTOR_HEADER_NAME_BLOCK,
  CONNECTOR_HEADER_VALUE_BLOCK,
  addConnectorModal,
  connectorsCard,
  parseConnectorModal,
  type ConnectorFormValues,
} from "./connectorViews.js";
import {
  ConnectorError,
  type ConnectorStore,
  type ConnectorSummary,
} from "./connectors.js";
import {
  type CredentialKind,
  type CredentialType,
  classifyToken,
  describeAllowedCredentialTypes,
  disallowedCredentialMessage,
  isCredentialTypeAllowed,
} from "./credentials.js";
import {
  effortRejectionText,
  isEffortLevel,
  parseEffort,
  type EffortLevel,
} from "./effort.js";
import {
  MAX_KNOWLEDGE_FILE_BYTES,
  KnowledgeError,
  type KnowledgeStore,
  knowledgeListText,
} from "./knowledge.js";
import { idResolutionMessage, resolveId } from "./idRef.js";
import { type RunRegistry, type StatusSetter } from "./live.js";
import {
  MemoryError,
  MemoryStore,
  channelScope,
  personalScope,
  workspaceScope,
} from "./memory.js";
import { checkChannelMemoryAccess } from "./memoryTools.js";
import {
  matchAllowedModel,
  modelCurrentText,
  modelDisplayName,
  modelPickerBlocks,
  modelRejectionMessage,
  modelResetText,
  modelSavedText,
  modelSetText,
  normalizeModel,
  resolveModel,
  type ModelPolicy,
} from "./models.js";
import { isParticipationMode } from "./channelConfig.js";
import type { PrefsStore } from "./prefs.js";
import type { ReplyRegistry } from "./replyRegistry.js";
import type { RunPromptArgs, RunPromptResult, RunService } from "./runService.js";
import type { ScheduleStore } from "./schedules.js";
import { SlackAccessLookup } from "./slackApi.js";
import {
  type SlackAccountState,
  type SlackConnectLink,
  slackCommandReply,
  slackConnectMessage,
  slackDisconnectMessage,
  slackStatusLine,
} from "./slackConnect.js";
import type { SlackDisconnectResult } from "./slackRevocations.js";
import type { SlackTokenStatus } from "./slackUserTokens.js";
import { listBundledSkills, listUserSkills, skillsListText } from "./skills.js";
import {
  canSeeWorkspaceStats,
  costFor,
  footerSavedText,
  isFooterMode,
  parseFooterPreference,
  statsCardBlocks,
  workspaceStatsBlocks,
  type FooterMode,
  type ShowCostMode,
  type StatsRow,
} from "./stats.js";
import type { SessionStore, UserStore } from "./store.js";
import { isSafeSlackId } from "./store.js";
import { sessionKey } from "./store.js";
import { callWithRetry } from "./slackApi.js";
import { neutraliseMentions, truncateText } from "./slackText.js";
import type { UsageStore, UsageRange, UsageTotals } from "./usage.js";
import { downloadSlackFile, formatBytes, type SlackFileLike } from "./uploads.js";
import type { UidStore } from "./uids.js";
import {
  homeView,
  maskCredential,
  type HomeCredential,
  type HomeUsage,
} from "./home.js";

export interface CommandRuntimeDeps {
  client: WebClient;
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
  budget?: BudgetStore | undefined;
  channels?: ChannelConfigStore | undefined;
  connectors?: ConnectorStore | undefined;
  connectorPermissions?: ConnectorPermissionStore | undefined;
  knowledge?: KnowledgeStore | undefined;
  replies?: ReplyRegistry | undefined;
  modelPolicy: ModelPolicy;
  /** Who may change a channel's instructions (default "admins"). */
  channelInstructionsEditors?: InstructionsEditors | undefined;
  allowedUsers: Set<string>;
  allowedCredentialTypes: Set<CredentialType>;
  adminUsers: Set<string>;
  statsFooterMode: FooterMode;
  showCostMode: ShowCostMode;
  slackBotToken: string;
  workspacesDir: string;
  log: (message: string) => void;
  botIdentity: () => { userId: string; teamId: string; enterpriseId: string };
  schedulerRefresh: () => void;
  enqueueRun: (args: RunPromptArgs) => Promise<RunPromptResult>;
  /** Drops queued (not yet started) runs for one thread key. */
  cancelQueuedRuns?: ((key: string) => number) | undefined;
  runService?: Pick<RunService, "runPrompt"> | undefined;
  /** The user's own Slack account for Slack's hosted MCP tools. */
  slack?: SlackAccountDeps | undefined;
}

/** Wiring for `!slack` and the Home section, owned by index.ts. */
export interface SlackAccountDeps {
  /** False when the operator did not configure the OAuth settings. */
  enabled: boolean;
  status(userId: string): Promise<SlackTokenStatus>;
  /** Issue a single-use state and return the authorization URL, or the reason. */
  createConnectUrl(userId: string): Promise<SlackConnectLink>;
  disconnect(userId: string): Promise<SlackDisconnectResult>;
}

export interface CommandContext {
  channel: string;
  threadTs: string;
  triggerTs: string;
  userId: string;
  channelType: string;
  isDm: boolean;
  teamId: string;
  files: SlackFileLike[];
}

export interface CommandResult {
  status: "done" | "started" | "ignored";
}

export class CommandRuntime {
  constructor(private readonly deps: CommandRuntimeDeps) {}

  // -- messaging ------------------------------------------------------------

  async replyEphemeral(args: {
    channel: string;
    threadTs: string;
    userId: string;
    text: string;
    blocks?: types.KnownBlock[];
  }): Promise<void> {
    try {
      await this.deps.client.chat.postEphemeral({
        channel: args.channel,
        user: args.userId,
        thread_ts: args.threadTs,
        text: args.text,
        ...(args.blocks ? { blocks: args.blocks } : {}),
      });
    } catch (err) {
      this.deps.log(
        `could not post an ephemeral reply in ${args.channel}:${args.threadTs}: ${publicErrorText(err)}`,
      );
    }
  }

  private async guard(args: {
    channel: string;
    threadTs: string;
    userId: string;
  }): Promise<boolean> {
    if (this.deps.allowedUsers.size > 0 && !this.deps.allowedUsers.has(args.userId)) {
      await this.replyEphemeral({
        ...args,
        text: "Sorry — this bot is limited to an approved list of users. Ask an admin to add your Slack user ID.",
      });
      return false;
    }
    return isSafeSlackId(args.userId);
  }

  async stopInThread(channel: string, threadTs: string, userId: string): Promise<void> {
    // A queued run in the same thread is removed as well as the running one.
    this.deps.cancelQueuedRuns?.(`${channel}:${threadTs}`);
    const outcome = this.deps.runs.stopByThread(channel, threadTs, userId);
    if (outcome === "stopped") {
      await this.deps.client.chat
        .postMessage({
          channel,
          thread_ts: threadTs,
          text: ":octagonal_sign: Stopping this run…",
        })
        .catch(() => undefined);
      this.deps.log(`stop requested by user=${userId} in ${channel}:${threadTs}`);
    }
  }

  // -- App Home -------------------------------------------------------------

  private async homeCredential(userId: string): Promise<HomeCredential> {
    const read = await this.deps.users.readCredential(userId);
    if (read.state === "missing") return { state: "not_connected" };
    if (read.state === "unreadable") return { state: "unavailable" };
    const kind = classifyToken(read.token);
    if (kind === null) return { state: "unavailable" };
    const masked = maskCredential(read.token);
    if (!isCredentialTypeAllowed(kind, this.deps.allowedCredentialTypes)) {
      return { state: "disallowed", kind, masked };
    }
    return { state: "connected", kind, masked, savedAt: read.savedAt };
  }

  private credentialKindOf(credential: HomeCredential): CredentialKind | null {
    if (credential.state === "connected" || credential.state === "disallowed") {
      return credential.kind;
    }
    return null;
  }

  private statsRows(
    kind: CredentialKind | null,
    totalsFor: (range: UsageRange) => UsageTotals,
  ): StatsRow[] {
    const row = (label: string, range: UsageRange): StatsRow => {
      const totals = totalsFor(range);
      return { label, totals, costUsd: costFor(totals, this.deps.showCostMode, kind) };
    };
    return [row("Today", "today"), row("Last 7 days", "week"), row("All time", "all")];
  }

  async publishHome(userId: string): Promise<void> {
    if (!isSafeSlackId(userId)) return;
    const { client, users, sessions, prefs, usage, memory, schedules } = this.deps;
    try {
      const credential = await this.homeCredential(userId);
      const savedModel = prefs.getModel(userId);
      const resolution = resolveModel({ preference: savedModel, policy: this.deps.modelPolicy });
      const savedFooter = prefs.getFooter(userId);
      const savedEffort = prefs.getEffort(userId);

      const stats: HomeUsage = {
        rows: this.statsRows(this.credentialKindOf(credential), (range) =>
          usage.totalsFor(userId, range),
        ),
        topModel: usage.topModel(userId),
        daily: usage.dailyOutputTokens(userId),
        footer: savedFooter ?? this.deps.statsFooterMode,
        usingDefault: savedFooter === null,
      };

      let connectors: ConnectorSummary[] | undefined;
      if (this.deps.connectors) {
        try {
          connectors = await this.deps.connectors.list(userId);
        } catch (err) {
          this.deps.log(`could not list connectors for Home user=${userId}: ${publicErrorText(err)}`);
          connectors = [];
        }
      }

      let personalMemory: { personal: Awaited<ReturnType<MemoryStore["list"]>>["entries"]; unreadable: number } = {
        personal: [],
        unreadable: 0,
      };
      try {
        const listed = await memory.list(personalScope(userId));
        personalMemory = { personal: listed.entries, unreadable: listed.unreadable };
      } catch (err) {
        this.deps.log(`could not read memory for Home user=${userId}: ${publicErrorText(err)}`);
      }
      let userSchedules: Awaited<ReturnType<ScheduleStore["listForUser"]>> = [];
      try {
        userSchedules = await schedules.listForUser(userId);
      } catch (err) {
        this.deps.log(`could not read schedules for Home user=${userId}: ${publicErrorText(err)}`);
      }

      let slack: SlackAccountState | undefined;
      if (this.deps.slack) {
        try {
          slack = {
            enabled: this.deps.slack.enabled,
            status: await this.deps.slack.status(userId),
          };
        } catch (err) {
          this.deps.log(`could not read the Slack account for Home user=${userId}: ${publicErrorText(err)}`);
          slack = undefined;
        }
      }

      const blocks = homeView({
        userId,
        credential,
        model: {
          current: resolution.ok ? resolution.model : this.deps.modelPolicy.defaultModel,
          usingDefault: savedModel === null,
          policy: this.deps.modelPolicy,
        },
        sessions: sessions.countForUser(userId),
        allowed: this.deps.allowedCredentialTypes,
        usage: stats,
        memory: personalMemory,
        schedules: userSchedules,
        effort: { current: savedEffort, usingDefault: savedEffort === null },
        ...(connectors ? { connectors } : {}),
        ...(slack ? { slack } : {}),
      });

      await client.views.publish({
        user_id: userId,
        view: { type: "home", blocks },
      });
    } catch (err) {
      this.deps.log(`could not publish App Home for user=${userId}: ${publicErrorText(err)}`);
    }
  }

  // -- bang command router --------------------------------------------------

  async runBangCommand(
    command: Exclude<import("./commands.js").BangCommand, { kind: "model" }> | import("./commands.js").BangCommand,
    context: CommandContext,
  ): Promise<CommandResult> {
    switch (command.kind) {
      case "help":
        await this.replyEphemeral({ ...context, text: (await import("./commandViews.js")).HELP_TEXT });
        return { status: "done" };
      case "stop":
        await this.stopInThread(context.channel, context.threadTs, context.userId);
        return { status: "done" };
      case "model":
        await this.modelCommand(context, command.argument);
        return { status: "done" };
      case "effort":
        await this.effortCommand(context, command.argument);
        return { status: "done" };
      case "stats":
        await this.statsCommand(context, command.argument);
        return { status: "done" };
      case "memory":
        await this.memoryCommand(context, command.argument);
        return { status: "done" };
      case "tasks":
        await this.tasksCommand(context, command.argument);
        return { status: "done" };
      case "configure":
        await this.configureCommand(context);
        return { status: "done" };
      case "mute":
        await this.muteCommand(context, true);
        return { status: "done" };
      case "unmute":
        await this.muteCommand(context, false);
        return { status: "done" };
      case "connectors":
        await this.connectorsCommand(context, command.argument);
        return { status: "done" };
      case "slack":
        await this.slackCommand(context, command.argument);
        return { status: "done" };
      case "skills":
        await this.skillsCommand(context);
        return { status: "done" };
      case "knowledge":
        await this.knowledgeCommand(context, command.argument);
        return { status: "done" };
      case "research":
        return this.researchCommand(context, command.argument);
      case "status":
        await this.statusCommand(context);
        return { status: "done" };
      case "restart":
        await this.restartCommand(context);
        return { status: "done" };
      case "fork":
        return this.forkCommand(context, command.argument);
      case "budget":
        await this.budgetCommand(context, command.argument);
        return { status: "done" };
      case "facts":
        await this.factsCommand(context, command.argument);
        return { status: "done" };
    }
  }

  // -- workspace facts ------------------------------------------------------

  /**
   * `!facts` lists the workspace facts (anyone allowed to use the bot);
   * `add`, `remove` and `clear` are limited to ADMIN_SLACK_USER_IDS. With no
   * admins configured, nobody can change them.
   */
  private async factsCommand(context: CommandContext, argument: string): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    const reply = (text: string, blocks?: types.KnownBlock[]): Promise<void> =>
      this.replyEphemeral({ channel, threadTs, userId, text, ...(blocks ? { blocks } : {}) });
    const isAdmin = this.deps.adminUsers.has(userId);
    const scope = workspaceScope();
    const trimmed = argument.trim();

    if (trimmed === "" || /^list$/i.test(trimmed)) {
      const list = await this.deps.memory.list(scope).catch((err: unknown) => {
        this.deps.log(`could not list workspace facts: ${publicErrorText(err)}`);
        return { entries: [], unreadable: 0 };
      });
      const { factsListBlocks } = await import("./commandViews.js");
      const view = factsListBlocks({ list, isAdmin });
      await reply(view.text, view.blocks);
      return;
    }

    const add = /^add(?:\s+([\s\S]*))?$/i.exec(trimmed);
    const remove = /^(?:remove|forget|delete)(?:\s+(\S+))?$/i.exec(trimmed);
    const clear = /^clear(?:\s+(confirm))?$/i.exec(trimmed);
    if (!add && !remove && !clear) {
      await reply(
        "Usage: `workspace fact: <text>` to add one, `!facts` to list them, `!facts remove <id>`, `!facts clear`.",
      );
      return;
    }

    if (!isAdmin) {
      await reply(
        this.deps.adminUsers.size === 0
          ? "Workspace facts can only be changed by bot admins, and none are set up. The bot's operator can add Slack user IDs to `ADMIN_SLACK_USER_IDS`."
          : "Only bot admins can change workspace facts. `!facts` shows the current ones.",
      );
      return;
    }

    if (add) {
      const text = (add[1] ?? "").trim();
      if (text.length === 0) {
        await reply("Write the fact after the colon, e.g. `workspace fact: our standup is at 10:00 SGT`.");
        return;
      }
      try {
        const result = await this.deps.memory.add(scope, text, userId);
        this.deps.log(
          `workspace fact ${result.duplicate ? "already saved" : "added"} by user=${userId} id=${result.entry.id}`,
        );
        await reply(
          result.duplicate
            ? `That fact is already saved (\`${result.entry.id.slice(0, 8)}\`).`
            : `:white_check_mark: Workspace fact saved (\`${result.entry.id.slice(0, 8)}\`). Claude will see it in every conversation from the next message on.`,
        );
      } catch (err) {
        if (err instanceof MemoryError) {
          await reply(err.message.replace(/memory note/g, "workspace fact"));
          return;
        }
        this.deps.log(`could not save a workspace fact: ${publicErrorText(err)}`);
        await reply("Sorry, I couldn't save that fact. Please try again.");
      }
      return;
    }

    if (remove) {
      const typed = remove[1];
      if (!typed) {
        await reply("Say which one: `!facts remove <id>` (ids are shown by `!facts`).");
        return;
      }
      const list = await this.deps.memory.list(scope).catch(() => ({ entries: [], unreadable: 0 }));
      const hit = resolveId(typed, list.entries.map((entry) => entry.id));
      if (!hit.ok) {
        await reply(idResolutionMessage(hit, "workspace fact"));
        return;
      }
      const removed = await this.deps.memory.remove(scope, hit.id).catch(() => false);
      if (removed) this.deps.log(`workspace fact removed by user=${userId} id=${hit.id}`);
      await reply(removed ? ":wastebasket: Workspace fact removed." : "That fact was already gone.");
      return;
    }

    if (clear) {
      const count = this.deps.memory.count(scope);
      if (count === 0) {
        await reply("There are no workspace facts to clear.");
        return;
      }
      if (!clear[1]) {
        await reply(
          `This deletes all ${count} workspace fact(s) for everyone. Send \`!facts clear confirm\` to do it.`,
        );
        return;
      }
      const removed = await this.deps.memory.clear(scope);
      this.deps.log(`workspace facts cleared by user=${userId} (${removed})`);
      await reply(`:wastebasket: Removed ${removed} workspace fact(s).`);
    }
  }

  // -- existing commands ----------------------------------------------------

  private async modelCommand(context: CommandContext, argument: string): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    const saved = this.deps.prefs.getModel(userId);
    if (argument.length === 0) {
      const resolution = resolveModel({ preference: saved, policy: this.deps.modelPolicy });
      const current = resolution.ok ? resolution.model : this.deps.modelPolicy.defaultModel;
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: modelCurrentText({
          current,
          usingDefault: saved === null,
          policy: this.deps.modelPolicy,
        }),
        blocks: modelPickerBlocks(current, this.deps.modelPolicy),
      });
      return;
    }
    if (argument.trim().toLowerCase() === "default") {
      await this.deps.prefs.clearModel(userId).catch((err: unknown) => {
        this.deps.log(`could not clear model preference for user=${userId}: ${publicErrorText(err)}`);
      });
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: modelResetText(this.deps.modelPolicy),
      });
      await this.publishHome(userId);
      return;
    }
    const resolution = resolveModel({ flag: argument, policy: this.deps.modelPolicy });
    if (!resolution.ok) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: modelRejectionMessage(argument, this.deps.modelPolicy, "bang"),
      });
      return;
    }
    try {
      await this.deps.prefs.setModel(userId, resolution.model);
    } catch (err) {
      this.deps.log(`could not save model preference for user=${userId}: ${publicErrorText(err)}`);
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: ":warning: I couldn't save that. Please try `!model` again.",
      });
      return;
    }
    await this.replyEphemeral({
      channel,
      threadTs,
      userId,
      text: modelSetText(resolution.model, this.deps.modelPolicy),
    });
    this.deps.log(`model preference saved for user=${userId} model=${resolution.model}`);
    await this.publishHome(userId);
  }

  async setModelFromSelection(userId: string, selected: string): Promise<{ ok: boolean; text: string }> {
    if (!isSafeSlackId(userId)) return { ok: false, text: "" };
    const resolution = resolveModel({ flag: selected, policy: this.deps.modelPolicy });
    if (!resolution.ok) {
      return {
        ok: false,
        text: modelRejectionMessage(selected, this.deps.modelPolicy, "command"),
      };
    }
    try {
      await this.deps.prefs.setModel(userId, resolution.model);
    } catch (err) {
      this.deps.log(`could not save model preference for user=${userId}: ${publicErrorText(err)}`);
      return { ok: false, text: ":warning: I couldn't save that. Please try again." };
    }
    this.deps.log(`model preference saved for user=${userId} model=${resolution.model}`);
    return { ok: true, text: modelSavedText(resolution.model, this.deps.modelPolicy) };
  }

  async setFooterFromSelection(userId: string, selected: string): Promise<boolean> {
    if (!isSafeSlackId(userId) || !isFooterMode(selected)) return false;
    try {
      await this.deps.prefs.setFooter(userId, selected);
      return true;
    } catch (err) {
      this.deps.log(`could not save footer preference for user=${userId}: ${publicErrorText(err)}`);
      return false;
    }
  }

  // -- !effort --------------------------------------------------------------

  private async effortCommand(context: CommandContext, argument: string): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    const saved = this.deps.prefs.getEffort(userId);
    if (argument.length === 0) {
      const { effortCurrentText, effortPickerBlocks } = await import("./commandViews.js");
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: effortCurrentText({ current: saved, usingDefault: saved === null }),
        blocks: effortPickerBlocks(saved),
      });
      return;
    }
    const parsed = parseEffort(argument);
    if (parsed === null) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: effortRejectionText(argument),
      });
      return;
    }
    try {
      if (parsed === "default") {
        await this.deps.prefs.clearEffort(userId);
      } else {
        await this.deps.prefs.setEffort(userId, parsed);
      }
    } catch (err) {
      this.deps.log(`could not save effort preference for user=${userId}: ${publicErrorText(err)}`);
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: ":warning: I couldn't save that. Please try `!effort` again.",
      });
      return;
    }
    const { effortSavedText } = await import("./commandViews.js");
    await this.replyEphemeral({
      channel,
      threadTs,
      userId,
      text: effortSavedText(parsed === "default" ? null : parsed),
    });
    this.deps.log(`effort preference saved for user=${userId} effort=${parsed}`);
    await this.publishHome(userId);
  }

  async setEffortFromSelection(
    userId: string,
    selected: string,
    respond?: (message: Record<string, unknown>) => Promise<unknown>,
  ): Promise<void> {
    if (!isSafeSlackId(userId)) return;
    const parsed = parseEffort(selected);
    if (parsed === null) {
      await respond?.({
        response_type: "ephemeral",
        replace_original: true,
        text: effortRejectionText(selected),
      }).catch(() => undefined);
      return;
    }
    try {
      if (parsed === "default") await this.deps.prefs.clearEffort(userId);
      else await this.deps.prefs.setEffort(userId, parsed);
    } catch (err) {
      this.deps.log(`could not save effort preference for user=${userId}: ${publicErrorText(err)}`);
    }
    const { effortSavedText } = await import("./commandViews.js");
    await respond?.({
      response_type: "ephemeral",
      replace_original: true,
      text: effortSavedText(parsed === "default" ? null : parsed),
    }).catch(() => undefined);
    await this.publishHome(userId);
  }

  // -- !stats ---------------------------------------------------------------

  private async statsCommand(context: CommandContext, argument: string): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    const preference = parseFooterPreference(argument);
    if (preference !== null) {
      try {
        await this.deps.prefs.setFooter(userId, preference);
      } catch (err) {
        this.deps.log(`could not save footer preference for user=${userId}: ${publicErrorText(err)}`);
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: ":warning: I couldn't save that. Please try `!stats` again.",
        });
        return;
      }
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: footerSavedText(preference),
      });
      await this.publishHome(userId);
      return;
    }
    if (argument.trim().toLowerCase() === "all") {
      if (!canSeeWorkspaceStats(userId, this.deps.adminUsers)) {
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: "Not allowed: workspace-wide usage is limited to admins.",
        });
        return;
      }
      const credential = await this.homeCredential(userId);
      const blocks = workspaceStatsBlocks({
        rows: this.statsRows(this.credentialKindOf(credential), (range) =>
          this.deps.usage.workspaceTotals(range),
        ),
        users: this.deps.usage.topUsers(5),
        userCount: this.deps.usage.userCount,
      });
      await this.replyEphemeral({ channel, threadTs, userId, text: "Workspace usage", blocks });
      return;
    }
    if (argument.length > 0) {
      const extra = canSeeWorkspaceStats(userId, this.deps.adminUsers)
        ? ", `!stats all` shows the whole workspace"
        : "";
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: `\`!stats\` shows your usage, \`!stats on|off|full\` sets the footer${extra}.`,
      });
      return;
    }
    const credential = await this.homeCredential(userId);
    const blocks = statsCardBlocks({
      rows: this.statsRows(this.credentialKindOf(credential), (range) =>
        this.deps.usage.totalsFor(userId, range),
      ),
      topModel: this.deps.usage.topModel(userId),
      spark: this.deps.usage.dailyOutputTokens(userId),
    });
    await this.replyEphemeral({
      channel,
      threadTs,
      userId,
      text: "Your Claude usage",
      blocks,
    });
  }

  // -- !memory --------------------------------------------------------------

  private async commandMemoryAccess(
    channel: string,
    userId: string,
    channelType: string,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const identity = this.deps.botIdentity();
    const access = new SlackAccessLookup(this.deps.client, {
      teamId: identity.teamId,
      enterpriseId: identity.enterpriseId,
    });
    return checkChannelMemoryAccess(
      { userId, channel, channelType, signal: new AbortController().signal },
      access,
    );
  }

  private async memoryCommand(context: CommandContext, argument: string): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    const trimmed = argument.trim();
    const direct = context.isDm || channel.startsWith("D");
    const personal = await this.deps.memory.list(personalScope(userId)).catch((err: unknown) => {
      this.deps.log(`could not list personal memory for user=${userId}: ${publicErrorText(err)}`);
      return { entries: [], unreadable: 0 };
    });
    const { memoryListBlocks, clearMemoryBlocks } = await import("./commandViews.js");

    if (trimmed === "" || /^personal$/i.test(trimmed) || /^channel$/i.test(trimmed)) {
      const wantChannel = /^channel$/i.test(trimmed);
      let channelList: typeof personal | undefined;
      if (!direct) {
        const decision = await this.commandMemoryAccess(channel, userId, context.channelType);
        if (decision.allowed) {
          channelList = await this.deps.memory.list(channelScope(channel)).catch(() => {
            return { entries: [], unreadable: 0 };
          });
        } else if (wantChannel) {
          await this.replyEphemeral({
            channel,
            threadTs,
            userId,
            text: decision.reason ?? "Channel notes are not available here.",
          });
          return;
        }
      } else if (wantChannel) {
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: "Channel notes are only available in shared channels, not in a 1:1 DM.",
        });
        return;
      }
      const view = memoryListBlocks({
        personal,
        ...(channelList === undefined ? {} : { channel: channelList }),
      });
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: view.text,
        blocks: view.blocks,
      });
      return;
    }
    const forget = /^forget\s+([A-Za-z0-9_-]{1,64})$/i.exec(trimmed);
    if (forget) {
      const typed = forget[1] as string;
      // Only an exact id or an unambiguous prefix of at least 6 characters can
      // delete a note; a two-character prefix must never destroy data.
      const personalList = await this.deps.memory
        .list(personalScope(userId))
        .catch(() => ({ entries: [], unreadable: 0 }));
      const personalHit = resolveId(
        typed,
        personalList.entries.map((entry) => entry.id),
      );
      let resolvedId: string | null = personalHit.ok ? personalHit.id : null;
      let scope = "personal";
      let denial: string | null = null;
      let missMessage = idResolutionMessage(
        personalHit.ok ? { ok: false, reason: "not-found", matches: 0 } : personalHit,
        "personal note",
      );

      if (resolvedId === null && !direct) {
        const decision = await this.commandMemoryAccess(channel, userId, context.channelType);
        if (decision.allowed) {
          const channelList = await this.deps.memory
            .list(channelScope(channel))
            .catch(() => ({ entries: [], unreadable: 0 }));
          const channelHit = resolveId(
            typed,
            channelList.entries.map((entry) => entry.id),
          );
          if (channelHit.ok) {
            const entry = await this.deps.memory
              .get(channelScope(channel), channelHit.id)
              .catch(() => null);
            if (entry !== null && entry.createdBy !== userId) {
              const identity = this.deps.botIdentity();
              const access = new SlackAccessLookup(this.deps.client, {
                teamId: identity.teamId,
                enterpriseId: identity.enterpriseId,
              });
              const admin =
                (await access.isWorkspaceAdmin(userId).catch(() => null)) === true;
              if (!admin) {
                denial = "Only the author of a channel note or a workspace admin can delete it.";
              }
            }
            resolvedId = channelHit.id;
            scope = "channel";
          } else {
            missMessage = idResolutionMessage(channelHit, "note");
          }
        }
      }

      let removed = false;
      if (resolvedId !== null && denial === null) {
        removed = await this.deps.memory
          .remove(
            scope === "channel" ? channelScope(channel) : personalScope(userId),
            resolvedId,
          )
          .catch(() => false);
      }
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text:
          denial !== null
            ? denial
            : removed
              ? `:wastebasket: Forgot ${scope} note \`${resolvedId}\`.`
              : missMessage,
      });
      return;
    }
    if (/^clear$/i.test(trimmed)) {
      let channelAllowed = false;
      if (!direct) {
        channelAllowed = (
          await this.commandMemoryAccess(channel, userId, context.channelType)
        ).allowed;
      }
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: "Clear saved notes?",
        blocks: clearMemoryBlocks({ channelAllowed }),
      });
      return;
    }
    await this.replyEphemeral({
      channel,
      threadTs,
      userId,
      text: "`!memory` lists your notes, `!memory channel` lists this channel's notes, `!memory forget <id>` removes one, `!memory clear` clears them (with confirmation).",
    });
  }

  // -- !tasks ---------------------------------------------------------------

  private async tasksCommand(context: CommandContext, argument: string): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    const trimmed = argument.trim();
    const { tasksListText } = await import("./commandViews.js");
    if (trimmed.length === 0) {
      try {
        const list = await this.deps.schedules.listForUser(userId);
        await this.replyEphemeral({ channel, threadTs, userId, text: tasksListText(list) });
      } catch (err) {
        this.deps.log(`could not list schedules for user=${userId}: ${publicErrorText(err)}`);
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: ":warning: I couldn't read your scheduled tasks.",
        });
      }
      return;
    }
    const match = /^(pause|resume|delete)\s+([A-Za-z0-9_-]{1,64})$/i.exec(trimmed);
    if (!match) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: "Use `!tasks`, `!tasks pause <id>`, `!tasks resume <id>` or `!tasks delete <id>`.",
      });
      return;
    }
    const verb = (match[1] as string).toLowerCase() as "pause" | "resume" | "delete";
    const typed = match[2] as string;
    try {
      // Ids are UUIDs; require the exact id or an unambiguous prefix of at
      // least 6 characters so a short value cannot hit the wrong task.
      const tasks = await this.deps.schedules.listForUser(userId);
      const resolved = resolveId(
        typed,
        tasks.map((task) => task.id),
      );
      if (!resolved.ok) {
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: idResolutionMessage(resolved, "scheduled task"),
        });
        return;
      }
      const id = resolved.id;
      if (verb === "pause") await this.deps.schedules.pause(id, userId);
      else if (verb === "resume") await this.deps.schedules.resume(id, userId);
      else await this.deps.schedules.delete(id, userId);
      this.deps.schedulerRefresh();
      this.deps.log(`schedule ${verb} for user=${userId} id=${id}`);
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text:
          verb === "pause"
            ? `:pause_button: Paused scheduled task \`${id}\`.`
            : verb === "resume"
              ? `:arrow_forward: Resumed scheduled task \`${id}\`.`
              : `:wastebasket: Deleted scheduled task \`${id}\`.`,
      });
      await this.publishHome(userId);
    } catch (err) {
      const message = err instanceof Error ? err.message : "That failed.";
      await this.replyEphemeral({ channel, threadTs, userId, text: `:warning: ${message}` });
    }
  }

  // -- !budget --------------------------------------------------------------

  private async budgetCommand(context: CommandContext, argument: string): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    const budget = this.deps.budget;
    if (!budget) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: ":warning: Budgets aren't available in this deployment.",
      });
      return;
    }
    const trimmed = argument.trim();
    try {
      if (trimmed.length > 0 && /^(off|clear|none|default)$/i.test(trimmed)) {
        const snapshot = await budget.setLimit(userBudgetScope(userId), null);
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: `:white_check_mark: Personal monthly budget cleared. ${formatBudgetStatus(snapshot)}`,
        });
        return;
      }
      if (trimmed.length > 0) {
        const match = /^\$?(\d+(?:\.\d+)?)$/.exec(trimmed);
        if (!match) {
          await this.replyEphemeral({
            channel,
            threadTs,
            userId,
            text: "Use `!budget <usd>` (for example `!budget 20`), `!budget off`, or just `!budget` to see your budgets.",
          });
          return;
        }
        const limit = Number(match[1]);
        if (!Number.isFinite(limit) || limit < 0) {
          await this.replyEphemeral({
            channel,
            threadTs,
            userId,
            text: "A budget must be a non-negative USD amount.",
          });
          return;
        }
        const snapshot = await budget.setLimit(userBudgetScope(userId), limit);
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: `:white_check_mark: Saved your personal monthly limit.\n${formatBudgetStatus(snapshot)}`,
        });
        return;
      }
      const lines: string[] = [];
      const personal = await budget.snapshot(userBudgetScope(userId));
      lines.push(`*Personal budget*\n${formatBudgetStatus(personal)}`);
      if (!context.isDm && !channel.startsWith("D") && this.deps.channels) {
        try {
          const settings = await this.deps.channels.get(channel);
          if (settings.monthlyBudgetUsd !== null) {
            const snap = await budget.snapshot(channelBudgetScope(channel), {
              limitUsd: settings.monthlyBudgetUsd,
            });
            lines.push(`*This channel's budget*\n${formatBudgetStatus(snap)}`);
          } else {
            lines.push("This channel has no monthly budget configured.");
          }
        } catch {
          /* ignore channel budget display */
        }
      }
      lines.push(
        "Subscription-login spend is shown as a notional estimate, not billed money. Set a personal limit with `!budget <usd>` or `!budget off`; channel budgets are set in `!configure`.",
      );
      await this.replyEphemeral({ channel, threadTs, userId, text: lines.join("\n\n") });
    } catch (err) {
      this.deps.log(`budget command failed for user=${userId}: ${publicErrorText(err)}`);
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: ":warning: I couldn't update the budget right now.",
      });
    }
  }

  // -- channel access helpers ----------------------------------------------

  private async channelMemberAllowed(context: {
    channel: string;
    userId: string;
    channelType?: string;
  }): Promise<{ allowed: boolean; reason?: string }> {
    if (context.channel.startsWith("D")) {
      return { allowed: false, reason: "This works in a shared channel, not in a 1:1 DM." };
    }
    return this.commandMemoryAccess(
      context.channel,
      context.userId,
      context.channelType ?? "channel",
    );
  }

  async isWorkspaceAdminUser(userId: string): Promise<boolean> {
    if (!isSafeSlackId(userId)) return false;
    try {
      const response = await callWithRetry(() => this.deps.client.users.info({ user: userId }));
      const user = (response as { user?: Record<string, unknown> }).user;
      if (!user) return false;
      return isWorkspaceAdmin(user);
    } catch {
      return false;
    }
  }

  // -- !configure -----------------------------------------------------------

  private async configureCommand(context: CommandContext): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    if (!this.deps.channels) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: ":warning: Channel settings aren't available in this deployment.",
      });
      return;
    }
    const access = await this.channelMemberAllowed({
      channel,
      userId,
      channelType: context.channelType,
    });
    if (!access.allowed) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: access.reason ?? "Only non-guest channel members can configure this channel.",
      });
      return;
    }
    const card: types.KnownBlock[] = [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text:
            "*Channel settings* for this channel.\n" +
            "Non-guest members can change instructions, default model/effort, participation and (admins only) the monthly budget.",
        },
      },
      {
        type: "actions",
        elements: [
          {
            type: "button",
            action_id: CONFIGURE_ACTION_ID,
            style: "primary",
            text: { type: "plain_text", text: "Open channel settings" },
            value: channel,
          },
        ],
      },
    ];
    await this.replyEphemeral({
      channel,
      threadTs,
      userId,
      text: "Channel settings",
      blocks: card,
    });
  }

  async openConfigureModal(args: {
    userId: string;
    channel: string;
    triggerId: string;
    openClient: WebClient;
  }): Promise<{ ok: boolean; message?: string }> {
    if (!this.deps.channels) return { ok: false, message: "Channel settings are not available." };
    if (!isSafeSlackId(args.userId) || !isSafeSlackId(args.channel)) {
      return { ok: false, message: "Invalid user or channel." };
    }
    const access = await this.channelMemberAllowed({
      channel: args.channel,
      userId: args.userId,
      channelType: args.channel.startsWith("G") ? "group" : "channel",
    });
    if (!access.allowed) {
      return { ok: false, message: access.reason ?? "Only non-guest channel members can configure this channel." };
    }
    const config = await this.deps.channels.get(args.channel);
    const admin = await this.isWorkspaceAdminUser(args.userId);
    try {
      await args.openClient.views.open({
        trigger_id: args.triggerId,
        view: configureModal({
          channel: args.channel,
          config,
          policy: this.deps.modelPolicy,
          ...(admin
            ? {}
            : {
                adminsOnlyFieldsNote:
                  this.deps.channelInstructionsEditors === "admins"
                    ? "Only workspace admins/owners can change these instructions, auto participation or the monthly budget."
                    : "Only workspace admins/owners can change participation to/from auto or the monthly budget.",
              }),
        }),
      });
      return { ok: true };
    } catch (err) {
      this.deps.log(`views.open for channel settings failed: ${publicErrorText(err)}`);
      return { ok: false, message: "I couldn't open the settings dialog." };
    }
  }

  async submitConfigure(args: {
    userId: string;
    channel: string;
    values: Record<string, any>;
  }): Promise<{ ok: true; announcement: string } | { ok: false; errors: Record<string, string> }> {
    const channels = this.deps.channels;
    if (!channels) return { ok: false, errors: { [CFG_PARTICIPATION_BLOCK]: "Channel settings are unavailable." } };
    if (!isSafeSlackId(args.userId) || !isSafeSlackId(args.channel)) {
      return { ok: false, errors: { [CFG_PARTICIPATION_BLOCK]: "Invalid user or channel." } };
    }
    const access = await this.channelMemberAllowed({
      channel: args.channel,
      userId: args.userId,
      channelType: args.channel.startsWith("G") ? "group" : "channel",
    });
    if (!access.allowed) {
      return {
        ok: false,
        errors: {
          [CFG_PARTICIPATION_BLOCK]:
            access.reason ?? "Only non-guest channel members can change these settings.",
        },
      };
    }

    const form: ConfigureFormValues = parseConfigureSubmit(args.values);
    const current = await channels.get(args.channel);

    // Validate each field server-side before any write.
    let defaultModel: string | null = null;
    if (form.defaultModel !== "default") {
      const normalized = normalizeModel(form.defaultModel);
      const allowed =
        normalized && normalized !== "default"
          ? matchAllowedModel(normalized, this.deps.modelPolicy.allowed)
          : null;
      if (!allowed) {
        return {
          ok: false,
          errors: { claude_cfg_model: "That model is not allowed here." },
        };
      }
      defaultModel = allowed;
    }
    let defaultEffort: EffortLevel | null = null;
    if (form.defaultEffort !== "default") {
      if (!isEffortLevel(form.defaultEffort)) {
        return {
          ok: false,
          errors: { claude_cfg_effort: "That effort level is not valid." },
        };
      }
      defaultEffort = form.defaultEffort;
    }
    if (!isParticipationMode(form.participation)) {
      return {
        ok: false,
        errors: { [CFG_PARTICIPATION_BLOCK]: "That participation mode is not valid." },
      };
    }
    const budget = parseBudgetInput(form.budgetRaw);
    if (!budget.ok) {
      return {
        ok: false,
        errors: { [CFG_BUDGET_BLOCK]: "Enter a non-negative USD amount, or leave blank." },
      };
    }

    const next = {
      participation: form.participation,
      monthlyBudgetUsd: budget.value,
    };
    const instructionsChanged =
      (form.instructions !== null && form.instructions !== current.instructions) ||
      (form.instructions === null && current.instructions.length > 0);
    // Instructions reach every member's run in this channel, so by default only
    // an admin can change them (CHANNEL_INSTRUCTIONS_EDITORS=admins).
    const instructionsNeedAdmin =
      instructionsChanged &&
      (this.deps.channelInstructionsEditors ?? "admins") === "admins";
    if (requiresAdminChange(current, next) || instructionsNeedAdmin) {
      const admin = await this.isWorkspaceAdminUser(args.userId);
      if (!admin) {
        const block = instructionsNeedAdmin
          ? CFG_INSTRUCTIONS_BLOCK
          : next.monthlyBudgetUsd !== current.monthlyBudgetUsd
            ? CFG_BUDGET_BLOCK
            : CFG_PARTICIPATION_BLOCK;
        return {
          ok: false,
          errors: {
            [block]: instructionsNeedAdmin
              ? "Changing this channel's instructions requires a workspace admin or owner (CHANNEL_INSTRUCTIONS_EDITORS)."
              : "Changing participation auto or the monthly budget requires a workspace admin or owner.",
          },
        };
      }
    }
    if (
      form.instructions !== null &&
      form.instructions.length > CHANNEL_INSTRUCTIONS_MAX_CHARS
    ) {
      return {
        ok: false,
        errors: {
          [CFG_INSTRUCTIONS_BLOCK]: `Instructions are limited to ${CHANNEL_INSTRUCTIONS_MAX_CHARS} characters.`,
        },
      };
    }

    const changes: string[] = [];
    if (form.instructions !== null && form.instructions !== current.instructions) {
      changes.push("instructions");
    } else if (form.instructions === null && current.instructions.length > 0) {
      changes.push("instructions cleared");
    }
    if (defaultModel !== current.defaultModel) {
      changes.push(
        `default model → ${defaultModel ? modelDisplayName(defaultModel) : "server default"}`,
      );
    }
    if (defaultEffort !== current.defaultEffort) {
      changes.push(`default effort → ${defaultEffort ?? "default"}`);
    }
    if (form.participation !== current.participation) {
      changes.push(`participation → ${form.participation}`);
    }
    if (budget.value !== current.monthlyBudgetUsd) {
      changes.push(
        budget.value === null
          ? "monthly budget → none"
          : `monthly budget → $${budget.value.toFixed(2)}`,
      );
    }

    try {
      await channels.update(
        args.channel,
        {
          instructions: form.instructions,
          defaultModel,
          defaultEffort,
          participation: form.participation,
          monthlyBudgetUsd: budget.value,
        },
        args.userId,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "That failed.";
      return { ok: false, errors: { [CFG_PARTICIPATION_BLOCK]: message.slice(0, 300) } };
    }

    this.deps.log(`channel settings changed channel=${args.channel} user=${args.userId} fields=${changes.length}`);
    // The full instruction text is announced (plain_text, with the author) so
    // every member can see exactly what now reaches their runs.
    const announcement = channelSettingsAnnouncement({
      userId: args.userId,
      changes,
      instructions: form.instructions,
      instructionsChanged,
      maxChars: CHANNEL_INSTRUCTIONS_MAX_CHARS,
    });
    try {
      await this.deps.client.chat.postMessage({
        channel: args.channel,
        text: announcement.text,
        blocks: announcement.blocks,
      });
    } catch (err) {
      this.deps.log(`could not announce channel settings change: ${publicErrorText(err)}`);
    }
    return { ok: true, announcement: announcement.text };
  }

  // -- !mute / !unmute ------------------------------------------------------

  /**
   * Who may mute or unmute a thread: its starter, somebody whose request Claude
   * answered there, or a workspace admin/owner. The thread owner is read from
   * Slack (`conversations.replies`), never from a button value.
   */
  async mayManageThreadMute(args: {
    channel: string;
    threadTs: string;
    userId: string;
  }): Promise<boolean> {
    const replies = this.deps.replies;
    if (replies?.hasAnswerFrom(args.channel, args.threadTs, args.userId)) return true;

    const identity = this.deps.botIdentity();
    const access = new SlackAccessLookup(this.deps.client, {
      teamId: identity.teamId,
      enterpriseId: identity.enterpriseId,
    });
    if ((await access.isWorkspaceAdmin(args.userId).catch(() => null)) === true) {
      return true;
    }

    try {
      const response = (await this.deps.client.conversations.replies({
        channel: args.channel,
        ts: args.threadTs,
        limit: 1,
        inclusive: true,
      })) as { messages?: Array<{ user?: string }> };
      const starter = response.messages?.[0]?.user;
      return typeof starter === "string" && starter === args.userId;
    } catch {
      // Unknown starter fails closed for everyone except via the other rules.
      return false;
    }
  }

  private async muteCommand(context: CommandContext, mute: boolean): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    if (!this.deps.channels || context.isDm || channel.startsWith("D")) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: "Thread mutes work in shared channels, not in a 1:1 DM.",
      });
      return;
    }
    const access = await this.channelMemberAllowed({
      channel,
      userId,
      channelType: context.channelType,
    });
    if (!access.allowed) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: access.reason ?? "Only channel members can mute this thread.",
      });
      return;
    }
    if (!(await this.mayManageThreadMute({ channel, threadTs, userId }))) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text:
          "Only the person who started this thread, someone whose request Claude answered here, or a workspace admin can mute or unmute it.",
      });
      return;
    }
    try {
      if (mute) {
        await this.deps.channels.muteThread(channel, threadTs, userId);
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: ":mute: Muted this thread for 24 hours. Use `!unmute` here to unmute.",
        });
      } else {
        const changed = await this.deps.channels.unmuteThread(channel, threadTs, userId);
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: changed
            ? ":loud_sound: This thread is unmuted."
            : "This thread wasn't muted.",
        });
      }
    } catch (err) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: `:warning: ${err instanceof Error ? err.message : "That failed."}`,
      });
    }
  }

  async muteThreadFromReaction(channel: string, threadTs: string, userId: string): Promise<void> {
    if (!this.deps.channels || channel.startsWith("D")) return;
    await this.deps.channels.muteThread(channel, threadTs, userId);
    this.deps.log(`thread muted by thumbs-down from user=${userId} channel=${channel} thread=${threadTs}`);
  }

  // -- !connectors ----------------------------------------------------------

  async connectorCardFor(userId: string): Promise<{ text: string; blocks: types.KnownBlock[] }> {
    if (!this.deps.connectors) {
      return { text: "Connectors are not available.", blocks: [] };
    }
    const list = await this.deps.connectors.list(userId).catch(() => []);
    return connectorsCard({ connectors: list });
  }

  private async connectorsCommand(context: CommandContext, argument: string): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    if (!this.deps.connectors) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: ":warning: Connectors aren't available in this deployment.",
      });
      return;
    }
    const trimmed = argument.trim();
    if (trimmed.length === 0 || /^add$/i.test(trimmed)) {
      const card = await this.connectorCardFor(userId);
      await this.replyEphemeral({ channel, threadTs, userId, text: card.text, blocks: card.blocks });
      return;
    }
    const match = /^(enable|disable|remove)\s+([a-z0-9][a-z0-9-]{0,31}|[A-Za-z0-9_-]{1,64})$/i.exec(trimmed);
    if (!match) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: "Use `!connectors` to manage them, or `!connectors enable|disable|remove <name>`.",
      });
      return;
    }
    const verb = (match[1] as string).toLowerCase() as "enable" | "disable" | "remove";
    const target = match[2] as string;
    try {
      const list = await this.deps.connectors.list(userId);
      const found =
        list.find((item) => item.name === target) ?? list.find((item) => item.id === target);
      if (!found) {
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: `No connector named \`${target}\` exists for you.`,
        });
        return;
      }
      if (verb === "remove") {
        await this.deps.connectors.remove(userId, found.id);
        await this.deps.connectorPermissions?.removeServer(userId, found.name);
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: `:wastebasket: Removed connector \`${found.name}\`.`,
        });
      } else {
        await this.deps.connectors.setEnabled(userId, found.id, verb === "enable");
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text:
            verb === "enable"
              ? `:white_check_mark: Enabled connector \`${found.name}\`.`
              : `:pause_button: Disabled connector \`${found.name}\`.`,
        });
      }
      await this.publishHome(userId);
    } catch (err) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: `:warning: ${err instanceof Error ? err.message : "That failed."}`,
      });
    }
  }

  async toggleConnectorById(
    userId: string,
    connectorId: string,
    enabled?: boolean,
  ): Promise<{ ok: boolean; message: string }> {
    if (!this.deps.connectors || !isSafeSlackId(userId)) {
      return { ok: false, message: "Connector not found." };
    }
    try {
      const list = await this.deps.connectors.list(userId);
      const found = list.find((item) => item.id === connectorId);
      if (!found) return { ok: false, message: "Connector not found." };
      const nextEnabled = enabled ?? !found.enabled;
      await this.deps.connectors.setEnabled(userId, connectorId, nextEnabled);
      await this.publishHome(userId);
      return {
        ok: true,
        message: nextEnabled
          ? `:white_check_mark: Enabled connector \`${found.name}\`.`
          : `:pause_button: Disabled connector \`${found.name}\`.`,
      };
    } catch (err) {
      return {
        ok: false,
        message: `:warning: ${err instanceof Error ? err.message : "That failed."}`,
      };
    }
  }

  async removeConnectorById(
    userId: string,
    connectorId: string,
  ): Promise<{ ok: boolean; message: string }> {
    if (!this.deps.connectors || !isSafeSlackId(userId)) {
      return { ok: false, message: "Connector not found." };
    }
    try {
      const list = await this.deps.connectors.list(userId);
      const found = list.find((item) => item.id === connectorId);
      if (!found) return { ok: false, message: "Connector not found." };
      const removed = await this.deps.connectors.remove(userId, connectorId);
      if (removed) {
        await this.deps.connectorPermissions?.removeServer(userId, found.name);
      }
      await this.publishHome(userId);
      return {
        ok: true,
        message: removed
          ? `:wastebasket: Removed connector \`${found.name}\`.`
          : "Connector not found.",
      };
    } catch (err) {
      return {
        ok: false,
        message: `:warning: ${err instanceof Error ? err.message : "That failed."}`,
      };
    }
  }

  async addConnectorFromModal(
    userId: string,
    values: Record<string, any>,
  ): Promise<{ ok: true; summary: ConnectorSummary } | { ok: false; errors: Record<string, string> }> {
    if (!this.deps.connectors || !isSafeSlackId(userId)) {
      return { ok: false, errors: { [CONNECTOR_URL_BLOCK]: "Connectors are unavailable." } };
    }
    const form: ConnectorFormValues = parseConnectorModal(values);
    if (form.headerName.length > 0 !== form.headerValue.length > 0) {
      const block = form.headerName.length > 0 ? CONNECTOR_HEADER_VALUE_BLOCK : CONNECTOR_HEADER_NAME_BLOCK;
      return { ok: false, errors: { [block]: "Give both the header name and value, or neither." } };
    }
    try {
      const summary = await this.deps.connectors.add(userId, {
        name: form.name,
        transport: form.transport,
        url: form.url,
        ...(form.headerName.length > 0
          ? { authHeader: { name: form.headerName, value: form.headerValue } }
          : {}),
      });
      this.deps.log(`connector added for user=${userId} name=${summary.name}`);
      await this.publishHome(userId);
      return { ok: true, summary };
    } catch (err) {
      if (err instanceof ConnectorError) {
        const block =
          err.code === "invalid-name" ||
          err.code === "reserved-name" ||
          err.code === "duplicate-name" ||
          err.code === "limit-reached"
            ? CONNECTOR_NAME_BLOCK
            : err.code === "invalid-header"
              ? CONNECTOR_HEADER_NAME_BLOCK
              : CONNECTOR_URL_BLOCK;
        return { ok: false, errors: { [block]: err.message.slice(0, 300) } };
      }
      return {
        ok: false,
        errors: {
          [CONNECTOR_URL_BLOCK]: `Could not add connector: ${publicErrorText(err)}`,
        },
      };
    }
  }

  // -- !skills --------------------------------------------------------------

  private async skillsCommand(context: CommandContext): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    const bundled = await listBundledSkills();
    let user: Awaited<ReturnType<typeof listUserSkills>> = null;
    try {
      const uid = await this.deps.uids.uidFor(userId);
      const workspaceDir = path.join(this.deps.workspacesDir, userId);
      user = await listUserSkills({ workspaceDir, uid });
    } catch (err) {
      this.deps.log(`could not list user skills for user=${userId}: ${publicErrorText(err)}`);
    }
    await this.replyEphemeral({
      channel,
      threadTs,
      userId,
      text: truncateText(skillsListText({ bundled, user }), 3500),
    });
  }

  // -- !knowledge -----------------------------------------------------------

  private async knowledgeCommand(context: CommandContext, argument: string): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    const store = this.deps.knowledge;
    if (!store) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: ":warning: Channel knowledge isn't available in this deployment.",
      });
      return;
    }
    const access = await this.channelMemberAllowed({
      channel,
      userId,
      channelType: context.channelType,
    });
    if (!access.allowed) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: access.reason ?? "Channel knowledge is only for non-guest members of this channel.",
      });
      return;
    }
    const trimmed = argument.trim();
    if (trimmed.length === 0 || /^list$/i.test(trimmed)) {
      const entries = await store.list(channel).catch((err: unknown) => {
        this.deps.log(`could not list knowledge for ${channel}: ${publicErrorText(err)}`);
        return [];
      });
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: knowledgeListText(entries),
      });
      return;
    }
    if (/^add$/i.test(trimmed)) {
      if (context.files.length === 0) {
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: "Attach a file to the message and send `@Claude !knowledge add` again.",
        });
        return;
      }
      const added: string[] = [];
      const skipped: string[] = [];
      for (const file of context.files.slice(0, 10)) {
        const label = file.name ?? file.title ?? file.id ?? "file";
        const size = typeof file.size === "number" ? file.size : 0;
        if (size > MAX_KNOWLEDGE_FILE_BYTES) {
          skipped.push(`${label}: over ${formatBytes(MAX_KNOWLEDGE_FILE_BYTES)}`);
          continue;
        }
        const url = file.url_private_download ?? file.url_private;
        if (!url) {
          skipped.push(`${label}: no download URL`);
          continue;
        }
        try {
          const data = await downloadSlackFile(
            url,
            this.deps.slackBotToken,
            MAX_KNOWLEDGE_FILE_BYTES,
          );
          const entry = await store.add(channel, userId, label, data);
          added.push(`${entry.name} (\`${entry.id.slice(0, 8)}\`)`);
        } catch (err) {
          const reason =
            err instanceof KnowledgeError
              ? err.message
              : publicErrorText(err);
          skipped.push(`${label}: ${reason}`);
        }
      }
      const lines: string[] = [];
      if (added.length > 0) lines.push(`:books: Added to channel knowledge: ${added.join(", ")}`);
      if (skipped.length > 0) lines.push(`Skipped: ${skipped.join("; ")}`);
      if (lines.length === 0) lines.push("Nothing was added.");
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: lines.join("\n"),
      });
      return;
    }
    const remove = /^remove\s+([A-Za-z0-9_-]{1,64})$/i.exec(trimmed);
    if (remove) {
      const typed = remove[1] as string;
      const entries = await store.list(channel).catch(() => []);
      const resolved = resolveId(
        typed,
        entries.map((entry) => entry.id),
      );
      if (!resolved.ok) {
        await this.replyEphemeral({
          channel,
          threadTs,
          userId,
          text: idResolutionMessage(resolved, "knowledge file"),
        });
        return;
      }
      const found = entries.find((entry) => entry.id === resolved.id);
      const removed = await store.remove(channel, resolved.id).catch(() => false);
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: removed
          ? `:wastebasket: Removed knowledge file \`${found?.name ?? resolved.id}\`.`
          : `No knowledge file with id \`${resolved.id}\` was found in this channel.`,
      });
      return;
    }
    await this.replyEphemeral({
      channel,
      threadTs,
      userId,
      text: "Use `!knowledge` to list, `@Claude !knowledge add` with an attachment to add, or `!knowledge remove <id>` to remove.",
    });
  }

  // -- !research ------------------------------------------------------------

  private async researchCommand(context: CommandContext, argument: string): Promise<CommandResult> {
    if (!(await this.guard(context))) return { status: "ignored" };
    if (argument.length === 0) {
      await this.replyEphemeral({
        ...context,
        text: "Use `!research <question>` — for example `!research latest Postgres release notes`.",
      });
      return { status: "done" };
    }
    void this.deps
      .enqueueRun({
        userId: context.userId,
        channel: context.channel,
        threadTs: context.threadTs,
        triggerTs: context.triggerTs,
        teamId: context.teamId,
        isDm: context.isDm,
        channelType: context.channelType,
        text: argument,
        files: [],
        research: true,
      })
      .catch((err: unknown) => {
        this.deps.log(`research run failed for user=${context.userId}: ${publicErrorText(err)}`);
      });
    return { status: "started" };
  }

  // -- !status --------------------------------------------------------------

  private async statusCommand(context: CommandContext): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    const key = sessionKey(channel, threadTs, userId);
    const session = this.deps.sessions.get(key);
    const savedModel = this.deps.prefs.getModel(userId);
    const normalized = savedModel ? normalizeModel(savedModel) : null;
    const savedAllowed =
      normalized && normalized !== "default"
        ? matchAllowedModel(normalized, this.deps.modelPolicy.allowed)
        : null;
    let channelSettings = null as Awaited<ReturnType<ChannelConfigStore["get"]>> | null;
    if (!context.isDm && !channel.startsWith("D") && this.deps.channels) {
      try {
        channelSettings = await this.deps.channels.get(channel);
      } catch {
        channelSettings = null;
      }
    }
    const modelResolution = resolveModel({
      preference: savedAllowed ?? channelSettings?.defaultModel ?? null,
      policy: this.deps.modelPolicy,
    });
    const model = modelResolution.ok
      ? modelResolution.model
      : this.deps.modelPolicy.defaultModel;
    const effort = this.deps.prefs.getEffort(userId) ?? channelSettings?.defaultEffort ?? null;

    let connectorsLine = "Connectors: none";
    if (this.deps.connectors) {
      try {
        const list = await this.deps.connectors.list(userId);
        if (list.length > 0) {
          connectorsLine =
            "Connectors: " +
            list
              .map((item) => `${item.name} (${item.enabled ? "enabled" : "disabled"})`)
              .join(", ");
        }
      } catch {
        connectorsLine = "Connectors: unavailable";
      }
    }

    const lines = [
      "*Status for you in this thread*",
      `• Model: \`${modelDisplayName(model)}\`${savedModel === null && channelSettings?.defaultModel ? " (channel default)" : ""}`,
      `• Effort: \`${effort ?? "default"}\``,
      `• Context: ${session ? "active thread session — your next message continues it" : "new session — your next message starts fresh"}`,
      `• ${connectorsLine}`,
    ];
    if (this.deps.slack) {
      try {
        lines.push(
          `• ${slackStatusLine({
            enabled: this.deps.slack.enabled,
            status: await this.deps.slack.status(userId),
          })}`,
        );
      } catch {
        lines.push("• Slack account: unavailable");
      }
    }
    if (this.deps.budget) {
      try {
        const personal = await this.deps.budget.snapshot(userBudgetScope(userId));
        lines.push(`• Personal budget: ${formatBudgetStatus(personal)}`);
        if (channelSettings?.monthlyBudgetUsd != null) {
          const channelBudget = await this.deps.budget.snapshot(channelBudgetScope(channel), {
            limitUsd: channelSettings.monthlyBudgetUsd,
          });
          lines.push(`• Channel budget: ${formatBudgetStatus(channelBudget)}`);
        }
      } catch {
        lines.push("• Budget: unavailable");
      }
    }
    await this.replyEphemeral({ channel, threadTs, userId, text: lines.join("\n") });
  }

  // -- !slack ---------------------------------------------------------------

  private async slackCommand(context: CommandContext, argument: string): Promise<void> {
    if (!(await this.guard(context))) return;
    const { channel, threadTs, userId } = context;
    const slack = this.deps.slack;
    const verb = argument.trim().toLowerCase();

    if (!slack || !slack.enabled) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: "Slack's hosted MCP tools are not configured on this deployment.",
      });
      return;
    }

    if (verb === "connect") {
      const link = await slack.createConnectUrl(userId).catch((err: unknown) => {
        this.deps.log(`could not create a Slack connect link for user=${userId}: ${publicErrorText(err)}`);
        return { ok: false as const, reason: "disabled" as const };
      });
      const message = slackConnectMessage(link);
      if (!link.ok) {
        await this.replyEphemeral({ channel, threadTs, userId, ...message });
        return;
      }
      // Only the requester may see the link: ephemeral in this conversation, or
      // the bot's DM with them when Slack refuses an ephemeral message here.
      try {
        await this.deps.client.chat.postEphemeral({
          channel,
          user: userId,
          thread_ts: threadTs,
          text: message.text,
          blocks: message.blocks,
        });
        return;
      } catch (err) {
        this.deps.log(`ephemeral Slack connect link failed, falling back to DM: ${publicErrorText(err)}`);
      }
      try {
        const opened = await this.deps.client.conversations.open({ users: userId });
        const dm = opened.channel?.id;
        if (dm) {
          await this.deps.client.chat.postMessage({ channel: dm, text: message.text, blocks: message.blocks });
        }
      } catch (err) {
        this.deps.log(`could not send the Slack connect link to user=${userId}: ${publicErrorText(err)}`);
      }
      return;
    }

    if (verb === "disconnect") {
      const result = await slack.disconnect(userId).catch((err: unknown) => {
        this.deps.log(`could not disconnect Slack for user=${userId}: ${publicErrorText(err)}`);
        return null;
      });
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text:
          result === null
            ? ":warning: I couldn't disconnect your Slack account. Try again, or disconnect from the Home tab."
            : slackDisconnectMessage(result),
      });
      await this.publishHome(userId);
      return;
    }

    if (verb.length > 0 && verb !== "status") {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: "Use `!slack`, `!slack status`, `!slack connect` or `!slack disconnect`.",
      });
      return;
    }

    const status = await slack.status(userId).catch(() => null);
    if (status === null) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: ":warning: I couldn't read your Slack connection.",
      });
      return;
    }
    await this.replyEphemeral({
      channel,
      threadTs,
      userId,
      ...slackCommandReply({ enabled: true, status }),
    });
  }

  // -- !restart -------------------------------------------------------------

  private async restartCommand(context: CommandContext): Promise<void> {
    if (!(await this.guard(context))) return;
    const key = sessionKey(context.channel, context.threadTs, context.userId);
    const removed = await this.deps.sessions.delete(key).catch(() => false);
    this.deps.log(
      `session ${removed ? "reset" : "already empty"} by user=${context.userId} in ${context.channel}:${context.threadTs}`,
    );
    await this.replyEphemeral({
      ...context,
      text: ":arrows_counterclockwise: Your next message in this thread starts a fresh session.",
    });
  }

  // -- !fork ----------------------------------------------------------------

  private async forkCommand(context: CommandContext, argument: string): Promise<CommandResult> {
    if (!(await this.guard(context))) return { status: "ignored" };
    const { channel, threadTs, userId } = context;
    const prompt = argument.trim();
    if (prompt.length === 0) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: "Use `!fork <prompt>` to continue your session in a new thread.",
      });
      return { status: "done" };
    }
    const key = sessionKey(channel, threadTs, userId);
    const source = this.deps.sessions.get(key);
    if (!source || source.ownerUserId !== userId) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: "You don't have a session in this thread to fork. Only the owner of a session can fork it.",
      });
      return { status: "done" };
    }
    const preview = truncateText(
      neutraliseMentions(prompt).text.replace(/\s+/g, " ").trim(),
      140,
    );
    let newTs: string | undefined;
    try {
      const posted = await this.deps.client.chat.postMessage({
        channel,
        text: `:fork_and_knife: Forked thread for <@${userId}>: ${preview}`,
      });
      newTs = posted.ts;
    } catch (err) {
      this.deps.log(`could not start fork thread for user=${userId}: ${publicErrorText(err)}`);
    }
    if (!newTs) {
      await this.replyEphemeral({
        channel,
        threadTs,
        userId,
        text: ":warning: I couldn't create a new thread to fork into.",
      });
      return { status: "done" };
    }
    this.deps.log(`fork started by user=${userId} from ${channel}:${threadTs} to ${channel}:${newTs}`);
    void this.deps
      .enqueueRun({
        userId,
        channel,
        threadTs: newTs,
        triggerTs: newTs,
        teamId: context.teamId,
        isDm: context.isDm || channel.startsWith("D"),
        channelType: context.channelType,
        text: prompt,
        files: [],
        forkSession: true,
        forkFromSessionId: source.sessionId,
      })
      .catch((err: unknown) => {
        this.deps.log(`forked run failed for user=${userId}: ${publicErrorText(err)}`);
      });
    return { status: "started" };
  }
}


