/** App Home and connector-management action wiring (identity from body.user.id). */

import type { App } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";

import { publicErrorText } from "./agent.js";
import type { ApprovalRegistry } from "./approvals.js";
import {
  MEMORY_CLEAR_CHANNEL_ACTION_ID,
  MEMORY_CLEAR_PERSONAL_ACTION_ID,
} from "./commandViews.js";
import type { CommandRuntime } from "./commandRuntime.js";
import type { CredentialType } from "./credentials.js";
import {
  CONNECTOR_ADD_BUTTON_ACTION_ID,
  CONNECTOR_ADD_SUBMIT_CALLBACK,
  CONNECTOR_REMOVE_ACTION_ID,
  CONNECTOR_TOGGLE_ACTION_ID,
  addConnectorModal,
  connectorPendingView,
  connectorResultView,
  parseConnectorModal,
} from "./connectorViews.js";
import type { SlackAccountDeps } from "./commandRuntime.js";
import {
  HOME_SLACK_CONNECT_ACTION_ID,
  HOME_SLACK_DISCONNECT_ACTION_ID,
  slackConnectMessage,
  slackDisconnectMessage,
} from "./slackConnect.js";
import { contextChannelId } from "./slackPrompts.js";
import {
  HOME_CONNECTOR_ADD_ACTION_ID,
  HOME_CONNECTOR_REMOVE_ACTION_ID,
  HOME_CONNECTOR_TOGGLE_ACTION_ID,
  HOME_CONNECT_ACTION_ID,
  HOME_DISCONNECT_ACTION_ID,
  HOME_EFFORT_SELECT_ACTION_ID,
  HOME_MEMORY_CLEAR_ACTION_ID,
  HOME_MEMORY_DELETE_ACTION_ID,
  HOME_MODEL_SELECT_ACTION_ID,
  HOME_RESET_ACTION_ID,
  HOME_SCHEDULE_DELETE_ACTION_ID,
  HOME_SCHEDULE_PAUSE_ACTION_ID,
  HOME_SCHEDULE_RESUME_ACTION_ID,
  HOME_STATS_SELECT_ACTION_ID,
  homeActor,
} from "./home.js";
import { loginView } from "./login.js";
import { MemoryStore, channelScope, personalScope } from "./memory.js";
import { checkChannelMemoryAccess } from "./memoryTools.js";
import type { SessionStore, UserStore } from "./store.js";
import { isSafeSlackId } from "./store.js";
import type { RunRegistry } from "./live.js";
import { logoutUser } from "./logout.js";
import type { ScheduleStore } from "./schedules.js";
import { SlackAccessLookup } from "./slackApi.js";
import { directMessage } from "./slackNotify.js";

export interface HomeActionsDeps {
  app: App;
  client: WebClient;
  runtime: CommandRuntime;
  users: UserStore;
  sessions: SessionStore;
  schedules: ScheduleStore;
  approvals: ApprovalRegistry;
  runs: RunRegistry;
  memory: MemoryStore;
  allowedCredentialTypes: Set<CredentialType>;
  schedulerRefresh: () => void;
  botIdentity: () => { userId: string; teamId: string; enterpriseId: string };
  /** Shared capacity queue: disconnect drops this user's queued runs. */
  runQueue?: { cancelUser(userId: string): number } | undefined;
  /** The user's own Slack account; omitted when the feature is off. */
  slack?: SlackAccountDeps | undefined;
  /**
   * Called when a user opens the Messages tab (agent view). The caller sets the
   * suggested prompts; failures must be swallowed there.
   */
  onMessagesTabOpened?: (
    args: { userId: string; channelId: string; contextChannelId: string | null },
  ) => void;
  log: (message: string) => void;
}

function actionValue(action: unknown): string {
  const value = (action as { value?: unknown } | null)?.value;
  return typeof value === "string" ? value : "";
}

function actionChannel(body: unknown): string {
  const channel = (body as { channel?: { id?: unknown } } | null)?.channel?.id;
  return typeof channel === "string" ? channel : "";
}

