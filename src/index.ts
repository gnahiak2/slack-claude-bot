import { App, LogLevel } from "@slack/bolt";
import type { types } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import { promises as fs } from "node:fs";
import path from "node:path";

import { publicErrorText, runQuery } from "./agent.js";
import { type BangCommand, parseBangCommand, stripMention } from "./commands.js";
import {
  type CredentialKind,
  classifyToken,
  describeAllowedCredentialTypes,
  describeCredentialKind,
  disallowedCredentialMessage,
  isCredentialTypeAllowed,
  parseAllowedCredentialTypes,
} from "./credentials.js";
import { DedupeStore } from "./dedupe.js";
import { classifyError, failureMessage } from "./errors.js";
import {
  HOME_CONNECT_ACTION_ID,
  HOME_DISCONNECT_ACTION_ID,
  HOME_MODEL_SELECT_ACTION_ID,
  HOME_RESET_ACTION_ID,
  HOME_STATS_SELECT_ACTION_ID,
  type HomeCredential,
  type HomeUsage,
  homeActor,
  homeView,
  maskCredential,
} from "./home.js";
import { registerKeyRing } from "./keys.js";
import {
  LOGIN_STORE_FAILED_TEXT,
  LOGIN_SUBMIT_CALLBACK,
  TOKEN_ACTION_ID,
  TOKEN_BLOCK_ID,
  loginSavedText,
  loginTokenError,
  loginView,
} from "./login.js";
import { log, logError, makeBoltLogger } from "./logging.js";
import {
  MODEL_SELECT_ACTION_ID,
  buildModelPolicy,
  extractModelFlag,
  isDefaultKeyword,
  modelCurrentText,
  modelDisplayName,
  modelPickerBlocks,
  modelRejectionMessage,
  modelResetText,
  modelSavedText,
  modelSetText,
  resolveModel,
} from "./models.js";
import { PrefsStore } from "./prefs.js";
import {
  agentSandboxAvailable,
  ensureAgentDirs,
  type AgentDirs,
  prepareRuntimeDirs,
} from "./privileges.js";
import {
  LiveRun,
  RunRegistry,
  StatusSetter,
  STOP_ACTION_ID,
  parseActivitySteps,
  parseBooleanFlag,
} from "./live.js";
import { redact, registerSecret } from "./redact.js";
import { loadRuntimeSecrets } from "./secrets.js";
import { markdownToMrkdwn, replyChunks, splitForSlack } from "./slackFormat.js";
import {
  canSeeWorkspaceStats,
  costFor,
  doneFooter,
  footerSavedText,
  isFooterMode,
  parseFooterMode,
  parseFooterPreference,
  parseShowCostMode,
  parseUserIdList,
  showCostEnabled,
  statsCardBlocks,
  workspaceStatsBlocks,
  type StatsRow,
} from "./stats.js";
import {
  buildThreadContext,
  type SlackThreadMessage,
} from "./threadContext.js";
import { UsageStore, type UsageEntry, type UsageRange, type UsageTotals } from "./usage.js";
import {
  collectUploads,
  formatBytes,
  type SavedUpload,
  type SlackFileLike,
} from "./uploads.js";
import { UidStore } from "./uids.js";
import {
  SessionStore,
  UserStore,
  isSafeSlackId,
  sessionKey,
} from "./store.js";

const THREAD_CONTEXT_MAX_CHARS = 20_000;
const THREAD_REPLY_PAGE_LIMIT = 50;
const THREAD_REPLY_MAX_PAGES = 6;

const DATA_DIR = path.resolve(process.env.DATA_DIR ?? "data");
const WORKSPACES_DIR = path.resolve(process.env.WORKSPACES_DIR ?? "workspaces");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");
const UIDS_FILE = path.join(DATA_DIR, "uids.json");
const DEDUPE_FILE = path.join(DATA_DIR, "dedupe.json");
const PREFS_FILE = path.join(DATA_DIR, "prefs.json");
const USAGE_FILE = path.join(DATA_DIR, "usage.json");

function parseLogLevel(raw: string | undefined): LogLevel {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "error":
      return LogLevel.ERROR;
    case "warn":
      return LogLevel.WARN;
    case "debug":
      return LogLevel.DEBUG;
    default:
      return LogLevel.INFO;
  }
}

function parseAllowedUsers(): Set<string> {
  return parseUserIdList(process.env.ALLOWED_SLACK_USER_IDS);
}

/** One line per attached file for the prompt. */
function describeUploads(ts: string, saved: SavedUpload[]): string {
  const parts = saved.map(
    (file) => `${file.relPath} (${file.mimetype}, ${formatBytes(file.size)})`,
  );
  return `The user attached files: ${parts.join(", ")}`;
}

/**
 * Failure details can mention the agent's absolute workspace path. Slack only
 * needs the relative part, so strip the prefix before it is shown.
 */
function withoutWorkspacePath(text: string, workspaceDir: string): string {
  if (workspaceDir.length === 0) return text;
  return text.split(workspaceDir).join(".");
}

// ---------------------------------------------------------------------------
// Per-thread serialization
// ---------------------------------------------------------------------------

const chains = new Map<string, Promise<unknown>>();

/**
 * Run `fn` after every previously queued task for `key` has settled, so two
 * messages in the same Slack thread never run at the same time. The key is the
 * thread (not the user): one Claude run per thread at a time.
 */
function enqueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.catch(() => undefined);
  chains.set(key, settled);
  void settled.then(() => {
    if (chains.get(key) === settled) chains.delete(key);
  });
  return run;
}

// ---------------------------------------------------------------------------
// Slack helpers
// ---------------------------------------------------------------------------

async function postInThread(
  client: WebClient,
  channel: string,
  threadTs: string,
  text: string,
): Promise<string | null> {
  const response = await client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text,
  });
  return response.ts ?? null;
}

