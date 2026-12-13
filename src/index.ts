import { App, LogLevel } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import { promises as fs } from "node:fs";
import path from "node:path";

import { publicErrorText, runQuery } from "./agent.js";
import {
  classifyToken,
  describeAllowedCredentialTypes,
  describeCredentialKind,
  disallowedCredentialMessage,
  isCredentialTypeAllowed,
  parseAllowedCredentialTypes,
} from "./credentials.js";
import { DedupeStore } from "./dedupe.js";
import { classifyError, failureMessage } from "./errors.js";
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
  agentSandboxAvailable,
  ensureAgentDirs,
  type AgentDirs,
  prepareRuntimeDirs,
} from "./privileges.js";
import { redact, registerSecret } from "./redact.js";
import { loadRuntimeSecrets } from "./secrets.js";
import { markdownToMrkdwn, splitForSlack } from "./slackFormat.js";
import {
  buildThreadContext,
  type SlackThreadMessage,
} from "./threadContext.js";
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

const PLACEHOLDER = ":hourglass_flowing_sand: thinking…";
const STATUS_MIN_INTERVAL_MS = 2000;
const THREAD_CONTEXT_MAX_CHARS = 20_000;
const THREAD_REPLY_PAGE_LIMIT = 50;
const THREAD_REPLY_MAX_PAGES = 6;

const DATA_DIR = path.resolve(process.env.DATA_DIR ?? "data");
const WORKSPACES_DIR = path.resolve(process.env.WORKSPACES_DIR ?? "workspaces");
const MODEL = process.env.CLAUDE_MODEL?.trim() || "claude-opus-5-5";
const USERS_FILE = path.join(DATA_DIR, "users.json");
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");
const UIDS_FILE = path.join(DATA_DIR, "uids.json");
const DEDUPE_FILE = path.join(DATA_DIR, "dedupe.json");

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
  const raw = process.env.ALLOWED_SLACK_USER_IDS ?? "";
  return new Set(
    raw
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  );
}

