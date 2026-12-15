/**
 * Clarifying questions: the in-process `ask_user` MCP tool (never the CLI's
 * built-in AskUserQuestion, which has no Slack UI here).
 *
 * The tool posts a small "Answer questions" card in the current thread. When
 * the requester presses the button, Slack sends a `trigger_id` and the bot opens
 * a modal with the questions (1-4 questions, 2-4 options each, optional
 * multi-select, optional free text). Submission goes back through the same
 * ApprovalRegistry rules: requester only, single use, 10 minute timeout, and
 * cancelled by Stop (the run's AbortSignal).
 *
 * Subagents cannot call it (the PreToolUse hook denies every mcp__slack tool
 * from subagents) and scheduled runs do not get the tool at all.
 */

import { tool } from "@anthropic-ai/claude-agent-sdk";
import type { SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import type { types } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import { z } from "zod";

import type { ApprovalRegistry } from "./approvals.js";
import { CLARIFICATION_TIMEOUT_MS } from "./approvals.js";
import type { AccessLookup } from "./slackAccess.js";
import { callWithRetry } from "./slackApi.js";
import { neutraliseMentions } from "./slackText.js";
import { errorResult, textResult, toolErrorText } from "./toolSupport.js";

export const ASK_USER_OPEN_ACTION_ID = "claude_ask_user_open";
export const ASK_USER_CANCEL_ACTION_ID = "claude_ask_user_cancel";
export const ASK_USER_SUBMIT_CALLBACK = "claude_ask_user_submit";

export const ASK_USER_MAX_QUESTIONS = 4;
export const ASK_USER_MIN_OPTIONS = 2;
export const ASK_USER_MAX_OPTIONS = 4;
export const ASK_USER_QUESTION_MAX_CHARS = 300;
export const ASK_USER_OPTION_MAX_CHARS = 100;
export const ASK_USER_HEADER_MAX_CHARS = 40;

export interface AskOption {
  label: string;
  description?: string;
}

export interface AskQuestion {
  question: string;
  header?: string;
  options: AskOption[];
  multiSelect: boolean;
  allowFreeText: boolean;
}

export type NormalizedQuestions =
  | { ok: true; questions: AskQuestion[] }
  | { ok: false; reason: string };

function cleanString(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Validate and bound model-supplied questions before they reach a modal. */
export function normalizeQuestions(raw: unknown): NormalizedQuestions {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: "Ask between 1 and 4 questions." };
  }
  if (raw.length > ASK_USER_MAX_QUESTIONS) {
    return { ok: false, reason: `At most ${ASK_USER_MAX_QUESTIONS} questions are allowed.` };
  }
  const questions: AskQuestion[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (typeof item !== "object" || item === null) {
      return { ok: false, reason: `Question ${index + 1} is malformed.` };
    }
    const record = item as Record<string, unknown>;
    const question = cleanString(record.question, ASK_USER_QUESTION_MAX_CHARS);
    if (question.length === 0) {
      return { ok: false, reason: `Question ${index + 1} needs text.` };
    }
    const rawOptions = record.options;
    if (!Array.isArray(rawOptions)) {
      return { ok: false, reason: `Question ${index + 1} needs 2 to 4 options.` };
    }
    if (
      rawOptions.length < ASK_USER_MIN_OPTIONS ||
      rawOptions.length > ASK_USER_MAX_OPTIONS
    ) {
      return {
        ok: false,
        reason: `Question ${index + 1} must have ${ASK_USER_MIN_OPTIONS}-${ASK_USER_MAX_OPTIONS} options.`,
      };
    }
    const options: AskOption[] = [];
    for (const rawOption of rawOptions) {
      if (typeof rawOption !== "object" || rawOption === null) {
        return { ok: false, reason: `Question ${index + 1} has a malformed option.` };
      }
      const option = rawOption as Record<string, unknown>;
      const label = cleanString(option.label, ASK_USER_OPTION_MAX_CHARS);
      if (label.length === 0) {
        return { ok: false, reason: `Question ${index + 1} has an option without a label.` };
      }
      const description = cleanString(option.description, 200);
      options.push(description.length > 0 ? { label, description } : { label });
    }
    const header = cleanString(record.header, ASK_USER_HEADER_MAX_CHARS);
    questions.push({
      question,
      ...(header.length > 0 ? { header } : {}),
      options,
      multiSelect: record.multiSelect === true,
      allowFreeText: record.allowFreeText === true || record.freeText === true,
    });
  }
  return { ok: true, questions };
}

