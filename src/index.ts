import { App, HTTPReceiver } from "@slack/bolt";
import { promises as fs } from "node:fs";
import path from "node:path";

import { publicErrorText } from "./agent.js";
import { currentProcessHasSetpcap } from "./agentCaps.js";
import {
  ALWAYS_ACTION_ID,
  APPROVE_ACTION_ID,
  ApprovalRegistry,
  CANCEL_ACTION_ID,
  type ApprovalChoice,
} from "./approvals.js";
import { BudgetStore } from "./budget.js";
import { ChannelConfigStore } from "./channelConfig.js";
import { CommandRuntime } from "./commandRuntime.js";
import { parseBangCommand, stripMention } from "./commands.js";
import { ConnectorPermissionStore } from "./connectorPermissions.js";
import { ConnectorStore } from "./connectors.js";
import { parseRuntimeConfig } from "./config.js";
import { DedupeStore } from "./dedupe.js";
import { createBotServer } from "./httpServer.js";
import { registerHomeActions } from "./homeActions.js";
import { KnowledgeStore, resetKnowledgeSnapshots } from "./knowledge.js";
import { registerKeyRing } from "./keys.js";
import { RunRegistry, StatusSetter, STOP_ACTION_ID } from "./live.js";
import {
  installUnhandledRejectionHandler,
  log,
  logError,
  makeBoltLogger,
} from "./logging.js";
import { QueuedNoticeTracker } from "./queuedNotice.js";
import { RunQueue } from "./runQueue.js";
import { MemoryStore, personalScope } from "./memory.js";
import { registerModalHandlers } from "./modalHandlers.js";
import {
  AutoRateLimiter,
  createAutoAnswerer,
  createAutoClassifier,
  isParticipatableMessage,
  participationDecision,
} from "./participation.js";
import { PrefsStore } from "./prefs.js";
import {
  agentSandboxAvailable,
  ensureAgentDirs,
  prepareRuntimeDirs,
} from "./privileges.js";
import { registerSecret } from "./redact.js";
import { ReplyRegistry } from "./replyRegistry.js";
import type { RunPromptArgs } from "./runService.js";
import { RunService } from "./runService.js";
import {
  createScheduledRunner,
  notifyScheduleDisabled,
  notifyScheduleInterrupted,
} from "./scheduledRunner.js";
import { Scheduler, ScheduleStore } from "./schedules.js";
import { loadRuntimeSecrets, loadOptionalSecret } from "./secrets.js";
import { SerialQueue } from "./serialQueue.js";
import { shutdownRuntime } from "./shutdown.js";
import { registerAllowedUserGate } from "./slackGate.js";
import { UNKNOWN_IDENTITY, canPinWorkspace, fetchBotIdentity } from "./botIdentity.js";
import {
  OAuthStateStore,
  authorizeUrl,
  createOAuthCallbackHandler,
  refreshUserToken,
  resolveSlackOAuthConfig,
  revokeUserToken,
} from "./slackOAuth.js";
import {
  PendingRevocationStore,
  PendingRevoker,
  disconnectSlackAccount,
} from "./slackRevocations.js";
import { resolveWebPaths } from "./slackPaths.js";
import { SlackUserTokenStore } from "./slackUserTokens.js";
import { createSlackMcpProxy } from "./slackMcpProxy.js";
import { SlackAccessLookup } from "./slackApi.js";
import { checkChannelAccess } from "./slackAccess.js";
import type { SlackAccountDeps } from "./commandRuntime.js";
import {
  MessagesTabGate,
  contextChannelId,
  publishSuggestedPrompts,
  suggestedPrompts,
} from "./slackPrompts.js";
import { registerSlashCommands } from "./slashCommands.js";
import { postInThread } from "./slackNotify.js";
import { SessionStore, UserStore, isSafeSlackId } from "./store.js";
import { UsageStore } from "./usage.js";
import type { SlackFileLike } from "./uploads.js";
import { UidStore } from "./uids.js";

const FILES = {
  users: "users.json",
  sessions: "sessions.json",
  uids: "uids.json",
  dedupe: "dedupe.json",
  prefs: "prefs.json",
  usage: "usage.json",
  memory: "memory.json",
  schedules: "schedules.json",
  budget: "budget.json",
  channels: "channels.json",
  connectors: "connectors.json",
  connectorPermissions: "connector-permissions.json",
  knowledge: "knowledge.json",
  slackTokens: "slack-tokens.json",
  slackRevocations: "slack-pending-revocations.json",
} as const;

installUnhandledRejectionHandler();

async function migrateExistingWorkspaces(
  store: UidStore,
  workspacesDir: string,
): Promise<void> {
  let entries = [];
  try {
    entries = await fs.readdir(workspacesDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!isSafeSlackId(entry.name)) continue;
    const uid = await store.uidFor(entry.name);
    await ensureAgentDirs({
      slackUserId: entry.name,
      uid,
      workspaceDir: path.join(workspacesDir, entry.name),
      log,
    }).catch((err: unknown) => {
      log(`could not migrate workspace ${entry.name}: ${publicErrorText(err)}`);
    });
  }
}