/** Strip a bot mention like `<@U123>` / `<@U123|bot>` from message text. */
function stripMention(text: string, botUserId: string): string {
  if (!botUserId) return text.trim();
  const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mention = new RegExp(`<@${escaped}(?:\\|[^>]*)?>`, "g");
  return text
    .replace(mention, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** One line per attached file for the prompt. */
function describeUploads(ts: string, saved: SavedUpload[]): string {
  const parts = saved.map(
    (file) => `${file.relPath} (${file.mimetype}, ${formatBytes(file.size)})`,
  );
  return `The user attached files: ${parts.join(", ")}`;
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

async function replaceMessage(
  client: WebClient,
  channel: string,
  ts: string,
  text: string,
): Promise<boolean> {
  try {
    await client.chat.update({ channel, ts, text });
    return true;
  } catch (err) {
    log(`chat.update failed: ${publicErrorText(err)}`);
    return false;
  }
}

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
  let botUserId = "";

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
    text: string;
    files: SlackFileLike[];
  }): Promise<void> {
    const { userId, channel, threadTs, triggerTs, text, files } = args;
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

    const body = text.trim().length > 0
      ? text.trim()
      : "Look at the attached file(s).";
    promptParts.push(body);

    if (uploads.length > 0) promptParts.push(describeUploads(triggerTs, uploads));
    if (notes.length > 0) {
      promptParts.push(`Attachment notes: ${notes.join(" ")}`);
    }
    const prompt = promptParts.join("\n\n");

    let placeholderTs: string | null = null;
    let lastStatusAt = 0;
    let statusChain: Promise<unknown> = Promise.resolve();

    const onStatus = (status: string): void => {
      const ts = placeholderTs;
      if (!ts) return;
      const now = Date.now();
      if (now - lastStatusAt < STATUS_MIN_INTERVAL_MS) return;
      lastStatusAt = now;
      // Serialize updates so they can never land out of order.
      statusChain = statusChain
        .then(() =>
          replaceMessage(client, channel, ts, `:hourglass_flowing_sand: ${status}…`),
        )
        .catch(() => undefined);
    };

    try {
      placeholderTs = await postInThread(client, channel, threadTs, PLACEHOLDER);

      const result = await runQuery({
        prompt,
        agent,
        token,
        model: MODEL,
        resumeSessionId: existing?.sessionId ?? null,
        onStatus,
      });

      await statusChain;

      if (result.sessionId && result.ok) {
        await sessions.set(key, result.sessionId, userId);
        log(
          `thread ${threadKey} ok user=${userId} uid=${uid} session=${result.sessionId.slice(0, 8)} cost=${
            result.totalCostUsd ?? "?"
          }`,
        );
      }

      if (!result.ok) {
        const detail = publicErrorText(new Error(result.text));
        const failureText = failureMessage(
          result.errorKind,
          detail,
          describeCredentialKind(credentialKind),
        );
        const updated = placeholderTs
          ? await replaceMessage(client, channel, placeholderTs, failureText)
          : false;
        if (!updated) await postInThread(client, channel, threadTs, failureText);
        return;
      }

      // Claude's answer is redacted too: the agent env holds this user's token,
      // and a reply must never echo it into a channel.
      const mrkdwn = markdownToMrkdwn(redact(result.text));
      const chunks = splitForSlack(mrkdwn);
      const first = chunks[0] ?? "(Claude returned an empty response.)";

      const updated = placeholderTs
        ? await replaceMessage(client, channel, placeholderTs, first)
        : false;
      if (!updated) await postInThread(client, channel, threadTs, first);

      for (const chunk of chunks.slice(1)) {
        await postInThread(client, channel, threadTs, chunk);
      }
    } catch (err) {
      const raw = publicErrorText(err);
      const failureText = failureMessage(
        classifyError(raw),
        raw,
        describeCredentialKind(credentialKind),
      );
      const updated = placeholderTs
        ? await replaceMessage(client, channel, placeholderTs, failureText)
        : false;
      if (!updated) {
        await postInThread(client, channel, threadTs, failureText).catch(() => undefined);
      }
      log(`thread ${threadKey} failed user=${userId}: ${raw}`);
    }
  }

  function toPrompt(args: {
    userId: string | undefined;
    channel: string;
    threadTs: string;
    triggerTs: string;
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
        text,
        files,
      }),
    ).catch((err: unknown) => {
      log(`thread ${queueKey} unhandled failure: ${publicErrorText(err)}`);
    });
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

  app.event("app_mention", async ({ event }) => {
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
      text,
      files,
    });
  });

  app.event("message", async ({ event }) => {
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

    // DMs only. Plain messages and user file uploads are accepted; edits,
    // joins and other subtypes are ignored.
    if (message.channel_type !== "im") return;
    if (message.subtype !== undefined && message.subtype !== "file_share") return;
    if (message.bot_id) return;
    if (!message.user) return;
    if (botUserId && message.user === botUserId) return;

    if (!(await claimDelivery(message.channel, message.ts))) return;

    const threadTs = message.thread_ts ?? message.ts;
    const files = message.files ?? [];

    // An @mention inside a DM also fires app_mention; whichever handler wins
    // the dedupe claim processes it, so strip the mention here too.
    const text = stripMention(message.text ?? "", botUserId);

    await toPrompt({
      userId: message.user,
      channel: message.channel,
      threadTs,
      triggerTs: message.ts,
      text,
      files,
    });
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
  });

  // -- lifecycle ------------------------------------------------------------

  await app.start();

  try {
    const identity = await app.client.auth.test();
    botUserId = (identity.user_id as string | undefined) ?? "";
    log(`connected as ${identity.user ?? "unknown"} (${botUserId || "unknown id"})`);
  } catch (err) {
    log(`auth.test failed: ${publicErrorText(err)}`);
  }

  log(
    `ready (model=${MODEL}, allowedUsers=${
      allowedUsers.size === 0 ? "all" : allowedUsers.size
    }, credentials=${describeAllowedCredentialTypes(allowedCredentialTypes)}, data=${DATA_DIR}, workspaces=${WORKSPACES_DIR})`,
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
