/** Slash commands (/claude-*) and the model/effort picker actions. */

import type { App } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";

import { publicErrorText } from "./agent.js";
import type { ApprovalRegistry } from "./approvals.js";
import type { CommandRuntime } from "./commandRuntime.js";
import { classifyToken, type CredentialType } from "./credentials.js";
import {
  LOGIN_STORE_FAILED_TEXT,
  LOGIN_SUBMIT_CALLBACK,
  TOKEN_ACTION_ID,
  TOKEN_BLOCK_ID,
  loginSavedText,
  loginTokenError,
  loginView,
} from "./login.js";
import {
  MODEL_SELECT_ACTION_ID,
  isDefaultKeyword,
  modelCurrentText,
  modelPickerBlocks,
  modelRejectionMessage,
  modelResetText,
  modelSavedText,
  resolveModel,
  type ModelPolicy,
} from "./models.js";
import type { RunRegistry } from "./live.js";
import type { SlackAccountDeps } from "./commandRuntime.js";
import { slackDisconnectMessage } from "./slackConnect.js";
import { logoutUser } from "./logout.js";
import type { PrefsStore } from "./prefs.js";
import type { ScheduleStore } from "./schedules.js";
import { directMessage } from "./slackNotify.js";
import type { SessionStore, UserStore } from "./store.js";
import { isSafeSlackId } from "./store.js";

export interface SlashCommandsDeps {
  app: App;
  client: WebClient;
  users: UserStore;
  sessions: SessionStore;
  prefs: PrefsStore;
  schedules: ScheduleStore;
  approvals: ApprovalRegistry;
  runs: RunRegistry;
  runtime: CommandRuntime;
  allowedCredentialTypes: Set<CredentialType>;
  modelPolicy: ModelPolicy;
  schedulerRefresh: () => void;
  /** Shared capacity queue: logout drops this user's queued runs. */
  runQueue?: { cancelUser(userId: string): number } | undefined;
  /** The user's own Slack account: logout revokes and deletes it too. */
  slack?: SlackAccountDeps | undefined;
  log: (message: string) => void;
}