function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * One question as mrkdwn. Every model-supplied string (question, label,
 * description) is escaped before it enters a text object: an unescaped `<`
 * could ping a channel (`<!channel>`) or forge a link in a message the bot
 * posts. Mention neutralisation runs first as a second line of defence.
 */
function questionSummary(question: AskQuestion): string {
  const selected = `${question.multiSelect ? "checkboxes" : "one choice"}${question.allowFreeText ? " or free text" : ""}`;
  const line = (text: string): string => escapeMrkdwn(neutraliseMentions(text).text);
  const lines = question.options.map(
    (option, index) =>
      `${index + 1}. ${line(option.label)}${option.description ? ` — ${line(option.description)}` : ""}`,
  );
  return `• *${line(question.question)}* (${selected})\n${lines.join("\n")}`;
}

/** The card posted in the thread that opens the modal. */
export function askUserBlocks(args: {
  id: string;
  requesterId: string;
  questions: AskQuestion[];
}): types.KnownBlock[] {
  const body = args.questions.map(questionSummary).join("\n\n");
  const blocks: types.KnownBlock[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          `*Claude has ${args.questions.length === 1 ? "a question" : `${args.questions.length} questions`} for <@${args.requesterId}>*\n` +
          `Only they can answer. This asks for a reply within ${Math.round(CLARIFICATION_TIMEOUT_MS / 60000)} minutes.`,
      },
    },
    {
      type: "section",
      text: { type: "mrkdwn", text: body.slice(0, 2900) },
    },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: ASK_USER_OPEN_ACTION_ID,
          style: "primary",
          text: { type: "plain_text", text: "Answer questions" },
          value: args.id,
        },
        {
          type: "button",
          action_id: ASK_USER_CANCEL_ACTION_ID,
          style: "danger",
          text: { type: "plain_text", text: "Skip" },
          value: args.id,
        },
      ],
    },
  ];
  return blocks;
}

export function askUserFallbackText(count: number): string {
  return `Claude has ${count} question${count === 1 ? "" : "s"} for you`;
}

function optionValue(index: number): string {
  return `opt_${index}`;
}