export function registerHomeActions(deps: HomeActionsDeps): void {
  const { app, client, runtime, users, sessions, schedules, memory, log } = deps;

  app.event("app_home_opened", async ({ event }) => {
    const opened = event as unknown as {
      user?: string;
      tab?: string;
      channel?: string;
      context?: unknown;
    };
    if (!opened.user) return;
    if (opened.tab === "messages") {
      // Agent view: this is how Slack tells us the Messages tab opened (it
      // replaces assistant_thread_started). Suggested prompts only; the Home
      // tab is not republished for this tab.
      if (deps.onMessagesTabOpened && opened.channel) {
        deps.onMessagesTabOpened({
          userId: opened.user,
          channelId: opened.channel,
          contextChannelId: contextChannelId(opened.context),
        });
      }
      return;
    }
    await runtime.publishHome(opened.user);
  });

  app.action(HOME_CONNECT_ACTION_ID, async ({ ack, body, client: actionClient }) => {
    await ack();
    const userId = homeActor(body);
    const triggerId = (body as { trigger_id?: string }).trigger_id;
    if (!userId || !triggerId) return;
    try {
      await actionClient.views.open({
        trigger_id: triggerId,
        view: loginView(userId, deps.allowedCredentialTypes),
      });
    } catch (err) {
      log(`views.open from App Home failed: ${publicErrorText(err)}`);
    }
  });

  app.action(HOME_DISCONNECT_ACTION_ID, async ({ ack, body }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;
    const result = await logoutUser({
      userId,
      users,
      schedules,
      approvals: deps.approvals,
      runs: deps.runs,
      ...(deps.runQueue ? { queue: deps.runQueue } : {}),
      // The Claude credential goes; a connected Slack account is a separate
      // thing and stays until its own Disconnect or /claude-logout.
    });
    if (result.pausedSchedules > 0) deps.schedulerRefresh();
    log(
      `credential removed from App Home for user=${userId} (existed=${result.removedCredential}, schedulesPaused=${result.pausedSchedules}, approvalsDenied=${result.deniedApprovals}, runsStopped=${result.stoppedRuns})`,
    );
    await runtime.publishHome(userId);
  });

  app.action(HOME_RESET_ACTION_ID, async ({ ack, body }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;
    const removed = await sessions.deleteAllForUser(userId).catch(() => 0);
    log(`sessions reset from App Home for user=${userId} (removed=${removed})`);
    await runtime.publishHome(userId);
  });

  app.action(HOME_MEMORY_DELETE_ACTION_ID, async ({ ack, body, action }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;
    const id = actionValue(action);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
    const removed = await memory.remove(personalScope(userId), id).catch(() => false);
    log(`memory note delete from App Home user=${userId} (removed=${removed})`);
    await runtime.publishHome(userId);
  });

  app.action(HOME_MEMORY_CLEAR_ACTION_ID, async ({ ack, body }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;
    const removed = await memory.clear(personalScope(userId)).catch(() => 0);
    log(`memory clear from App Home user=${userId} (removed=${removed})`);
    await runtime.publishHome(userId);
  });

  function scheduleAction(
    actionId: string,
    verb: "pause" | "resume" | "delete",
  ): void {
    app.action(actionId, async ({ ack, body, action }) => {
      await ack();
      const userId = homeActor(body);
      if (!userId) return;
      const id = actionValue(action);
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return;
      try {
        if (verb === "pause") await schedules.pause(id, userId);
        else if (verb === "resume") await schedules.resume(id, userId);
        else await schedules.delete(id, userId);
        deps.schedulerRefresh();
        log(`schedule ${verb} from App Home user=${userId} id=${id}`);
      } catch (err) {
        log(`could not ${verb} schedule ${id} for user=${userId}: ${publicErrorText(err)}`);
      }
      await runtime.publishHome(userId);
    });
  }
  scheduleAction(HOME_SCHEDULE_PAUSE_ACTION_ID, "pause");
  scheduleAction(HOME_SCHEDULE_RESUME_ACTION_ID, "resume");
  scheduleAction(HOME_SCHEDULE_DELETE_ACTION_ID, "delete");

  app.action(
    MEMORY_CLEAR_PERSONAL_ACTION_ID,
    async ({ ack, body, respond }) => {
      await ack();
      const userId = homeActor(body);
      if (!userId) return;
      const removed = await memory.clear(personalScope(userId)).catch(() => 0);
      await respond({
        response_type: "ephemeral",
        replace_original: true,
        text: `:wastebasket: Cleared ${removed} personal note(s).`,
      }).catch(() => undefined);
      await runtime.publishHome(userId);
    },
  );

  app.action(
    MEMORY_CLEAR_CHANNEL_ACTION_ID,
    async ({ ack, body, respond }) => {
      await ack();
      const userId = homeActor(body);
      const channel = actionChannel(body);
      if (!userId || !isSafeSlackId(channel)) return;
      const identity = deps.botIdentity();
      const access = new SlackAccessLookup(client, {
        teamId: identity.teamId,
        enterpriseId: identity.enterpriseId,
      });
      const decision = await checkChannelMemoryAccess(
        {
          userId,
          channel,
          channelType: channel.startsWith("D") ? "im" : "channel",
          signal: new AbortController().signal,
        },
        access,
      );
      if (!decision.allowed) {
        await respond({
          response_type: "ephemeral",
          replace_original: true,
          text: decision.reason ?? "Channel notes are not available here.",
        }).catch(() => undefined);
        return;
      }
      // Clearing channel notes can delete notes written by other members, so
      // it needs a verified workspace admin/owner.
      const admin = (await access.isWorkspaceAdmin(userId).catch(() => null)) === true;
      if (!admin) {
        await respond({
          response_type: "ephemeral",
          replace_original: true,
          text: "Only a workspace admin can clear all channel notes; members can remove their own notes instead.",
        }).catch(() => undefined);
        return;
      }
      const removed = await memory.clear(channelScope(channel)).catch(() => 0);
      await respond({
        response_type: "ephemeral",
        replace_original: true,
        text: `:wastebasket: Cleared ${removed} note(s) from this channel.`,
      }).catch(() => undefined);
    },
  );

  app.action(HOME_MODEL_SELECT_ACTION_ID, async ({ ack, body, action }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;
    const selected =
      (action as unknown as { selected_option?: { value?: string } | null }).selected_option
        ?.value ?? "";
    const result = await runtime.setModelFromSelection(userId, selected);
    if (!result.ok) log(`App Home model selection rejected for user=${userId}`);
    await runtime.publishHome(userId);
  });

  app.action(HOME_STATS_SELECT_ACTION_ID, async ({ ack, body, action }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;
    const selected =
      (action as unknown as { selected_option?: { value?: string } | null }).selected_option
        ?.value ?? "";
    await runtime.setFooterFromSelection(userId, selected);
    await runtime.publishHome(userId);
  });

  app.action(HOME_EFFORT_SELECT_ACTION_ID, async ({ ack, body, action, respond }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;
    const selected =
      (action as unknown as { selected_option?: { value?: string } | null }).selected_option
        ?.value ?? "";
    await runtime.setEffortFromSelection(
      userId,
      selected,
      respond as unknown as (message: Record<string, unknown>) => Promise<unknown>,
    );
  });

  // -- Slack account (hosted MCP tools) -------------------------------------

  /** The Connect link is private by construction: it goes to the bot's DM. */
  async function sendSlackConnectLink(userId: string): Promise<void> {
    const slack = deps.slack;
    if (!slack || !slack.enabled) return;
    const link = await slack.createConnectUrl(userId).catch((err: unknown) => {
      log(`could not create a Slack connect link for user=${userId}: ${publicErrorText(err)}`);
      return { ok: false as const, reason: "disabled" as const };
    });
    const message = slackConnectMessage(link);
    try {
      const opened = await client.conversations.open({ users: userId });
      const dm = opened.channel?.id;
      if (!dm) return;
      await client.chat.postMessage({ channel: dm, text: message.text, blocks: message.blocks });
      log(`Slack connect link sent to user=${userId} (DM)`);
    } catch (err) {
      log(`could not DM the Slack connect link to user=${userId}: ${publicErrorText(err)}`);
    }
  }

  app.action(HOME_SLACK_CONNECT_ACTION_ID, async ({ ack, body }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;
    await sendSlackConnectLink(userId);
  });

  app.action(HOME_SLACK_DISCONNECT_ACTION_ID, async ({ ack, body }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId || !deps.slack) return;
    const result = await deps.slack.disconnect(userId).catch((err: unknown) => {
      log(`could not disconnect Slack from App Home for user=${userId}: ${publicErrorText(err)}`);
      return null;
    });
    log(
      `Slack disconnect from App Home for user=${userId} (state=${result?.state ?? "error"}, removed=${result?.removed ?? false}, revoked=${result?.revoked ?? false})`,
    );
    // The action itself was acknowledged already, so the honest outcome goes in
    // a DM: a user who pressed Disconnect must know whether Slack confirmed it.
    if (result !== null && result.state !== "revoked" && result.state !== "none") {
      await directMessage(client, userId, slackDisconnectMessage(result)).catch(
        (err: unknown) => {
          log(`could not DM the Slack disconnect outcome to user=${userId}: ${publicErrorText(err)}`);
        },
      );
    }
    await runtime.publishHome(userId);
  });

  // -- connectors UI --------------------------------------------------------

  async function openConnectorModal(args: {
    userId: string;
    triggerId: string;
    openClient: WebClient;
  }): Promise<void> {
    if (!isSafeSlackId(args.userId)) return;
    try {
      await args.openClient.views.open({
        trigger_id: args.triggerId,
        view: addConnectorModal(),
      });
    } catch (err) {
      log(`views.open for add connector failed: ${publicErrorText(err)}`);
    }
  }

  app.action(HOME_CONNECTOR_ADD_ACTION_ID, async ({ ack, body, client: actionClient }) => {
    await ack();
    const userId = homeActor(body);
    const triggerId = (body as { trigger_id?: string }).trigger_id;
    if (!userId || !triggerId) return;
    await openConnectorModal({ userId, triggerId, openClient: actionClient });
  });

  app.action(CONNECTOR_ADD_BUTTON_ACTION_ID, async ({ ack, body, client: actionClient }) => {
    await ack();
    const userId = (body as { user?: { id?: string } }).user?.id ?? "";
    const triggerId = (body as { trigger_id?: string }).trigger_id;
    if (!isSafeSlackId(userId) || !triggerId) return;
    await openConnectorModal({ userId, triggerId, openClient: actionClient });
  });

  app.view(CONNECTOR_ADD_SUBMIT_CALLBACK, async ({ ack, body, view, client: viewClient }) => {
    const userId = body.user.id;
    const values = view.state.values as never;
    const viewId = (view as { id?: string }).id;
    // The URL's host is checked with DNS, which can take longer than Slack's 3
    // second acknowledgement window. Acknowledge with a pending view, then
    // update it with the outcome: the modal never closes on a failed check.
    await ack({ response_action: "update", view: connectorPendingView() });

    const update = async (next: ReturnType<typeof connectorResultView>): Promise<void> => {
      if (!viewId) return;
      await viewClient.views
        .update({ view_id: viewId, view: next })
        .catch((err: unknown) => {
          log(`views.update for add connector failed: ${publicErrorText(err)}`);
        });
    };

    const result = await runtime.addConnectorFromModal(userId, values);
    if (!result.ok) {
      log(`connector add rejected for user=${userId}`);
      await update(
        connectorResultView({
          ok: false,
          errors: result.errors,
          values: parseConnectorModal(values),
        }),
      );
      return;
    }
    log(`connector added from modal for user=${userId} name=${result.summary.name}`);
    await update(connectorResultView({ ok: true, name: result.summary.name }));
  });

  async function handleConnectorCardButton(args: {
    userId: string;
    id: string;
    toggle?: boolean;
    respond?: (message: Record<string, unknown>) => Promise<unknown>;
  }): Promise<void> {
    if (!isSafeSlackId(args.userId) || !args.id) return;
    const result = args.toggle
      ? await runtime.toggleConnectorById(args.userId, args.id)
      : await runtime.removeConnectorById(args.userId, args.id);
    if (!result.ok) log(`connector action failed for user=${args.userId}: ${result.message}`);
    if (args.respond) {
      const card = await runtime.connectorCardFor(args.userId);
      await args.respond({
        response_type: "ephemeral",
        replace_original: true,
        text: result.ok ? card.text : result.message,
        blocks: result.ok ? card.blocks : [],
      }).catch(() => undefined);
    }
  }

  app.action(CONNECTOR_TOGGLE_ACTION_ID, async ({ ack, body, action, respond }) => {
    await ack();
    const userId = (body as { user?: { id?: string } }).user?.id ?? "";
    await handleConnectorCardButton({
      userId,
      id: actionValue(action),
      toggle: true,
      respond,
    });
  });

  app.action(CONNECTOR_REMOVE_ACTION_ID, async ({ ack, body, action, respond }) => {
    await ack();
    const userId = (body as { user?: { id?: string } }).user?.id ?? "";
    await handleConnectorCardButton({
      userId,
      id: actionValue(action),
      respond,
    });
  });

  app.action(HOME_CONNECTOR_TOGGLE_ACTION_ID, async ({ ack, body, action }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;
    const result = await runtime.toggleConnectorById(userId, actionValue(action));
    if (!result.ok) log(`Home connector toggle failed for user=${userId}: ${result.message}`);
  });

  app.action(HOME_CONNECTOR_REMOVE_ACTION_ID, async ({ ack, body, action }) => {
    await ack();
    const userId = homeActor(body);
    if (!userId) return;
    const result = await runtime.removeConnectorById(userId, actionValue(action));
    if (!result.ok) log(`Home connector remove failed for user=${userId}: ${result.message}`);
  });
}