async function main(): Promise<void> {
  const {
    dataDir,
    workspacesDir,
    modelPolicy,
    allowedUsers,
    allowedCredentialTypes,
    adminUsers,
    statsFooterMode,
    channelInstructionsEditors,
    showCostMode,
    logLevel,
    activitySteps,
    streamResponses,
    nativeStreaming,
    schedulesEnabled,
    interactiveTimeoutMs,
    scheduledTimeoutMs,
    maxConcurrentRuns,
    maxConcurrentRunsPerUser,
    autoClassifierModel,
    slackApiUrl,
    httpPort,
    pathPrefix,
    shutdownWaitMs,
    commit,
  } = parseRuntimeConfig(process.env);

  log(
    currentProcessHasSetpcap()
      ? "privileges: CAP_SETPCAP available; agent processes drop the capability bounding set"
      : "privileges: CAP_SETPCAP unavailable; agent processes keep the container's capability bounding set",
  );

  const secrets = await loadRuntimeSecrets({ log });
  const slackBotToken = secrets.slackBotToken;
  const slackSigningSecret = secrets.slackSigningSecret;
  registerSecret(slackBotToken);
  registerSecret(slackSigningSecret);
  registerKeyRing(secrets.keys);

  log(
    secrets.insecureEnvSecrets
      ? "secrets: INSECURE - read from the plain environment (ALLOW_INSECURE_ENV_SECRETS)"
      : "secrets: Slack token, signing secret and master keys read from secret files",
  );

  // Slack's hosted MCP server (per-user Slack accounts) is optional. A missing
  // setting, or a client secret file that cannot be read, only turns the
  // feature off: it never fails startup.
  let slackClientSecret: string | null = null;
  try {
    slackClientSecret = await loadOptionalSecret("SLACK_CLIENT_SECRET", { log });
  } catch (err) {
    log(`slack oauth: slack_client_secret could not be used: ${publicErrorText(err)}`);
  }
  const slackOAuth = resolveSlackOAuthConfig({
    env: process.env,
    clientSecret: slackClientSecret,
  });
  log(
    slackOAuth.enabled
      ? `slack oauth: Slack hosted-MCP tools enabled (paths=${slackOAuth.config.paths.acceptedCallbackPaths.join(", ")})`
      : `slack oauth: ${slackOAuth.reason}`,
  );

  const agentPaths = await prepareRuntimeDirs({
    dataDir,
    workspacesDir,
    log,
  });
  const staleKnowledge = await resetKnowledgeSnapshots(agentPaths.stateDir).catch(
    (err: unknown) => {
      log(`could not reset stale knowledge snapshots: ${publicErrorText(err)}`);
      return 0;
    },
  );
  if (staleKnowledge > 0) {
    log(`knowledge: cleared ${staleKnowledge} stale root-owned snapshot tree(s) from a previous run`);
  }

  const file = (name: string): string => path.join(dataDir, name);
  const uids = new UidStore(file(FILES.uids));
  await uids.init();
  await migrateExistingWorkspaces(uids, workspacesDir);

  const users = new UserStore(file(FILES.users), secrets.keys, { log });
  const sessions = new SessionStore(file(FILES.sessions));
  const dedupe = new DedupeStore(file(FILES.dedupe));
  const prefs = new PrefsStore(file(FILES.prefs));
  const usage = new UsageStore(file(FILES.usage));
  const memory = new MemoryStore(file(FILES.memory), secrets.keys, { log });
  const schedules = new ScheduleStore(file(FILES.schedules), secrets.keys, { log });
  const budget = new BudgetStore(file(FILES.budget), { log });
  const channels = new ChannelConfigStore(file(FILES.channels), secrets.keys, { log });
  const connectors = new ConnectorStore(file(FILES.connectors), secrets.keys, { log });
  const connectorPermissions = new ConnectorPermissionStore(file(FILES.connectorPermissions));
  const knowledge = new KnowledgeStore(file(FILES.knowledge), path.join(dataDir, "knowledge"), {
    log,
  });
  const slackTokens = new SlackUserTokenStore(file(FILES.slackTokens), secrets.keys, {
    log,
    ...(slackOAuth.enabled
      ? {
          refresh: (refreshToken: string) =>
            refreshUserToken({ config: slackOAuth.config, refreshToken }),
        }
      : {}),
  });
  const slackRevocations = new PendingRevocationStore(
    file(FILES.slackRevocations),
    secrets.keys,
    { log },
  );
  const replies = new ReplyRegistry();
  await Promise.all([
    users.init(),
    sessions.init(),
    dedupe.init(),
    prefs.init(),
    usage.init(),
    memory.init(),
    schedules.init(),
    budget.init(),
    channels.init(),
    connectors.init(),
    connectorPermissions.init(),
    knowledge.init(),
    slackTokens.init(),
    slackRevocations.init(),
  ]);

  const prunedSessions = await sessions.pruneUnused().catch((err: unknown) => {
    log(`could not prune old sessions: ${publicErrorText(err)}`);
    return 0;
  });
  if (prunedSessions > 0) {
    log(`sessions: pruned ${prunedSessions} entry/entries unused for more than 90 days`);
  }

  log(`models: default=${modelPolicy.defaultModel} allowed=${modelPolicy.allowed.join(", ")}`);
  log(
    `stats: footer=${statsFooterMode} showCost=${showCostMode} admins=${
      adminUsers.size === 0 ? "none" : adminUsers.size
    }`,
  );
  log(
    `agent sandbox ${agentSandboxAvailable() ? "active" : "inactive"} ` +
      `(per-user uids 20000-59999, state=${agentPaths.stateDir}, credentials=${
        allowedCredentialTypes.size === 2 ? "OAuth tokens and API keys" : [...allowedCredentialTypes].join(", ")
      })`,
  );

  // -- HTTP: Slack events, health and the OAuth callback on one port --------
  //
  // Nothing listens until `app.start()` near the end of startup: by then every
  // handler is registered, the stores are loaded and the OAuth callback is in
  // place, so a run that offers Slack's hosted tools has a live callback.
  const slackStates = new OAuthStateStore();
  const oauthConfig = slackOAuth.enabled ? slackOAuth.config : null;
  const slackOAuthUsable = slackOAuth.enabled;
  const oauthHandler =
    oauthConfig === null
      ? null
      : createOAuthCallbackHandler({
          config: oauthConfig,
          states: slackStates,
          onConnected: async ({ binding, token }) => {
            // A reconnect replaces the token this user uses from now on. A grant
            // that is already queued for revocation is a *different* token and
            // must keep being retried, so nothing is removed here.
            await slackTokens.set(binding.userId, token);
          },
          inUse: async ({ accessToken }) =>
            (await slackTokens.findByAccessToken(accessToken).catch(() => null)) !== null,
          log,
        });

  const webPaths = resolveWebPaths(pathPrefix, oauthConfig?.paths ?? null);
  const boltLogger = makeBoltLogger(logLevel);
  // Bolt verifies Slack's signature and dispatches; our server owns the port.
  const slackReceiver = new HTTPReceiver({
    signingSecret: slackSigningSecret,
    endpoints: [...webPaths.events],
    logger: boltLogger,
  });
  const httpServer = createBotServer({
    port: httpPort,
    paths: webPaths,
    events: slackReceiver.requestListener,
    oauth: oauthHandler,
    commit,
    log,
  });

  const app = new App({
    token: slackBotToken,
    receiver: {
      init: (boltApp) => slackReceiver.init(boltApp),
      start: () => httpServer.listen(),
      stop: () => httpServer.close(),
    },
    logLevel,
    logger: boltLogger,
    // Only set by tests or an operator's API proxy; empty means Slack itself.
    ...(slackApiUrl
      ? { clientOptions: { slackApiUrl } }
      : {}),
  });
  const client = app.client;

  /**
   * Revoke grants whose revocation Slack has not confirmed yet: immediately at
   * startup, then on a sweep, with exponential backoff per record. Stopped at
   * shutdown.
   */
  const revocationRunner = new PendingRevoker({
    store: slackRevocations,
    revoke: (args) => revokeUserToken(args),
    ...(oauthConfig !== null
      ? {
          refresh: (refreshToken: string) =>
            refreshUserToken({ config: oauthConfig, refreshToken }),
        }
      : {}),
    log,
  });

  const runs = new RunRegistry();
  const runQueue = new RunQueue({
    maxRuns: maxConcurrentRuns,
    maxPerUser: maxConcurrentRunsPerUser,
    log,
  });
  const status = new StatusSetter(client, log);
  const approvals = new ApprovalRegistry({ log });
  const queuedNotices = new QueuedNoticeTracker({
    approvals,
    post: async (channel, threadTs, text) => {
      await postInThread(client, channel, threadTs, text);
    },
    log,
  });
  queuedNotices.start();

  let botUserId = "";
  let botTeamId = "";
  let botEnterpriseId = "";
  const botIdentity = () => ({
    userId: botUserId,
    teamId: botTeamId,
    enterpriseId: botEnterpriseId,
  });

  // -- Slack's hosted MCP server (each user's own Slack account) ------------

  /** A usable token for one user, refreshed under the store's per-user lock. */
  const freshSlackToken = async (userId: string) => {
    const fresh = await slackTokens.ensureFresh(userId);
    return fresh.ok ? fresh.bundle : null;
  };

  /**
   * `auth.test`, retried while the workspace is unknown.
   *
   * Nothing may issue a connect link before this answers: the link pins the
   * workspace (`team=`) and the OAuth `state` is bound to it. A later call
   * repairs the identity without a restart, which is why this is not just a
   * startup step.
   */
  let botUserName = "";
  let identityAttempt: Promise<ReturnType<typeof botIdentity>> | null = null;
  async function ensureBotIdentity(): Promise<ReturnType<typeof botIdentity>> {
    if (canPinWorkspace(botIdentity())) return botIdentity();
    if (identityAttempt !== null) return identityAttempt;
    identityAttempt = fetchBotIdentity({
      call: () => client.auth.test(),
      log,
    })
      .then((identity) => {
        if (identity.userName.length > 0) botUserName = identity.userName;
        if (identity.userId.length > 0) botUserId = identity.userId;
        if (identity.teamId.length > 0) botTeamId = identity.teamId;
        if (identity.enterpriseId.length > 0) botEnterpriseId = identity.enterpriseId;
        return botIdentity();
      })
      .catch(() => ({ ...UNKNOWN_IDENTITY }))
      .finally(() => {
        identityAttempt = null;
      });
    return identityAttempt;
  }

  const slackAccount: SlackAccountDeps = {
    enabled: slackOAuthUsable,
    status: (userId) => slackTokens.status(userId),
    createConnectUrl: async (userId) => {
      if (!slackOAuthUsable || oauthConfig === null) {
        return { ok: false as const, reason: "disabled" as const };
      }
      const identity = await ensureBotIdentity();
      if (!canPinWorkspace(identity)) {
        // Refuse rather than let Slack pick a workspace: a link that does not
        // pin the workspace cannot be checked against the state afterwards.
        log(
          `slack oauth: not issuing a connect link for user=${userId}: the bot's workspace is still unknown (auth.test failed)`,
        );
        return { ok: false as const, reason: "workspace-unknown" as const };
      }
      const existing = await freshSlackToken(userId);
      const { state } = slackStates.issue({
        userId,
        teamId: identity.teamId,
        enterpriseId: identity.enterpriseId,
        ...(existing?.appId ? { appId: existing.appId } : {}),
      });
      return { ok: true as const, url: authorizeUrl(oauthConfig, state, { team: identity.teamId }) };
    },
    disconnect: async (userId) => {
      // Prefer a usable (possibly refreshed) token: an expired access token
      // cannot be revoked, and a refused refresh means Slack already dropped
      // the grant.
      const existed = slackTokens.has(userId);
      const fresh = await slackTokens.ensureFresh(userId).catch(() => null);
      const bundle = fresh?.ok === true ? fresh.bundle : await slackTokens.get(userId);
      if (existed && bundle === null && !slackTokens.has(userId)) {
        // The refresh was rejected, which deletes the record: the grant is gone.
        await slackRevocations.remove(userId).catch(() => false);
        log(`slack oauth: disconnected user=${userId}; the grant was already revoked`);
        return { state: "revoked", removed: true, revoked: true, existed: true };
      }
      return disconnectSlackAccount({
        userId,
        existed: existed || bundle !== null,
        bundle,
        remove: () => slackTokens.delete(userId),
        pending: slackRevocations,
        revoke: (args) => revokeUserToken(args),
        ...(oauthConfig !== null
          ? {
              refresh: (refreshToken: string) =>
                refreshUserToken({ config: oauthConfig, refreshToken }),
            }
          : {}),
        log,
      });
    },
  };

  /** Per-run proxy to Slack's MCP server; null when the user has not connected. */
  const makeSlackMcp = async (args: {
    userId: string;
    channel: string;
    threadTs: string;
    inRequesterDm: boolean;
    scheduled: boolean;
    signal: AbortSignal;
    client: typeof client;
    approvals: ApprovalRegistry;
    facts: (channelId: string) => Promise<"public" | "private" | "mpim" | "im" | null>;
    log: (message: string) => void;
  }) => {
    if (!slackOAuthUsable) return null;
    if (!slackTokens.has(args.userId)) return null;
    return createSlackMcpProxy({
      client: args.client,
      approvals: args.approvals,
      tokens: { get: freshSlackToken },
      userId: args.userId,
      channel: args.channel,
      threadTs: args.threadTs,
      inRequesterDm: args.inRequesterDm,
      scheduled: args.scheduled,
      signal: args.signal,
      facts: args.facts,
      log: args.log,
    });
  };

  /**
   * Suggested prompts for the agent view, from local state only (no model
   * call). The context channel is used only when Slack says the user is looking
   * at a public channel they are a member of.
   */
  const contextChannelByUser = new Map<string, string>();
  /**
   * The Messages tab reports an open every time it is shown. The cooldown stops
   * a re-open from redoing the work, and the cache below stops a Slack lookup
   * that was already made from being made again.
   */
  const messagesTab = new MessagesTabGate();

  async function refreshSuggestedPrompts(args: {
    userId: string;
    channelId: string;
    contextChannelId: string | null;
  }): Promise<void> {
    if (!messagesTab.allow(args.userId)) return;
    const channel =
      args.contextChannelId ?? contextChannelByUser.get(args.userId) ?? null;
    if (args.contextChannelId !== null) {
      // Remember it for the next open, which may not carry a context.
      if (contextChannelByUser.size > 5_000) contextChannelByUser.clear();
      contextChannelByUser.set(args.userId, args.contextChannelId);
    }
    let contextChannel: { id: string; name: string } | null = null;
    if (channel !== null && /^[CG][A-Z0-9]{1,31}$/.test(channel)) {
      const cached = messagesTab.lookup(args.userId, channel);
      if (cached !== undefined) {
        contextChannel = cached.channel;
      } else {
        const identity = botIdentity();
        const lookup = new SlackAccessLookup(client, {
          teamId: identity.teamId,
          enterpriseId: identity.enterpriseId,
        });
        try {
          const decision = await checkChannelAccess(
            {
              userId: args.userId,
              channel: args.channelId,
              channelType: "im",
            },
            { channel, requireMembership: true },
            lookup,
          );
          if (decision.allowed && decision.kind === "public") {
            const facts = await lookup.facts(channel);
            contextChannel = { id: channel, name: facts.name ?? channel };
          }
        } catch {
          contextChannel = null;
        }
        messagesTab.remember(args.userId, channel, contextChannel);
      }
    }

    const slackStatus = slackOAuthUsable
      ? await slackTokens.status(args.userId).catch(() => null)
      : null;
    let scheduleCount = 0;
    let connectorCount = 0;
    let memoryNotes = 0;
    try {
      scheduleCount = (await schedules.listForUser(args.userId)).length;
    } catch {
      scheduleCount = 0;
    }
    try {
      connectorCount = (await connectors.list(args.userId)).length;
    } catch {
      connectorCount = 0;
    }
    try {
      memoryNotes = (await memory.list(personalScope(args.userId))).entries.length;
    } catch {
      memoryNotes = 0;
    }

    const prompts = suggestedPrompts({
      slackEnabled: slackOAuthUsable,
      slackConnected: slackStatus?.state === "connected",
      slackScopesComplete:
        slackStatus?.state === "connected" && slackStatus.missingScopes.length === 0,
      schedules: scheduleCount,
      connectors: connectorCount,
      memoryNotes,
      contextChannel,
    });

    await publishSuggestedPrompts({
      client,
      channelId: args.channelId,
      prompts,
      title: "Try one of these",
      log,
    });
  }

  const queue = new SerialQueue();
  let scheduler: Scheduler | null = null;

  const enqueueRun = (args: RunPromptArgs) => {
    const key = `${args.channel}:${args.threadTs}`;
    // A later message in a thread whose earlier run is waiting on an approval
    // gets one short queued notice so the thread does not look dead.
    void queuedNotices.notifyQueued(args.channel, args.threadTs);
    // The serial queue keeps one thread sequential; the run queue caps total
    // concurrency and per-user concurrency for every kind of run.
    return queue.enqueue(key, () =>
      runQueue.enqueue({
        key,
        userId: args.userId,
        onQueued: () => {
          void queuedNotices.notifyCapacity(args.channel, args.threadTs);
        },
        run: (hooks) =>
          runService.runPrompt({ ...args, onPauseChange: hooks.setPaused }),
      }),
    );
  };

  const runService = new RunService({
    client,
    users,
    sessions,
    prefs,
    uids,
    usage,
    memory,
    schedules,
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
    schedulesEnabled,
    slackBotToken,
    workspacesDir,
    log,
    botIdentity,
    onSchedulesChanged: () => scheduler?.refresh(),
    channels,
    budget,
    connectors,
    connectorPermissions,
    knowledge,
    replies,
    interactiveTimeoutMs,
    scheduledTimeoutMs,
    slackMcp: makeSlackMcp,
  });

  const runtime = new CommandRuntime({
    client,
    users,
    sessions,
    prefs,
    uids,
    usage,
    memory,
    schedules,
    approvals,
    runs,
    status,
    budget,
    channels,
    connectors,
    connectorPermissions,
    knowledge,
    replies,
    modelPolicy,
    allowedUsers,
    allowedCredentialTypes,
    adminUsers,
    channelInstructionsEditors,
    statsFooterMode,
    showCostMode,
    slackBotToken,
    workspacesDir,
    log,
    botIdentity,
    schedulerRefresh: () => scheduler?.refresh(),
    enqueueRun,
    runService,
    cancelQueuedRuns: (key) => runQueue.cancelKey(key),
    slack: slackAccount,
  });

  const scheduledRunner = createScheduledRunner({
    client,
    users,
    prefs,
    runService,
    queue,
    runQueue,
    allowedCredentialTypes,
    modelPolicy,
    log,
    botIdentity,
  });
  scheduler = new Scheduler(schedules, {
    runner: scheduledRunner,
    log,
    jobTimeoutMs: scheduledTimeoutMs,
    onInterrupted: (job, info) =>
      notifyScheduleInterrupted({ client, job, reason: info.reason, log }),
    onDisabled: (notice) => {
      void notifyScheduleDisabled({ client, schedules, notice, log });
    },
  });

  const autoAnswerer = createAutoAnswerer({
    getToken: (userId) => users.getToken(userId),
    // The classifier runs as the message author's own uid with that user's
    // private state/tmp dirs, exactly like a normal run. ensureAgentDirs does
    // any creation through the per-user helper, never by root walking the tree.
    getAgent: async (userId) => {
      if (!isSafeSlackId(userId)) return null;
      const uid = await uids.uidFor(userId);
      return ensureAgentDirs({
        slackUserId: userId,
        uid,
        workspaceDir: path.join(workspacesDir, userId),
        log,
      });
    },
    allowedCredentialTypes,
    classifier: createAutoClassifier({ model: autoClassifierModel }),
    limiter: new AutoRateLimiter(),
    log,
  });

  // -- helpers --------------------------------------------------------------

  async function claimDelivery(channel: string, ts: string): Promise<boolean> {
    const key = `${channel}:${ts}`;
    const fresh = await dedupe.claim(key);
    if (!fresh) log(`duplicate delivery ignored for ${key}`);
    return fresh;
  }

  async function threadMuted(channel: string, threadTs: string): Promise<boolean> {
    if (channel.startsWith("D")) return false;
    try {
      return await channels.isThreadMuted(channel, threadTs);
    } catch {
      return false;
    }
  }

  function toPrompt(args: {
    userId: string | undefined;
    channel: string;
    threadTs: string;
    triggerTs: string;
    teamId: string;
    isDm: boolean;
    channelType?: string;
    text: string | undefined;
    files?: SlackFileLike[];
    /** True when the bot was not mentioned (thread/auto participation). */
    unmentioned?: boolean;
  }): Promise<void> | null {
    if (!args.userId) return null;
    const files = args.files ?? [];
    const text = (args.text ?? "").trim();
    if (text.length === 0 && files.length === 0) return null;
    const queueKey = `${args.channel}:${args.threadTs}`;
    return enqueueRun({
      userId: args.userId,
      channel: args.channel,
      threadTs: args.threadTs,
      triggerTs: args.triggerTs,
      teamId: args.teamId,
      isDm: args.isDm || args.channel.startsWith("D"),
      channelType:
        args.channelType ?? (args.channel.startsWith("D") ? "im" : "channel"),
      text,
      files,
      ...(args.unmentioned === true ? { unmentioned: true } : {}),
    })
      .then(() => undefined)
      .catch((err: unknown) => {
        log(`thread ${queueKey} unhandled failure: ${publicErrorText(err)}`);
      });
  }

  // -- registration modules (wiring only) -----------------------------------

  registerHomeActions({
    app,
    client,
    runtime,
    users,
    sessions,
    schedules,
    approvals,
    runs,
    memory,
    allowedCredentialTypes,
    schedulerRefresh: () => scheduler?.refresh(),
    botIdentity,
    runQueue,
    slack: slackAccount,
    onMessagesTabOpened: (args) => {
      void refreshSuggestedPrompts(args).catch((err: unknown) => {
        log(`suggested prompts failed for user=${args.userId}: ${publicErrorText(err)}`);
      });
    },
    log,
  });
  registerSlashCommands({
    app,
    client,
    users,
    sessions,
    prefs,
    schedules,
    approvals,
    runs,
    runtime,
    allowedCredentialTypes,
    modelPolicy,
    schedulerRefresh: () => scheduler?.refresh(),
    runQueue,
    slack: slackAccount,
    log,
  });
  registerModalHandlers({ app, client, runtime, approvals, log });

  // ALLOWED_SLACK_USER_IDS applies to every request type, not just agent runs.
  registerAllowedUserGate(app, allowedUsers);

  // -- triggers -------------------------------------------------------------

  app.event("app_mention", async ({ event, context }) => {
    const mention = event as unknown as {
      channel: string;
      channel_type?: string;
      user?: string;
      text?: string;
      ts: string;
      thread_ts?: string;
      bot_id?: string;
      app_id?: string;
      subtype?: string;
      files?: SlackFileLike[];
    };
    if (mention.bot_id || mention.app_id) return;
    if (mention.user && botUserId && mention.user === botUserId) return;
    if (mention.subtype !== undefined && mention.subtype !== "file_share") return;
    if (!mention.user) return;

    const threadTs = mention.thread_ts ?? mention.ts;
    if (!threadTs) return;
    if (!(await claimDelivery(mention.channel, mention.ts))) return;

    const text = stripMention(mention.text ?? "", botUserId);
    const files = mention.files ?? [];
    const channelType =
      mention.channel_type ?? (mention.channel.startsWith("D") ? "im" : "channel");
    const command = parseBangCommand(text, botUserId);
    const commandContext = {
      channel: mention.channel,
      threadTs,
      triggerTs: mention.ts,
      userId: mention.user,
      channelType,
      isDm: channelType === "im" || mention.channel.startsWith("D"),
      teamId: context.teamId ?? botTeamId,
      files,
    };

    if (await threadMuted(mention.channel, threadTs)) {
      if (command && (command.kind === "mute" || command.kind === "unmute")) {
        await runtime.runBangCommand(command, commandContext);
      }
      return;
    }
    if (command) {
      await runtime.runBangCommand(command, commandContext);
      return;
    }
    if (text.length === 0 && files.length === 0) {
      await postInThread(
        client,
        mention.channel,
        threadTs,
        "Hi! Mention me with a question and I'll take a look. :wave:",
      ).catch(() => undefined);
      return;
    }
    await toPrompt({
      userId: mention.user,
      channel: mention.channel,
      threadTs,
      triggerTs: mention.ts,
      teamId: context.teamId ?? botTeamId,
      isDm: channelType === "im" || mention.channel.startsWith("D"),
      channelType,
      text,
      files,
    });
  });

  app.event("message", async ({ event, context }) => {
    const message = event as unknown as {
      subtype?: string;
      channel: string;
      channel_type?: string;
      user?: string;
      text?: string;
      ts: string;
      thread_ts?: string;
      bot_id?: string;
      app_id?: string;
      files?: SlackFileLike[];
    };
    if (message.subtype !== undefined && message.subtype !== "file_share") return;
    if (!isParticipatableMessage({ ...message, botUserId })) return;
    const userId = message.user;
    if (!userId) return;
    const threadTs = message.thread_ts ?? message.ts;
    const files = message.files ?? [];
    const rawText = message.text ?? "";
    const text = stripMention(rawText, botUserId);
    const channelType =
      message.channel_type ?? (message.channel.startsWith("D") ? "im" : "channel");

    // In a shared channel a mention is handled by app_mention, never twice.
    if (channelType !== "im" && botUserId && rawText.includes(`<@${botUserId}>`)) {
      return;
    }

    const isThreadSurface =
      channelType === "im" || channelType === "channel" || channelType === "group";
    const command = parseBangCommand(text, botUserId);
    if (isThreadSurface && command) {
      if (!(await claimDelivery(message.channel, message.ts))) return;
      if (
        channelType !== "im" &&
        (await threadMuted(message.channel, threadTs)) &&
        command.kind !== "mute" &&
        command.kind !== "unmute"
      ) {
        return;
      }
      await runtime.runBangCommand(command, {
        channel: message.channel,
        threadTs,
        triggerTs: message.ts,
        userId,
        channelType,
        isDm: channelType === "im" || message.channel.startsWith("D"),
        teamId: context.teamId ?? botTeamId,
        files,
      });
      return;
    }

    if (channelType === "im") {
      if (!(await claimDelivery(message.channel, message.ts))) return;
      await toPrompt({
        userId,
        channel: message.channel,
        threadTs,
        triggerTs: message.ts,
        teamId: context.teamId ?? botTeamId,
        isDm: true,
        channelType,
        text,
        files,
      });
      return;
    }

    // Shared-channel unmentioned messages: participation settings.
    if (await threadMuted(message.channel, threadTs)) return;
    if (text.trim().length === 0) return;

    let participation: "mention" | "thread" | "auto" = "mention";
    try {
      participation = (await channels.get(message.channel)).participation;
    } catch {
      return;
    }
    const isReply = typeof message.thread_ts === "string" && message.thread_ts !== message.ts;
    const hasClaudeReply = isReply && sessions.hasThread(message.channel, threadTs);
    const decision = participationDecision({
      mode: participation,
      isReply,
      hasClaudeReply,
      isMuted: false,
    });
    if (decision === "ignore") return;
    if (!(await claimDelivery(message.channel, message.ts))) return;

    if (decision === "classify") {
      let shouldAnswer = false;
      try {
        shouldAnswer = await autoAnswerer({
          userId,
          channel: message.channel,
          text,
        });
      } catch {
        shouldAnswer = false;
      }
      if (!shouldAnswer) return;
    }

    await toPrompt({
      userId,
      channel: message.channel,
      threadTs,
      triggerTs: message.ts,
      teamId: context.teamId ?? botTeamId,
      isDm: false,
      channelType,
      text,
      files,
      // Nobody mentioned the bot: refusals (not connected, not allowed, over
      // budget) stay silent and no work starts.
      unmentioned: true,
    });
  });

  // Agent view: what the user is looking at. Used only to mention a public
  // channel they are a member of in the suggested prompts.
  app.event("app_context_changed", async ({ event }) => {
    const payload = event as unknown as { user?: string; context?: unknown };
    if (!payload.user || !isSafeSlackId(payload.user)) return;
    const channel = contextChannelId(payload.context);
    if (channel === null) return;
    if (contextChannelByUser.size > 5_000) contextChannelByUser.clear();
    contextChannelByUser.set(payload.user, channel);
  });

  app.event("reaction_added", async ({ event }) => {
    const reaction = event as unknown as {
      user?: string;
      reaction?: string;
      item?: { type?: string; channel?: string; ts?: string };
    };
    if (reaction.item?.type !== "message") return;
    const name = (reaction.reaction ?? "").toLowerCase();
    if (name !== "thumbsdown" && name !== "-1") return;
    if (!reaction.user || !reaction.item.channel || !reaction.item.ts) return;
    const record = replies.lookup(reaction.item.channel, reaction.item.ts);
    if (!record || record.userId !== reaction.user) return;
    try {
      await runtime.muteThreadFromReaction(
        reaction.item.channel,
        record.threadTs,
        reaction.user,
      );
    } catch (err) {
      log(`could not mute thread after reaction: ${publicErrorText(err)}`);
    }
  });

  // -- stop and approvals ---------------------------------------------------

  app.action(STOP_ACTION_ID, async ({ ack, body, action, respond }) => {
    await ack();
    const userId = (body as { user?: { id?: string } }).user?.id ?? "";
    const runId = (action as unknown as { value?: string }).value ?? "";
    const bodyChannel = (body as { channel?: { id?: string } }).channel?.id ?? "";
    const bodyThread =
      (body as { message?: { thread_ts?: string; ts?: string } }).message?.thread_ts ??
      (body as { message?: { ts?: string } }).message?.ts ??
      "";
    if (bodyChannel && bodyThread) {
      // A queued (not yet started) run in this thread is stopped too.
      runQueue.cancelKey(`${bodyChannel}:${bodyThread}`);
    }
    const outcome = runs.stopById(runId, userId);
    if (outcome === "not-owner") {
      await respond({
        response_type: "ephemeral",
        text: "Only the person who started this run can stop it.",
      }).catch(() => undefined);
      return;
    }
    if (outcome === "stopped") {
      await respond({
        response_type: "ephemeral",
        text: ":octagonal_sign: Stopping this run…",
      }).catch(() => undefined);
      log(`stop requested from the button by user=${userId}`);
    }
  });

  async function handleApprovalClick(
    choice: ApprovalChoice,
    body: unknown,
    action: unknown,
    respond: (message: string) => Promise<unknown>,
  ): Promise<void> {
    const userId = (body as { user?: { id?: string } }).user?.id ?? "";
    const id = (action as { value?: string }).value ?? "";
    const outcome = approvals.decide(id, userId, choice);
    if (outcome === "not-yours") {
      await respond("Only the person who asked for this can approve it.").catch(
        () => undefined,
      );
      return;
    }
    if (outcome === "unknown" || outcome === "duplicate") {
      await respond("That request is already settled.").catch(() => undefined);
    }
  }

  app.action(APPROVE_ACTION_ID, async ({ ack, body, action, respond }) => {
    await ack();
    await handleApprovalClick("approve", body, action, respond);
  });
  app.action(CANCEL_ACTION_ID, async ({ ack, body, action, respond }) => {
    await ack();
    await handleApprovalClick("cancel", body, action, respond);
  });
  app.action(ALWAYS_ACTION_ID, async ({ ack, body, action, respond }) => {
    await ack();
    await handleApprovalClick("always", body, action, respond);
  });

  // -- lifecycle ------------------------------------------------------------

  // A record whose revocation Slack has not confirmed is retried immediately
  // (and then on a sweep), before any Slack traffic starts.
  revocationRunner.start();

  // The identity comes first: mention handling depends on the bot's user id, and
  // the first event can arrive as soon as the port is open.
  {
    const identity = await fetchBotIdentity({ call: () => client.auth.test(), log });
    botUserId = identity.userId || botUserId;
    botUserName = identity.userName || botUserName;
    botTeamId = identity.teamId || botTeamId;
    botEnterpriseId = identity.enterpriseId || botEnterpriseId;
    log(
      `connected as ${botUserName || "unknown"} (${botUserId || "unknown id"}, team=${botTeamId || "unknown"}${botEnterpriseId ? `, enterprise=${botEnterpriseId}` : ""}${
        canPinWorkspace(identity) ? "" : ", workspace unknown: connect links wait for auth.test"
      })`,
    );
  }

  await app.start();
  log(`http: listening on port ${httpPort} (Slack events at ${webPaths.events.join(", ")})`);

  if (schedulesEnabled) {
    try {
      await scheduler.start();
      log("schedules: scheduler started");
    } catch (err) {
      log(`schedules: scheduler could not start: ${publicErrorText(err)}`);
    }
  } else {
    log("schedules: disabled (SCHEDULES_ENABLED=false)");
  }

  log(
    `ready (model=${modelPolicy.defaultModel}, models=${modelPolicy.allowed.length}, allowedUsers=${
      allowedUsers.size === 0 ? "all" : allowedUsers.size
    }, credentials=${[...allowedCredentialTypes].join(",")}, activitySteps=${activitySteps}, stream=${streamResponses ? "on" : "off"}, nativeStream=${nativeStreaming ? "auto" : "off"}, statsFooter=${statsFooterMode}, showCost=${showCostMode}, admins=${adminUsers.size}, schedules=${schedulesEnabled ? "on" : "off"}, data=${dataDir}, workspaces=${workspacesDir})`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`received ${signal}, shutting down`);
    queuedNotices.stop();
    revocationRunner.stop();
    const cancelledQueued = runQueue.cancelAll();
    if (cancelledQueued > 0) log(`shutdown: cancelled ${cancelledQueued} queued run(s)`);
    // First, so no new work arrives while runs settle; Slack retries what it
    // could not deliver.
    await httpServer.close();
    try {
      await shutdownRuntime({
        approvals,
        runs,
        scheduler,
        waitMs: shutdownWaitMs,
        stopApp: async () => {
          await app.stop();
        },
        log,
      });
    } catch (err) {
      log(`shutdown cleanup failed: ${publicErrorText(err)}`);
      try {
        await app.stop();
      } catch {
        /* ignore */
      }
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err: unknown) => {
  logError(`fatal: ${publicErrorText(err)}`);
  process.exit(1);
});