async function directMessage(
  client: WebClient,
  userId: string,
  text: string,
): Promise<void> {
  const opened = await client.conversations.open({ users: userId });
  const channel = opened.channel?.id;
  if (!channel) throw new Error("Could not open a DM channel");
  await client.chat.postMessage({ channel, text });
}

/**
 * Fetch a thread (oldest first) and keep the most recent messages. Slack pages
 * forward, so this follows a few cursors and then trims to the last page.
 */
async function fetchThreadMessages(
  client: WebClient,
  channel: string,
  threadTs: string,
): Promise<SlackThreadMessage[]> {
  const collected: SlackThreadMessage[] = [];
  let cursor: string | undefined;

  for (let page = 0; page < THREAD_REPLY_MAX_PAGES; page += 1) {
    const response = await client.conversations.replies({
      channel,
      ts: threadTs,
      limit: THREAD_REPLY_PAGE_LIMIT,
      ...(cursor ? { cursor } : {}),
    });

    const messages = (response.messages ?? []) as unknown as SlackThreadMessage[];
    collected.push(...messages);

    cursor = response.response_metadata?.next_cursor || undefined;
    if (!cursor) break;
  }

  return collected.slice(-THREAD_REPLY_PAGE_LIMIT);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Model policy first: a CLAUDE_MODEL that is not in ALLOWED_MODELS (or a
  // malformed ALLOWED_MODELS) is a configuration error, not a runtime one.
  const modelPolicy = buildModelPolicy({
    allowedModels: process.env.ALLOWED_MODELS,
    defaultModel: process.env.CLAUDE_MODEL,
  });

  // Fail fast on bad configuration before touching Slack: every secret comes
  // from a file (or, only for local dev, from the environment when
  // ALLOW_INSECURE_ENV_SECRETS=1), and is kept in memory only.
  const secrets = await loadRuntimeSecrets({ log });
  const slackBotToken = secrets.slackBotToken;
  const slackAppToken = secrets.slackAppToken;

  // Registered with the redactor for the lifetime of the process: these values
  // must never be printed, in any log line or Slack reply.
  registerSecret(slackBotToken);
  registerSecret(slackAppToken);
  registerKeyRing(secrets.keys);

  log(
    secrets.insecureEnvSecrets
      ? "secrets: INSECURE - read from the plain environment (ALLOW_INSECURE_ENV_SECRETS)"
      : "secrets: Slack tokens and master keys read from secret files",
  );

  const allowedUsers = parseAllowedUsers();
  const allowedCredentialTypes = parseAllowedCredentialTypes(
    process.env.ALLOWED_CREDENTIAL_TYPES,
  );

  // `!stats all` is admin-only: ADMIN_SLACK_USER_IDS unset means nobody, never
  // everybody. Footer and cost visibility are process defaults that a user can
  // override with `!stats` / App Home.
  const adminUsers = parseUserIdList(process.env.ADMIN_SLACK_USER_IDS);
  const statsFooterMode = parseFooterMode(process.env.STATS_FOOTER);
  const showCostMode = parseShowCostMode(process.env.SHOW_COST);

  // data/ becomes root-only, workspaces/ and agent-state/ get root-owned
  // parents; each user's subdirectories are handed to their own uid.
  const agentPaths = await prepareRuntimeDirs({
    dataDir: DATA_DIR,
    workspacesDir: WORKSPACES_DIR,
    log,
  });

  const uids = new UidStore(UIDS_FILE);
  await uids.init();

  // Migrate workspaces from the old single-uid image idempotently, allocating a
  // stable uid for every existing directory.
  await migrateExistingWorkspaces(uids);

  const users = new UserStore(USERS_FILE, secrets.keys, { log });
  await users.init();
  const sessions = new SessionStore(SESSIONS_FILE);
  await sessions.init();
  const dedupe = new DedupeStore(DEDUPE_FILE);
  await dedupe.init();
  const prefs = new PrefsStore(PREFS_FILE);
  await prefs.init();
  const usage = new UsageStore(USAGE_FILE);
  await usage.init();

  log(
    `models: default=${modelPolicy.defaultModel} allowed=${modelPolicy.allowed.join(", ")}`,
  );

  log(
    `stats: footer=${statsFooterMode} showCost=${showCostMode} admins=${
      adminUsers.size === 0 ? "none" : adminUsers.size
    }`,
  );

  log(
    `agent sandbox ${agentSandboxAvailable() ? "active" : "inactive"} ` +
      `(per-user uids 20000-59999, state=${agentPaths.stateDir}, credentials=${describeAllowedCredentialTypes(allowedCredentialTypes)})`,
  );

  const logLevel = parseLogLevel(process.env.LOG_LEVEL);
  const app = new App({
    token: slackBotToken,
    appToken: slackAppToken,
    socketMode: true,
    logLevel,
    // Bolt's own logger is wrapped so its output is redacted too.
    logger: makeBoltLogger(logLevel),
  });

  const client = app.client;

  // Live rendering knobs. The plan always works; native text streaming is best
  // effort and falls back to chat.update on the first error.
  const activitySteps = parseActivitySteps(process.env.ACTIVITY_STEPS);
  const streamResponses = parseBooleanFlag(process.env.STREAM_RESPONSES, true);
  const nativeStreaming = parseBooleanFlag(process.env.STREAM_NATIVE, true);
  const runs = new RunRegistry();
  const status = new StatusSetter(client, log);

  let botUserId = "";
  let botTeamId = "";

  // -- App Home -------------------------------------------------------------

  /**
   * The credential state shown on Home. The raw token is read here and
   * immediately reduced to a kind plus a bounded masked preview: nothing else
   * leaves this function.
   */
  async function homeCredential(userId: string): Promise<HomeCredential> {
    const read = await users.readCredential(userId);
    if (read.state === "missing") return { state: "not_connected" };
    if (read.state === "unreadable") return { state: "unavailable" };

    const kind = classifyToken(read.token);
    // A stored value that no longer looks like a credential cannot be used at
    // run time either; offer the same "connect again" path as a damaged record.
    if (kind === null) return { state: "unavailable" };

    const masked = maskCredential(read.token);
    if (!isCredentialTypeAllowed(kind, allowedCredentialTypes)) {
      return { state: "disallowed", kind, masked };
    }
    return { state: "connected", kind, masked, savedAt: read.savedAt };
  }

  /** The credential shape a Home snapshot knows, for SHOW_COST decisions. */
  function credentialKindOf(credential: HomeCredential): CredentialKind | null {
    if (credential.state === "connected" || credential.state === "disallowed") {
      return credential.kind;
    }
    return null;
  }

  /**
   * Today / last 7 days / all time, with the cost each row may show. Shared by
   * the `!stats` card and the Home "Usage" section so both always agree.
   */
  function statsRows(
    kind: CredentialKind | null,
    totalsFor: (range: UsageRange) => UsageTotals,
  ): StatsRow[] {
    const row = (label: string, range: UsageRange): StatsRow => {
      const totals = totalsFor(range);
      return { label, totals, costUsd: costFor(totals, showCostMode, kind) };
    };
    return [row("Today", "today"), row("Last 7 days", "week"), row("All time", "all")];
  }

  /**
   * Persist one finished run. Stats are a side effect of a run, never a reason
   * for it to fail: every error is logged and swallowed.
   */
  async function recordUsage(userId: string, entry: UsageEntry): Promise<void> {
    try {
      await usage.record(userId, entry);
    } catch (err) {
      log(`could not record usage for user=${userId}: ${publicErrorText(err)}`);
    }
  }

  /**
   * Rebuild and publish this user's Home tab. Every open and every change calls
   * this: it reads the stores fresh, so the view can never go stale, and each
   * section is dropped individually if it fails to build.
   */
  async function publishHome(userId: string): Promise<void> {
    if (!isSafeSlackId(userId)) return;
    try {
      const credential = await homeCredential(userId);
      const savedModel = prefs.getModel(userId);
      const resolution = resolveModel({ preference: savedModel, policy: modelPolicy });
      const savedFooter = prefs.getFooter(userId);

      const stats: HomeUsage = {
        rows: statsRows(credentialKindOf(credential), (range) =>
          usage.totalsFor(userId, range),
        ),
        topModel: usage.topModel(userId),
        daily: usage.dailyOutputTokens(userId),
        footer: savedFooter ?? statsFooterMode,
        usingDefault: savedFooter === null,
      };

      const blocks = homeView({
        userId,
        credential,
        model: {
          current: resolution.ok ? resolution.model : modelPolicy.defaultModel,
          usingDefault: savedModel === null,
          policy: modelPolicy,
        },
        sessions: sessions.countForUser(userId),
        allowed: allowedCredentialTypes,
        usage: stats,
      });

      await client.views.publish({
        user_id: userId,
        view: { type: "home", blocks },
      });
    } catch (err) {
      log(`could not publish App Home for user=${userId}: ${publicErrorText(err)}`);
    }
  }

  // -- duplicate delivery guard ---------------------------------------------

  /**
   * Claim <channel>:<message ts> before doing any work. The same Slack message
   * can arrive twice (app_mention + message.im in a DM, Socket Mode retries),
   * and it must only ever run once.
   */
  async function claimDelivery(channel: string, ts: string): Promise<boolean> {
    const key = `${channel}:${ts}`;
    const fresh = await dedupe.claim(key);
    if (!fresh) log(`duplicate delivery ignored for ${key}`);
    return fresh;
  }

  // -- core prompt handling -------------------------------------------------

  async function handlePrompt(args: {
    userId: string;
    channel: string;
    threadTs: string;
    triggerTs: string;
    teamId: string;
    isDm: boolean;
    text: string;
    files: SlackFileLike[];
  }): Promise<void> {
    const { userId, channel, threadTs, triggerTs, teamId, isDm, text, files } = args;
    const threadKey = `${channel}:${threadTs}`;

    if (allowedUsers.size > 0 && !allowedUsers.has(userId)) {
      await postInThread(
        client,
        channel,
        threadTs,
        "Sorry — this bot is limited to an approved list of users. Ask an admin to add your Slack user ID.",
      );
      return;
    }

    if (!isSafeSlackId(userId)) {
      await postInThread(client, channel, threadTs, "That user id doesn't look valid.");
      return;
    }

    // Decrypted right here, just before it is needed. A record that cannot be
    // decrypted is logged (without values) and treated as "logged out".
    const token = await users.getToken(userId);
    if (!token) {
      await postInThread(
        client,
        channel,
        threadTs,
        `I don't have a Claude credential for you yet. Run \`/claude-login\` and paste your token.`,
      );
      return;
    }

    const credentialKind = classifyToken(token);
    if (!credentialKind) {
      await postInThread(
        client,
        channel,
        threadTs,
        ":warning: Your stored Claude credential isn't in a format I recognise. Run `/claude-login` again to replace it.",
      );
      return;
    }

    // Credentials stored before ALLOWED_CREDENTIAL_TYPES changed are refused
    // here, before any work is done.
    if (!isCredentialTypeAllowed(credentialKind, allowedCredentialTypes)) {
      await postInThread(
        client,
        channel,
        threadTs,
        disallowedCredentialMessage(credentialKind, allowedCredentialTypes),
      );
      return;
    }

    // Footer for this run: the user's `!stats` choice (else STATS_FOOTER), and
    // whether a cost belongs in it (billed API key vs notional subscription).
    const footerMode = prefs.getFooter(userId) ?? statsFooterMode;
    const footerShowsCost = showCostEnabled(showCostMode, credentialKind);
    const billed = credentialKind === "api_key";

    // A leading `--model <alias|id|display name>` overrides the saved
    // preference for this run only. It is stripped here, so the prompt never
    // sees it.
    const modelFlag = extractModelFlag(text, { allowed: modelPolicy.allowed });
    const hasModelFlag = modelFlag.missingValue || modelFlag.value !== null;

    const resolution = modelFlag.missingValue
      ? {
          ok: false as const,
          source: "flag" as const,
          message: modelRejectionMessage("", modelPolicy, "flag"),
        }
      : resolveModel({
          flag: modelFlag.value,
          preference: prefs.getModel(userId),
          policy: modelPolicy,
        });

    if (!resolution.ok) {
      await postInThread(client, channel, threadTs, resolution.message);
      return;
    }

    const model = resolution.model;

    if (hasModelFlag && modelFlag.text.length === 0 && files.length === 0) {
      await postInThread(
        client,
        channel,
        threadTs,
        `:gear: This run is set to \`${modelDisplayName(model)}\`, but there's no message. Ask me something and I'll use it.`,
      );
      return;
    }

    // Every user gets their own uid and their own workspace + state dirs.
    const uid = await uids.uidFor(userId);
    const workspace = path.join(WORKSPACES_DIR, userId);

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
      await postInThread(
        client,
        channel,
        threadTs,
        ":warning: I couldn't prepare your workspace. Ask an admin to check the bot logs.",
      );
      return;
    }

    // Attachments first: the prompt lists what was actually saved.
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

    // A session's transcript lives in this user's config dir, so a session is
    // per user. When this user's first message is a reply to an existing
    // thread, give Claude a compact transcript instead of nothing.
    let contextText = "";
    if (!existing && triggerTs !== threadTs) {
      try {
        const messages = await fetchThreadMessages(client, channel, threadTs);
        contextText = buildThreadContext(messages, {
          beforeTs: triggerTs,
          maxChars: THREAD_CONTEXT_MAX_CHARS,
          botUserId,
        });
      } catch (err) {
        log(`could not fetch thread context for ${threadKey}: ${publicErrorText(err)}`);
      }
    }

    const promptParts: string[] = [];
    if (contextText.length > 0) promptParts.push(contextText);

    const body = modelFlag.text.length > 0
      ? modelFlag.text
      : "Look at the attached file(s).";
    promptParts.push(body);

    if (uploads.length > 0) promptParts.push(describeUploads(triggerTs, uploads));
    if (notes.length > 0) {
      promptParts.push(`Attachment notes: ${notes.join(" ")}`);
    }
    const prompt = promptParts.join("\n\n");

    const live = new LiveRun({
      client,
      channel,
      threadTs,
      userId,
      teamId,
      isDm,
      model,
      workspaceDir: agent.workspaceDir,
      activitySteps,
      streamResponses,
      nativeStreaming,
      registry: runs,
      status,
      log,
    });

    try {
      await live.start();

      const result = await runQuery({
        prompt,
        agent,
        token,
        model,
        resumeSessionId: existing?.sessionId ?? null,
        onEvent: (event) => live.onEvent(event),
        abortController: live.controller,
      });

      // An aborted run still owns a real session (the CLI wrote it at init), so
      // keep it: the next message in this thread must resume, not restart.
      if (result.sessionId && (result.ok || result.aborted)) {
        await sessions.set(key, result.sessionId, userId);
        log(
          `thread ${threadKey} ${result.aborted ? "stopped" : "ok"} user=${userId} uid=${uid} model=${
            result.model ?? model
          } session=${result.sessionId.slice(0, 8)} cost=${result.totalCostUsd ?? "?"}`,
        );
      }

      if (result.aborted) {
        // Show what had already streamed, without a footer: the answer is
        // incomplete by definition. The closing note says who ended the run.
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
        await recordUsage(userId, {
          outcome: "stopped",
          model: result.model ?? model,
          usage: result.usage,
          billed,
        });
        await live.finish({ state: "stopped", chunks });
        return;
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
        await recordUsage(userId, {
          outcome: "failed",
          model: result.model ?? model,
          usage: result.usage,
          billed,
        });
        await live.finish({ state: "failed", chunks: [failureText] });
        return;
      }

      // The streaming path and this path share replyChunks(), so the final
      // message is identical whether or not it streamed: redact, mrkdwn,
      // split, and one stats footer on the last message.
      const effectiveModel = result.model ?? model;
      const footer = doneFooter(live.elapsedMs, effectiveModel, {
        usage: result.usage,
        mode: footerMode,
        showCost: footerShowsCost,
      });

      // Recorded before the answer is posted: the numbers for this run are part
      // of the run, and the Home tab may be opened the moment the reply lands.
      await recordUsage(userId, {
        outcome: "ok",
        model: effectiveModel,
        usage: result.usage,
        billed,
      });

      await live.finish({
        state: "ok",
        chunks: replyChunks(result.text, footer),
        model: effectiveModel,
        tail: footer.length > 0 ? `\n\n${footer}` : "",
      });
    } catch (err) {
      const raw = withoutWorkspacePath(publicErrorText(err), agent.workspaceDir);
      const failureText = failureMessage(
        classifyError(raw),
        raw,
        describeCredentialKind(credentialKind),
      );
      await recordUsage(userId, {
        outcome: "failed",
        model,
        usage: null,
        billed,
      });
      await live.finish({ state: "failed", chunks: [failureText] });
      log(`thread ${threadKey} failed user=${userId}: ${raw}`);
    }
  }

  function toPrompt(args: {
    userId: string | undefined;
    channel: string;
    threadTs: string;
    triggerTs: string;
    teamId: string;
    isDm: boolean;
    text: string | undefined;
    files?: SlackFileLike[];
  }): Promise<void> | null {
    const userId = args.userId;
    if (!userId) return null;
    const files = args.files ?? [];
    const text = (args.text ?? "").trim();
    if (text.length === 0 && files.length === 0) return null;

    const queueKey = `${args.channel}:${args.threadTs}`;
    return enqueue(queueKey, () =>
      handlePrompt({
        userId,
        channel: args.channel,
        threadTs: args.threadTs,
        triggerTs: args.triggerTs,
        teamId: args.teamId,
        isDm: args.isDm,
        text,
        files,
      }),
    ).catch((err: unknown) => {
      log(`thread ${queueKey} unhandled failure: ${publicErrorText(err)}`);
    });
  }

  /**
   * `!stop` typed in the thread. Only the user who started the run can stop it;
   * anyone else is ignored (no reply, so it cannot be used to spam a thread).
   */
  async function stopInThread(
    channel: string,
    threadTs: string,
    userId: string,
  ): Promise<void> {
    const outcome = runs.stopByThread(channel, threadTs, userId);
    if (outcome === "stopped") {
      await postInThread(
        client,
        channel,
        threadTs,
        ":octagonal_sign: Stopping this run…",
      ).catch(() => undefined);
      log(`stop requested by user=${userId} in ${channel}:${threadTs}`);
    }
  }

  /**
   * Reply to one user only, in the same channel and thread. Used by `!model`, so
   * a shared channel never sees anyone's model picker or confirmation.
   */
  async function replyEphemeral(args: {
    channel: string;
    threadTs: string;
    userId: string;
    text: string;
    blocks?: types.KnownBlock[];
  }): Promise<void> {
    try {
      await client.chat.postEphemeral({
        channel: args.channel,
        user: args.userId,
        thread_ts: args.threadTs,
        text: args.text,
        ...(args.blocks ? { blocks: args.blocks } : {}),
      });
    } catch (err) {
      log(
        `could not post an ephemeral reply in ${args.channel}:${args.threadTs}: ${publicErrorText(err)}`,
      );
    }
  }

  /**
   * `!model` typed in a conversation. It saves the same per-user preference as
   * `/claude-model` (not a per-thread setting); `--model` stays the one-off
   * override. The picker is the same `static_select` as the slash command, and
   * its action is handled by the `MODEL_SELECT_ACTION_ID` listener: block
   * actions on an ephemeral message carry a `response_url`, and `respond()` with
   * `replace_original` edits that ephemeral message in place.
   *
   * No Claude credential is needed to pick a model, so this never checks for
   * login. It does honour ALLOWED_SLACK_USER_IDS.
   */
  async function modelCommand(args: {
    channel: string;
    threadTs: string;
    userId: string;
    argument: string;
  }): Promise<void> {
    const { channel, threadTs, userId, argument } = args;

    if (allowedUsers.size > 0 && !allowedUsers.has(userId)) {
      await replyEphemeral({
        channel,
        threadTs,
        userId,
        text: "Sorry — this bot is limited to an approved list of users. Ask an admin to add your Slack user ID.",
      });
      return;
    }

    if (!isSafeSlackId(userId)) return;

    const saved = prefs.getModel(userId);

    // No argument: the picker, with the current model preselected.
    if (argument.length === 0) {
      const resolution = resolveModel({ preference: saved, policy: modelPolicy });
      const current = resolution.ok ? resolution.model : modelPolicy.defaultModel;
      await replyEphemeral({
        channel,
        threadTs,
        userId,
        text: modelCurrentText({
          current,
          usingDefault: saved === null,
          policy: modelPolicy,
        }),
        blocks: modelPickerBlocks(current, modelPolicy),
      });
      return;
    }

    if (isDefaultKeyword(argument)) {
      await prefs.clearModel(userId).catch((err: unknown) => {
        log(`could not clear model preference for user=${userId}: ${publicErrorText(err)}`);
      });
      await replyEphemeral({
        channel,
        threadTs,
        userId,
        text: modelResetText(modelPolicy),
      });
      log(`model preference cleared for user=${userId}`);
      await publishHome(userId);
      return;
    }

    const resolution = resolveModel({ flag: argument, policy: modelPolicy });
    if (!resolution.ok) {
      await replyEphemeral({
        channel,
        threadTs,
        userId,
        text: modelRejectionMessage(argument, modelPolicy, "bang"),
      });
      return;
    }

    try {
      await prefs.setModel(userId, resolution.model);
    } catch (err) {
      log(`could not save model preference for user=${userId}: ${publicErrorText(err)}`);
      await replyEphemeral({
        channel,
        threadTs,
        userId,
        text: ":warning: I couldn't save that. Please try `!model` again.",
      });
      return;
    }

    await replyEphemeral({
      channel,
      threadTs,
      userId,
      text: modelSetText(resolution.model, modelPolicy),
    });
    log(`model preference saved for user=${userId} model=${resolution.model}`);
    await publishHome(userId);
  }

  /**
   * `!stats` — the usage card (today / last 7 days / all time), the footer
   * preference (`on|off|full`) or, for admins, the workspace view (`all`).
   * Ephemeral in every case: usage is nobody else's business in a shared
   * channel.
   *
   * No Claude credential is needed: stats exist regardless, and a user without
   * a stored credential simply gets a card without a cost (SHOW_COST can only
   * resolve a credential kind that exists).
   */
  async function statsCommand(args: {
    channel: string;
    threadTs: string;
    userId: string;
    argument: string;
  }): Promise<void> {
    const { channel, threadTs, userId, argument } = args;

    if (allowedUsers.size > 0 && !allowedUsers.has(userId)) {
      await replyEphemeral({
        channel,
        threadTs,
        userId,
        text: "Sorry — this bot is limited to an approved list of users. Ask an admin to add your Slack user ID.",
      });
      return;
    }

    if (!isSafeSlackId(userId)) return;

    // `!stats on|off|full`: the same per-user preference the Home picker saves.
    const preference = parseFooterPreference(argument);
    if (preference !== null) {
      try {
        await prefs.setFooter(userId, preference);
      } catch (err) {
        log(`could not save footer preference for user=${userId}: ${publicErrorText(err)}`);
        await replyEphemeral({
          channel,
          threadTs,
          userId,
          text: ":warning: I couldn't save that. Please try `!stats` again.",
        });
        return;
      }
      await replyEphemeral({
        channel,
        threadTs,
        userId,
        text: footerSavedText(preference),
      });
      log(`stats footer saved for user=${userId} mode=${preference}`);
      await publishHome(userId);
      return;
    }

    if (argument.trim().toLowerCase() === "all") {
      await workspaceStats({ channel, threadTs, userId });
      return;
    }

    if (argument.length > 0) {
      const extra = canSeeWorkspaceStats(userId, adminUsers)
        ? ", `!stats all` shows the whole workspace"
        : "";
      await replyEphemeral({
        channel,
        threadTs,
        userId,
        text:
          "`!stats` shows your usage, `!stats on|off|full` sets the footer" +
          `${extra}.`,
      });
      return;
    }

    const credential = await homeCredential(userId);
    const blocks = statsCardBlocks({
      rows: statsRows(credentialKindOf(credential), (range) =>
        usage.totalsFor(userId, range),
      ),
      topModel: usage.topModel(userId),
      spark: usage.dailyOutputTokens(userId),
    });
    await replyEphemeral({
      channel,
      threadTs,
      userId,
      text: "Your Claude usage",
      blocks,
    });
  }

  /** `!stats all`: workspace totals and the five heaviest users. Admins only. */
  async function workspaceStats(args: {
    channel: string;
    threadTs: string;
    userId: string;
  }): Promise<void> {
    if (!canSeeWorkspaceStats(args.userId, adminUsers)) {
      await replyEphemeral({
        ...args,
        text: "Not allowed: workspace-wide usage is limited to admins.",
      });
      return;
    }

    const credential = await homeCredential(args.userId);
    const blocks = workspaceStatsBlocks({
      rows: statsRows(credentialKindOf(credential), (range) =>
        usage.workspaceTotals(range),
      ),
      users: usage.topUsers(5),
      userCount: usage.userCount,
    });
    await replyEphemeral({ ...args, text: "Workspace usage", blocks });
  }

  /** Route a parsed `!stop` / `!model` / `!stats` message. All are claimed first. */
  async function runBangCommand(
    command: BangCommand,
    args: { channel: string; threadTs: string; userId: string },
  ): Promise<void> {
    if (command.kind === "stop") {
      await stopInThread(args.channel, args.threadTs, args.userId);
      return;
    }
    if (command.kind === "stats") {
      await statsCommand({ ...args, argument: command.argument });
      return;
    }
    await modelCommand({ ...args, argument: command.argument });
  }

  async function migrateExistingWorkspaces(store: UidStore): Promise<void> {
    let entries = [];
    try {
      entries = await fs.readdir(WORKSPACES_DIR, { withFileTypes: true });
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
        workspaceDir: path.join(WORKSPACES_DIR, entry.name),
        log,
      }).catch((err: unknown) => {
        log(`could not migrate workspace ${entry.name}: ${publicErrorText(err)}`);
      });
    }
  }

  // -- triggers -------------------------------------------------------------

  app.event("app_mention", async ({ event, context }) => {
    const mention = event as unknown as {
      channel: string;
      user?: string;
      text?: string;
      ts: string;
      thread_ts?: string;
      bot_id?: string;
      files?: SlackFileLike[];
    };

    if (mention.bot_id) return;
    if (mention.user && botUserId && mention.user === botUserId) return;

    const threadTs = mention.thread_ts ?? mention.ts;
    if (!threadTs) return;

    if (!(await claimDelivery(mention.channel, mention.ts))) return;

    const text = stripMention(mention.text ?? "", botUserId);
    const files = mention.files ?? [];

    // `@Claude !stop` / `@Claude !model` work in a channel as well as the bare
    // command in the thread.
    const command = parseBangCommand(text);
    if (command && mention.user) {
      await runBangCommand(command, {
        channel: mention.channel,
        threadTs,
        userId: mention.user,
      });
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
      isDm: false,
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
      files?: SlackFileLike[];
    };

    // Plain messages and user file uploads are accepted; edits, joins and
    // other subtypes are ignored.
    if (message.subtype !== undefined && message.subtype !== "file_share") return;
    if (message.bot_id) return;
    if (!message.user) return;
    if (botUserId && message.user === botUserId) return;

    const threadTs = message.thread_ts ?? message.ts;
    const files = message.files ?? [];

    // An @mention inside a DM also fires app_mention; whichever handler wins
    // the dedupe claim processes it, so strip the mention here too.
    const text = stripMention(message.text ?? "", botUserId);

    // `!stop` / `!model` in a DM thread, or in a channel/group thread the bot
    // can see (message.channels / message.groups subscriptions).
    const isThreadSurface =
      message.channel_type === "im" ||
      message.channel_type === "channel" ||
      message.channel_type === "group";

    const command = parseBangCommand(text);
    if (isThreadSurface && command) {
      if (!(await claimDelivery(message.channel, message.ts))) return;
      await runBangCommand(command, {
        channel: message.channel,
        threadTs,
        userId: message.user,
      });
      return;
    }

    // Every other message is only handled in DMs.
    if (message.channel_type !== "im") return;
    if (!(await claimDelivery(message.channel, message.ts))) return;

    await toPrompt({
      userId: message.user,
      channel: message.channel,
      threadTs,
      triggerTs: message.ts,
      teamId: context.teamId ?? botTeamId,
      isDm: true,
      text,
      files,
    });
  });

  // -- stop -----------------------------------------------------------------

  app.action(STOP_ACTION_ID, async ({ ack, body, action, respond }) => {
    await ack();

    const userId = (body as { user?: { id?: string } }).user?.id ?? "";
    const runId = (action as unknown as { value?: string }).value ?? "";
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

  // -- App Home interactions ------------------------------------------------

  app.event("app_home_opened", async ({ event }) => {
    const opened = event as unknown as { user?: string; tab?: string };
    // Republish on every open (both tabs) so the view is never stale.
    if (opened.user) await publishHome(opened.user);
  });

  /**
   * Connect / Replace token: the exact same modal as `/claude-login`, opened
   * from a Home button. The identity is `body.user.id`, never a button value.
   */
  app.action(HOME_CONNECT_ACTION_ID, async ({ ack, body, client: actionClient }) => {
    await ack();
    const userId = homeActor(body);
    const triggerId = (body as { trigger_id?: string }).trigger_id;
    if (!userId || !triggerId) return;

    try {
      await actionClient.views.open({
        trigger_id: triggerId,
        view: loginView(userId, allowedCredentialTypes),
      });
    } catch (err) {
      log(`views.open from App Home failed: ${publicErrorText(err)}`);
    }
  });

  app.action(HOME_DISCONNECT_ACTION_ID, async ({ ack, body }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;

    const removed = await users.deleteToken(userId).catch(() => false);
    log(`credential removed from App Home for user=${userId} (existed=${removed})`);
    await publishHome(userId);
  });

  app.action(HOME_RESET_ACTION_ID, async ({ ack, body }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;

    const removed = await sessions.deleteAllForUser(userId).catch(() => 0);
    log(`sessions reset from App Home for user=${userId} (removed=${removed})`);
    await publishHome(userId);
  });

  /**
   * The Home model picker. Same resolution/saving rules as `/claude-model`; the
   * only difference is that the whole tab is republished instead of an
   * ephemeral message being replaced.
   */
  app.action(HOME_MODEL_SELECT_ACTION_ID, async ({ ack, body, action }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;

    const selected =
      (action as unknown as { selected_option?: { value?: string } | null })
        .selected_option?.value ?? "";
    const resolution = resolveModel({ flag: selected, policy: modelPolicy });

    if (!resolution.ok) {
      log(`App Home model selection rejected for user=${userId}`);
      await publishHome(userId);
      return;
    }

    try {
      await prefs.setModel(userId, resolution.model);
      log(`model preference saved for user=${userId} model=${resolution.model}`);
    } catch (err) {
      log(`could not save model preference for user=${userId}: ${publicErrorText(err)}`);
    }

    await publishHome(userId);
  });

  /**
   * The Home stats-footer picker. Same per-user preference as `!stats
   * on|off|full`; the whole tab is republished instead of an ephemeral message
   * being replaced.
   */
  app.action(HOME_STATS_SELECT_ACTION_ID, async ({ ack, body, action }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;

    const selected =
      (action as unknown as { selected_option?: { value?: string } | null })
        .selected_option?.value ?? "";

    if (!isFooterMode(selected)) {
      log(`App Home stats-footer selection rejected for user=${userId}`);
      await publishHome(userId);
      return;
    }

    try {
      await prefs.setFooter(userId, selected);
      log(`stats footer saved for user=${userId} mode=${selected}`);
    } catch (err) {
      log(`could not save footer preference for user=${userId}: ${publicErrorText(err)}`);
    }

    await publishHome(userId);
  });

  // -- slash commands -------------------------------------------------------

  app.command("/claude-login", async ({ ack, body, client: commandClient }) => {
    await ack();
    try {
      await commandClient.views.open({
        trigger_id: body.trigger_id,
        view: loginView(body.user_id, allowedCredentialTypes),
      });
    } catch (err) {
      log(`views.open failed: ${publicErrorText(err)}`);
      await directMessage(
        commandClient,
        body.user_id,
        "I couldn't open the login dialog. Please try `/claude-login` again.",
      ).catch(() => undefined);
    }
  });

  app.view(LOGIN_SUBMIT_CALLBACK, async ({ ack, body, view, client: viewClient }) => {
    const userId = body.user.id;
    const raw = view.state.values[TOKEN_BLOCK_ID]?.[TOKEN_ACTION_ID]?.value ?? "";
    const token = raw.trim();

    // The acknowledgement never repeats the submitted value: only fixed text
    // describing the expected shape.
    const problem = loginTokenError(token, allowedCredentialTypes);
    if (problem !== null) {
      await ack({
        response_action: "errors",
        errors: { [TOKEN_BLOCK_ID]: problem },
      });
      return;
    }

    await ack();

    const kind = classifyToken(token);
    if (kind === null) {
      // loginTokenError already validated the shape; this is unreachable but
      // keeps the type system honest without re-reading the token anywhere.
      return;
    }

    try {
      await users.setToken(userId, token);
      await directMessage(viewClient, userId, loginSavedText(kind));
      log(`credential stored for user=${userId} kind=${kind}`);
      // Home may have opened this modal, and either way it must reflect the
      // new credential on the next look.
      await publishHome(userId);
    } catch (err) {
      log(`failed to store credential for user=${userId}: ${publicErrorText(err)}`);
      await directMessage(viewClient, userId, LOGIN_STORE_FAILED_TEXT).catch(
        () => undefined,
      );
    }
  });

  app.command("/claude-logout", async ({ ack, body, respond }) => {
    await ack();
    const removed = await users.deleteToken(body.user_id).catch(() => false);
    await respond({
      response_type: "ephemeral",
      text: removed
        ? ":wave: Your stored Claude credential has been deleted."
        : "You don't have a stored Claude credential.",
    });
    log(`credential removed for user=${body.user_id} (existed=${removed})`);
    await publishHome(body.user_id);
  });

  app.command("/claude-reset", async ({ ack, body, respond }) => {
    await ack();
    const removed = await sessions.deleteAllForUser(body.user_id).catch(() => 0);
    await respond({
      response_type: "ephemeral",
      text:
        removed > 0
          ? `:rewind: Cleared ${removed} of your thread session(s). The next message starts fresh.`
          : "You have no stored thread sessions.",
    });
    log(`sessions reset for user=${body.user_id} (removed=${removed})`);
    await publishHome(body.user_id);
  });

  /**
   * `/claude-model` — no argument: show the picker; with an argument: save it.
   * The saved value is per Slack user and applies to every thread.
   */
  app.command("/claude-model", async ({ ack, body, respond }) => {
    await ack();

    const userId = body.user_id;
    const argument = (body.text ?? "").trim();
    const saved = prefs.getModel(userId);
    const current = saved ?? modelPolicy.defaultModel;

    if (argument.length === 0) {
      await respond({
        response_type: "ephemeral",
        text: modelCurrentText({
          current,
          usingDefault: saved === null,
          policy: modelPolicy,
        }),
        blocks: modelPickerBlocks(current, modelPolicy),
      });
      return;
    }

    if (isDefaultKeyword(argument)) {
      await prefs.clearModel(userId).catch((err: unknown) => {
        log(`could not clear model preference for user=${userId}: ${publicErrorText(err)}`);
      });
      await respond({
        response_type: "ephemeral",
        text: modelResetText(modelPolicy),
      });
      log(`model preference cleared for user=${userId}`);
      await publishHome(userId);
      return;
    }

    const resolution = resolveModel({ flag: argument, policy: modelPolicy });
    if (!resolution.ok) {
      await respond({
        response_type: "ephemeral",
        text: modelRejectionMessage(argument, modelPolicy, "command"),
      });
      return;
    }

    try {
      await prefs.setModel(userId, resolution.model);
    } catch (err) {
      log(`could not save model preference for user=${userId}: ${publicErrorText(err)}`);
      await respond({
        response_type: "ephemeral",
        text: ":warning: I couldn't save that. Please try `/claude-model` again.",
      });
      return;
    }

    await respond({
      response_type: "ephemeral",
      text: modelSavedText(resolution.model, modelPolicy),
    });
    log(`model preference saved for user=${userId} model=${resolution.model}`);
    await publishHome(userId);
  });

  // The static_select from `/claude-model` and the `!model` picker. The ack must
  // be immediate; the message is then edited in place through its response_url.
  // Block actions on an ephemeral message (`chat.postEphemeral`, as used by
  // `!model`) carry a response_url too, so `respond({ replace_original: true })`
  // edits that ephemeral message for its user only.
  app.action(MODEL_SELECT_ACTION_ID, async ({ ack, body, action, respond }) => {
    await ack();

    const userId = (body as { user?: { id?: string } }).user?.id ?? "";
    const selected =
      (action as unknown as { selected_option?: { value?: string } | null })
        .selected_option?.value ?? "";

    if (!isSafeSlackId(userId)) return;

    const resolution = resolveModel({ flag: selected, policy: modelPolicy });
    if (!resolution.ok) {
      await respond({
        response_type: "ephemeral",
        text: modelRejectionMessage(selected, modelPolicy, "command"),
      }).catch(() => undefined);
      return;
    }

    try {
      await prefs.setModel(userId, resolution.model);
    } catch (err) {
      log(`could not save model preference for user=${userId}: ${publicErrorText(err)}`);
      await respond({
        response_type: "ephemeral",
        text: ":warning: I couldn't save that. Please try `/claude-model` again.",
      }).catch(() => undefined);
      return;
    }

    log(`model preference saved for user=${userId} model=${resolution.model}`);

    try {
      // Replace the picker with the confirmation plus the updated picker, so
      // the ephemeral message never shows a stale selection.
      await respond({
        replace_original: true,
        response_type: "ephemeral",
        text: modelSavedText(resolution.model, modelPolicy),
        blocks: [
          {
            type: "section",
            text: { type: "mrkdwn", text: modelSavedText(resolution.model, modelPolicy) },
          },
          ...modelPickerBlocks(resolution.model, modelPolicy),
        ],
      });
    } catch (err) {
      // An expired response_url (an old message) cannot be replaced: confirm
      // in a DM instead of leaving the click unanswered.
      log(`could not update model picker: ${publicErrorText(err)}`);
      await directMessage(client, userId, modelSavedText(resolution.model, modelPolicy)).catch(
        () => undefined,
      );
    }

    await publishHome(userId);
  });

  // -- lifecycle ------------------------------------------------------------

  await app.start();

  try {
    const identity = await app.client.auth.test();
    botUserId = (identity.user_id as string | undefined) ?? "";
    botTeamId = identity.team_id ?? "";
    log(`connected as ${identity.user ?? "unknown"} (${botUserId || "unknown id"})`);
  } catch (err) {
    log(`auth.test failed: ${publicErrorText(err)}`);
  }

  log(
    `ready (model=${modelPolicy.defaultModel}, models=${modelPolicy.allowed.length}, allowedUsers=${
      allowedUsers.size === 0 ? "all" : allowedUsers.size
    }, credentials=${describeAllowedCredentialTypes(allowedCredentialTypes)}, activitySteps=${activitySteps}, stream=${streamResponses ? "on" : "off"}, nativeStream=${nativeStreaming ? "auto" : "off"}, statsFooter=${statsFooterMode}, showCost=${showCostMode}, admins=${adminUsers.size}, data=${DATA_DIR}, workspaces=${WORKSPACES_DIR})`,
  );

  const shutdown = async (signal: string): Promise<void> => {
    log(`received ${signal}, shutting down`);
    try {
      await app.stop();
    } catch {
      /* ignore */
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