export function registerSlashCommands(deps: SlashCommandsDeps): void {
  const { app, client, users, sessions, prefs, schedules, runtime, log } = deps;

  app.command("/claude-login", async ({ ack, body, client: commandClient }) => {
    await ack();
    try {
      await commandClient.views.open({
        trigger_id: body.trigger_id,
        view: loginView(body.user_id, deps.allowedCredentialTypes),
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
    const problem = loginTokenError(token, deps.allowedCredentialTypes);
    if (problem !== null) {
      await ack({
        response_action: "errors",
        errors: { [TOKEN_BLOCK_ID]: problem },
      });
      return;
    }
    await ack();
    const kind = classifyToken(token);
    if (kind === null) return;
    try {
      await users.setToken(userId, token);
      await directMessage(viewClient, userId, loginSavedText(kind));
      log(`credential stored for user=${userId} kind=${kind}`);
      await runtime.publishHome(userId);
    } catch (err) {
      log(`failed to store credential for user=${userId}: ${publicErrorText(err)}`);
      await directMessage(viewClient, userId, LOGIN_STORE_FAILED_TEXT).catch(() => undefined);
    }
  });

  app.command("/claude-logout", async ({ ack, body, respond }) => {
    await ack();
    const result = await logoutUser({
      userId: body.user_id,
      users,
      schedules,
      approvals: deps.approvals,
      runs: deps.runs,
      ...(deps.runQueue ? { queue: deps.runQueue } : {}),
      ...(deps.slack ? { slack: deps.slack } : {}),
    });
    if (result.pausedSchedules > 0) deps.schedulerRefresh();
    const lines: string[] = [
      result.removedCredential
        ? ":wave: Your stored Claude credential has been deleted."
        : "You don't have a stored Claude credential.",
    ];
    if (result.slack !== null && result.slack.state !== "none") {
      lines.push(`:disconnect: ${slackDisconnectMessage(result.slack)}`);
    }
    if (result.pausedSchedules > 0) {
      lines.push(
        `:pause_button: Paused ${result.pausedSchedules} of your scheduled task(s). Resume them with \`!tasks resume <id>\` after connecting again.`,
      );
    }
    if (result.deniedApprovals > 0) {
      lines.push(
        `:x: Cancelled ${result.deniedApprovals} pending approval${result.deniedApprovals === 1 ? "" : "s"} or question${result.deniedApprovals === 1 ? "" : "s"}.`,
      );
    }
    if (result.stoppedRuns > 0 || result.cancelledQueued > 0) {
      const total = result.stoppedRuns + result.cancelledQueued;
      lines.push(
        `:octagonal_sign: Stopped ${total} running or queued task${total === 1 ? "" : "s"}.`,
      );
    }
    await respond({ response_type: "ephemeral", text: lines.join("\n") });
    log(
      `credential removed for user=${body.user_id} (existed=${result.removedCredential}, schedulesPaused=${result.pausedSchedules}, approvalsDenied=${result.deniedApprovals}, runsStopped=${result.stoppedRuns})`,
    );
    await runtime.publishHome(body.user_id);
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
    await runtime.publishHome(body.user_id);
  });

  app.command("/claude-model", async ({ ack, body, respond }) => {
    await ack();
    const userId = body.user_id;
    const argument = (body.text ?? "").trim();
    const saved = prefs.getModel(userId);
    const current = saved ?? deps.modelPolicy.defaultModel;
    if (argument.length === 0) {
      await respond({
        response_type: "ephemeral",
        text: modelCurrentText({
          current,
          usingDefault: saved === null,
          policy: deps.modelPolicy,
        }),
        blocks: modelPickerBlocks(current, deps.modelPolicy),
      });
      return;
    }
    if (isDefaultKeyword(argument)) {
      await prefs.clearModel(userId).catch((err: unknown) => {
        log(`could not clear model preference for user=${userId}: ${publicErrorText(err)}`);
      });
      await respond({ response_type: "ephemeral", text: modelResetText(deps.modelPolicy) });
      await runtime.publishHome(userId);
      return;
    }
    const resolution = resolveModel({ flag: argument, policy: deps.modelPolicy });
    if (!resolution.ok) {
      await respond({
        response_type: "ephemeral",
        text: modelRejectionMessage(argument, deps.modelPolicy, "command"),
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
      text: modelSavedText(resolution.model, deps.modelPolicy),
    });
    log(`model preference saved for user=${userId} model=${resolution.model}`);
    await runtime.publishHome(userId);
  });

  app.action(MODEL_SELECT_ACTION_ID, async ({ ack, body, action, respond }) => {
    await ack();
    const userId = (body as { user?: { id?: string } }).user?.id ?? "";
    const selected =
      (action as unknown as { selected_option?: { value?: string } | null }).selected_option
        ?.value ?? "";
    if (!isSafeSlackId(userId)) return;
    const result = await runtime.setModelFromSelection(userId, selected);
    if (!result.ok) {
      await respond({
        response_type: "ephemeral",
        text: result.text || modelRejectionMessage(selected, deps.modelPolicy, "command"),
      }).catch(() => undefined);
      return;
    }
    try {
      await respond({
        replace_original: true,
        response_type: "ephemeral",
        text: result.text,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: result.text } },
          ...modelPickerBlocks(selected, deps.modelPolicy),
        ],
      });
    } catch (err) {
      log(`could not update model picker: ${publicErrorText(err)}`);
      await directMessage(client, userId, result.text).catch(() => undefined);
    }
    await runtime.publishHome(userId);
  });

  app.action("claude_effort_select", async ({ ack, body, action, respond }) => {
    await ack();
    const userId = (body as { user?: { id?: string } }).user?.id ?? "";
    const selected =
      (action as unknown as { selected_option?: { value?: string } | null }).selected_option
        ?.value ?? "";
    await runtime.setEffortFromSelection(
      userId,
      selected,
      respond as unknown as (message: Record<string, unknown>) => Promise<unknown>,
    );
  });
}