/** Modal view for the requester's answer. */
export function askUserModal(args: {
  id: string;
  questions: AskQuestion[];
}): types.ModalView {
  const blocks: types.KnownBlock[] = [];
  args.questions.forEach((question, index) => {
    const title = question.header ?? `Question ${index + 1}`;
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${index + 1}. ${escapeMrkdwn(question.question)}*`,
      },
    });
    const options = question.options.map((option, optionIndex) => ({
      text: {
        type: "plain_text" as const,
        text: `${option.label}${option.description ? ` — ${option.description}` : ""}`.slice(
          0,
          75,
        ),
      },
      value: optionValue(optionIndex),
    }));
    const element: types.InputBlock["element"] = question.multiSelect
      ? {
          type: "checkboxes",
          action_id: `q${index}_choose`,
          options,
        }
      : {
          type: "radio_buttons",
          action_id: `q${index}_choose`,
          options,
        };
    blocks.push({
      type: "input",
      block_id: `q${index}_options`,
      optional: true,
      label: { type: "plain_text", text: title.slice(0, 75) },
      element,
    });
    if (question.allowFreeText) {
      blocks.push({
        type: "input",
        block_id: `q${index}_text`,
        optional: true,
        label: { type: "plain_text", text: "Free text / other" },
        element: {
          type: "plain_text_input",
          action_id: `q${index}_free`,
          multiline: false,
          max_length: 1000,
        },
      });
    }
  });

  return {
    type: "modal",
    callback_id: ASK_USER_SUBMIT_CALLBACK,
    private_metadata: args.id,
    title: { type: "plain_text", text: "Claude has a question" },
    submit: { type: "plain_text", text: "Submit answers" },
    close: { type: "plain_text", text: "Cancel" },
    blocks,
  };
}

export interface ParsedAnswer {
  question: string;
  selected: string[];
  text: string | null;
}

/** Read the modal state back into answers keyed by question index. */
export function parseAskUserSubmission(
  questions: AskQuestion[],
  values: Record<
    string,
    Record<
      string,
      {
        value?: string | null;
        selected_options?: Array<{ value?: string }> | null;
        selected_option?: { value?: string } | null;
      }
    >
  >,
): Record<string, unknown> {
  const answers: ParsedAnswer[] = [];
  questions.forEach((question, index) => {
    const block = values[`q${index}_options`]?.[`q${index}_choose`];
    const selectedValues: string[] = [];
    if (block?.selected_option?.value) selectedValues.push(block.selected_option.value);
    if (Array.isArray(block?.selected_options)) {
      for (const option of block.selected_options) {
        if (typeof option?.value === "string") selectedValues.push(option.value);
      }
    }
    const selected = selectedValues
      .map((value) => {
        const match = /^opt_(\d+)$/.exec(value);
        if (!match) return null;
        const option = question.options[Number(match[1])];
        return option ? option.label : null;
      })
      .filter((label): label is string => label !== null);

    const rawText = values[`q${index}_text`]?.[`q${index}_free`]?.value;
    const text =
      typeof rawText === "string" && rawText.trim().length > 0
        ? rawText.trim().slice(0, 2000)
        : null;
    answers.push({ question: question.question, selected, text });
  });
  return { answers };
}

export interface AskUserToolDeps {
  client: WebClient;
  approvals: ApprovalRegistry;
  signal: AbortSignal;
  context: {
    userId: string;
    channel: string;
    threadTs: string;
  };
  access?: AccessLookup;
  log?: (message: string) => void;
}

export function createAskUserTool(deps: AskUserToolDeps): SdkMcpToolDefinition<any> {
  const { client, approvals, signal, context: run } = deps;

  return tool(
    "ask_user",
    "Ask the requester up to 4 clarifying questions through a Slack modal. Each question has 2-4 options, with optional multi-select and optional free text. Only the requester can answer; it expires after 10 minutes and stops when the run is stopped.",
    {
      questions: z
        .array(
          z.object({
            question: z.string().min(1).max(ASK_USER_QUESTION_MAX_CHARS),
            header: z.string().max(ASK_USER_HEADER_MAX_CHARS).optional(),
            options: z
              .array(
                z.object({
                  label: z.string().min(1).max(ASK_USER_OPTION_MAX_CHARS),
                  description: z.string().max(200).optional(),
                }),
              )
              .min(ASK_USER_MIN_OPTIONS)
              .max(ASK_USER_MAX_OPTIONS),
            multiSelect: z.boolean().optional(),
            allowFreeText: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(ASK_USER_MAX_QUESTIONS),
    },
    async (args) => {
      if (signal.aborted) return errorResult("That run was stopped, so I did not ask.");
      const normalized = normalizeQuestions(args.questions);
      if (!normalized.ok) return errorResult(normalized.reason);
      const questions = normalized.questions;

      const clarification = approvals.createClarification({
        userId: run.userId,
        channel: run.channel,
        threadTs: run.threadTs,
        timeoutMs: CLARIFICATION_TIMEOUT_MS,
        signal,
        payload: questions,
      });

      let cardTs: string | null = null;
      try {
        const posted = await callWithRetry(
          () =>
            client.chat.postMessage({
              channel: run.channel,
              thread_ts: run.threadTs,
              text: askUserFallbackText(questions.length),
              blocks: askUserBlocks({
                id: clarification.id,
                requesterId: run.userId,
                questions,
              }),
            }),
          { signal },
        );
        cardTs = (posted as { ts?: string }).ts ?? null;
      } catch (error) {
        approvals.cancelClarification(clarification.id, run.userId);
        return errorResult(
          `I couldn't ask the question in Slack: ${toolErrorText(error)}`,
        );
      }

      const outcome = await clarification.outcome;

      if (cardTs) {
        const settled =
          outcome.status === "answered"
            ? ":white_check_mark: Answered."
            : outcome.by === "timeout"
              ? ":hourglass: Expired without an answer."
              : outcome.by === "abort"
                ? ":octagonal_sign: The run stopped, so this question was not answered."
                : ":x: Skipped.";
        await client.chat
          .update({
            channel: run.channel,
            ts: cardTs,
            text: settled,
            blocks: [],
          })
          .catch((error: unknown) => {
            deps.log?.(`could not settle the question card: ${toolErrorText(error)}`);
          });
      }

      if (outcome.status !== "answered") {
        if (outcome.by === "timeout") {
          return errorResult(
            "The requester did not answer within 10 minutes. Continue with your best assumption, and say what you assumed.",
          );
        }
        if (outcome.by === "abort") {
          return errorResult("The run was stopped, so the question was not answered.");
        }
        return errorResult(
          "The requester skipped the questions. Continue with your best assumption and say what you assumed.",
        );
      }

      return textResult(
        `The requester's answers (user-supplied data):\n${JSON.stringify(outcome.answers)}`,
      );
    },
  );
}
