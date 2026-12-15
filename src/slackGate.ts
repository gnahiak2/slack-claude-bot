/**
 * `ALLOWED_SLACK_USER_IDS` at the door.
 *
 * The allow list used to be enforced only on agent runs, so a user outside it
 * could still use slash commands, press buttons in the Home tab, open modals,
 * submit them, and send reactions. This Bolt middleware applies the list to
 * every inbound request: events (including `app_home_opened`), actions, modal
 * submissions and slash commands.
 *
 * Logging out and disconnecting stay available to everyone: an admin who
 * removes someone from the list must not leave them unable to delete the
 * credential the bot holds for them.
 */

import type { App } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";

import { HOME_DISCONNECT_ACTION_ID } from "./home.js";

export const ALLOWLIST_DENIED_TEXT =
  "Sorry — this bot is limited to an approved list of users. Ask an admin to add your Slack user ID.";

/** Commands and actions that remain available to everyone. */
export const EXEMPT_COMMANDS: ReadonlySet<string> = new Set(["/claude-logout"]);
export const EXEMPT_ACTIONS: ReadonlySet<string> = new Set([HOME_DISCONNECT_ACTION_ID]);

type Session = {
  user_id?: unknown;
  user?: { id?: unknown } | null;
  command?: unknown;
  actions?: Array<{ action_id?: unknown }> | null;
  action?: { action_id?: unknown } | null;
  event?: { user?: unknown; type?: unknown } | null;
  type?: unknown;
};

function asSession(body: unknown): Session {
  return typeof body === "object" && body !== null ? (body as Session) : {};
}

/**
 * The user a request belongs to, from Slack's own payload.
 *
 * Never from an action value or a modal field: those are client-controlled.
 * Slash commands carry `user_id`; actions and view payloads carry `user.id`;
 * events carry `event.user`.
 */
export function requestUserId(body: unknown): string | null {
  const session = asSession(body);
  if (typeof session.user_id === "string" && session.user_id.length > 0) {
    return session.user_id;
  }
  if (session.user && typeof session.user.id === "string" && session.user.id.length > 0) {
    return session.user.id;
  }
  const event = session.event;
  if (event && typeof event.user === "string" && event.user.length > 0) {
    return event.user;
  }
  return null;
}

/** True for the logout command, the Disconnect button and nothing else. */
export function isAllowlistExempt(body: unknown): boolean {
  const session = asSession(body);
  if (typeof session.command === "string" && EXEMPT_COMMANDS.has(session.command)) {
    return true;
  }
  const ids: string[] = [];
  if (Array.isArray(session.actions)) {
    for (const action of session.actions) {
      if (typeof action?.action_id === "string") ids.push(action.action_id);
    }
  }
  if (session.action && typeof session.action.action_id === "string") {
    ids.push(session.action.action_id);
  }
  return ids.some((id) => EXEMPT_ACTIONS.has(id));
}

/** Pure decision used by the middleware and its tests. */
export function allowRequest(args: {
  body: unknown;
  allowedUsers: ReadonlySet<string>;
}): { allowed: boolean; userId: string | null; exempt: boolean } {
  const userId = requestUserId(args.body);
  const exempt = isAllowlistExempt(args.body);
  if (args.allowedUsers.size === 0) return { allowed: true, userId, exempt };
  if (userId === null) return { allowed: true, userId, exempt };
  return {
    allowed: exempt || args.allowedUsers.has(userId),
    userId,
    exempt,
  };
}

interface GateArgs {
  body?: unknown;
  ack?: (response?: unknown) => Promise<unknown> | unknown;
  respond?: (message: unknown) => Promise<unknown> | unknown;
  client?: WebClient;
  next: () => Promise<unknown> | unknown;
}

/** Bolt middleware: deny everyone outside the allow list, before any handler. */
export function createAllowedUserGate(allowedUsers: ReadonlySet<string>) {
  return async ({ body, ack, respond, next }: GateArgs): Promise<void> => {
    const decision = allowRequest({ body, allowedUsers });
    if (decision.allowed) {
      await next();
      return;
    }

    const session = asSession(body);
    const isView = session.type === "view_submission" || session.type === "view_closed";
    const isEvent = session.type === "event_callback";

    try {
      if (isView) {
        // Close the modal instead of accepting input from a disallowed user.
        if (typeof ack === "function") await ack({ response_action: "clear" });
      } else if (!isEvent) {
        if (typeof ack === "function") await ack();
        if (typeof respond === "function") {
          await respond({ response_type: "ephemeral", text: ALLOWLIST_DENIED_TEXT });
        }
      }
    } catch {
      /* a failed acknowledgement must not crash the socket handler */
    }
    // Events are simply dropped: no reply, no work.
  };
}

/** Register the gate for every request type. */
export function registerAllowedUserGate(app: App, allowedUsers: ReadonlySet<string>): void {
  // `app.use` middleware args are a union of every payload shape; the gate only
  // touches body/ack/respond/next and handles each shape itself.
  app.use(
    createAllowedUserGate(allowedUsers) as unknown as Parameters<App["use"]>[0],
  );
}
