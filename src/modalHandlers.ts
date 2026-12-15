/** Modal and modal-button interactions: ask_user and channel settings. */

import type { App } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";

import { publicErrorText } from "./agent.js";
import type { ApprovalRegistry } from "./approvals.js";
import {
  ASK_USER_CANCEL_ACTION_ID,
  ASK_USER_OPEN_ACTION_ID,
  ASK_USER_SUBMIT_CALLBACK,
  askUserModal,
  parseAskUserSubmission,
  type AskQuestion,
} from "./askUser.js";
import { CONFIGURE_SUBMIT_CALLBACK } from "./channelPolicy.js";
import { CONFIGURE_ACTION_ID } from "./channelPolicy.js";
import type { CommandRuntime } from "./commandRuntime.js";
import { directMessage } from "./slackNotify.js";
import { isSafeSlackId } from "./store.js";

export interface ModalHandlersDeps {
  app: App;
  client: WebClient;
  runtime: CommandRuntime;
  approvals: ApprovalRegistry;
  log: (message: string) => void;
}

/**
 * Wait for a validation promise, but never longer than Slack's three second
 * acknowledgement window. `null` means "still checking": the caller returns an
 * error so the modal stays open instead of closing on an unknown result.
 */
async function withinAckWindow<T>(promise: Promise<T>, ms = 2500): Promise<T | null> {
  let timer: NodeJS.Timeout | null = null;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The block_id of the first input block in a submitted view. */
export function firstInputBlockId(view: unknown, fallback: string): string {
  const blocks = (view as { blocks?: Array<{ type?: string; block_id?: string }> } | null)
    ?.blocks;
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (block?.type === "input" && typeof block.block_id === "string") {
        return block.block_id;
      }
    }
  }
  return fallback;
}

/**
 * Turn a handler's error map into a `response_action: "errors"` reply.
 *
 * Slack only shows an error on a block that exists in the submitted view, so
 * each key is checked against the view's input block ids; unknown keys fall
 * back to the first input block instead of being silently dropped (which would
 * close the modal and lose the user's input).
 */
export function validationErrorResponse(
  view: unknown,
  errors: Record<string, string>,
): { response_action: "errors"; errors: Record<string, string> } {
  const blocks = (view as { blocks?: Array<{ type?: string; block_id?: string }> } | null)
    ?.blocks;
  const inputIds = new Set(
    Array.isArray(blocks)
      ? blocks
          .filter((block) => block?.type === "input" && typeof block.block_id === "string")
          .map((block) => block.block_id as string)
      : [],
  );
  const fallback = firstInputBlockId(view, [...inputIds][0] ?? "error");
  const out: Record<string, string> = {};
  for (const [block, message] of Object.entries(errors)) {
    const key = inputIds.has(block) ? block : fallback;
    if (out[key] === undefined) out[key] = message.slice(0, 300);
  }
  if (Object.keys(out).length === 0) out[fallback] = "That didn't save.";
  return { response_action: "errors", errors: out };
}

export function registerModalHandlers(deps: ModalHandlersDeps): void {
  const { app, runtime, approvals, log } = deps;

  app.action(ASK_USER_OPEN_ACTION_ID, async ({ ack, body, action, client: actionClient }) => {
    await ack();
    const userId = (body as { user?: { id?: string } }).user?.id ?? "";
    const id = (action as { value?: string }).value ?? "";
    const triggerId = (body as { trigger_id?: string }).trigger_id;
    if (!isSafeSlackId(userId) || !triggerId) return;
    const pending = approvals.getClarification(id, userId);
    if (!pending.ok) {
      if (pending.outcome === "not-yours") {
        await directMessage(
          actionClient,
          userId,
          "Only the person Claude asked can answer these questions.",
        ).catch(() => undefined);
      }
      return;
    }
    try {
      await actionClient.views.open({
        trigger_id: triggerId,
        view: askUserModal({ id, questions: pending.payload as AskQuestion[] }),
      });
    } catch (err) {
      log(`views.open for ask_user failed: ${publicErrorText(err)}`);
    }
  });

  app.action(ASK_USER_CANCEL_ACTION_ID, async ({ ack, body, action }) => {
    await ack();
    const userId = (body as { user?: { id?: string } }).user?.id ?? "";
    const id = (action as { value?: string }).value ?? "";
    approvals.cancelClarification(id, userId);
  });

  app.view(ASK_USER_SUBMIT_CALLBACK, async ({ ack, body, view }) => {
    const userId = body.user.id;
    const id = view.private_metadata ?? "";
    const pending = approvals.getClarification(id, userId);
    const firstBlock = firstInputBlockId(view, "question");
    if (!pending.ok) {
      await ack({
        response_action: "errors",
        errors: { [firstBlock]: "This question is no longer open." },
      });
      return;
    }
    const questions = pending.payload as AskQuestion[];
    const answers = parseAskUserSubmission(questions, view.state.values as never);
    // Validate before closing: an empty submission would waste the model's
    // question. The card's Skip button remains the way to decline.
    const parsed = (answers as { answers?: Array<{ selected: string[]; text: string | null }> })
      .answers;
    const answered =
      Array.isArray(parsed) &&
      parsed.some((entry) => entry.selected.length > 0 || entry.text !== null);
    if (!answered) {
      await ack({
        response_action: "errors",
        errors: {
          [firstBlock]:
            "Choose an option or type an answer. To decline instead, press Skip on the card (or Cancel here).",
        },
      });
      return;
    }
    await ack();
    approvals.answerClarification(id, userId, answers);
  });

  app.action(CONFIGURE_ACTION_ID, async ({ ack, body, action, respond, client: actionClient }) => {
    await ack();
    const userId = (body as { user?: { id?: string } }).user?.id ?? "";
    const channel = (action as { value?: string }).value ?? "";
    const triggerId = (body as { trigger_id?: string }).trigger_id;
    if (!triggerId || !isSafeSlackId(userId) || !isSafeSlackId(channel)) return;
    const opened = await runtime.openConfigureModal({
      userId,
      channel,
      triggerId,
      openClient: actionClient,
    });
    if (!opened.ok) {
      await respond({
        response_type: "ephemeral",
        text: opened.message ?? "I couldn't open the channel settings.",
      }).catch(() => undefined);
    }
  });

  app.view(CONFIGURE_SUBMIT_CALLBACK, async ({ ack, body, view }) => {
    const userId = body.user.id;
    const channel = view.private_metadata ?? "";
    const fallbackBlock = firstInputBlockId(view, "claude_cfg_participation");
    // Validate before closing and return errors through the acknowledgement,
    // which keeps the modal open and highlights the field. The checks include
    // Slack API calls, so a slow answer fails closed with an error instead of
    // a late acknowledgement.
    let result: Awaited<ReturnType<CommandRuntime["submitConfigure"]>> | null;
    try {
      result = await withinAckWindow(
        runtime.submitConfigure({
          userId,
          channel,
          values: view.state.values as never,
        }),
      );
    } catch (err) {
      log(`channel settings submission failed: ${publicErrorText(err)}`);
      result = null;
    }
    if (result === null) {
      await ack({
        response_action: "errors",
        errors: {
          [fallbackBlock]:
            "This is taking longer than expected, so nothing was closed. Try again.",
        },
      });
      return;
    }
    if (!result.ok) {
      await ack(validationErrorResponse(view, result.errors));
      return;
    }
    await ack();
  });
}
