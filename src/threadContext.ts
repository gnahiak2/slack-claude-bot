/**
 * Compacting an existing Slack thread into prompt context.
 *
 * A Claude session lives in one user's CLAUDE_CONFIG_DIR, so it cannot be
 * resumed by anyone else. When a user's first message in a thread is a reply to
 * earlier messages (someone else started it, or /claude-reset wiped their
 * session), we hand Claude a short transcript instead of nothing.
 *
 * Pure functions: fetching the thread is the caller's job.
 */

export interface SlackThreadMessage {
  ts?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
  files?: Array<{ name?: string; title?: string; mimetype?: string }>;
}

export interface BuildThreadContextOptions {
  /** Total budget for the transcript (characters). */
  maxChars?: number;
  /** Budget for a single message body, in characters. */
  maxMessageChars?: number;
  /** Only include messages strictly older than this ts. */
  beforeTs?: string;
  /** The bot's own user id (to label its messages). */
  botUserId?: string;
}

export const DEFAULT_CONTEXT_CHARS = 20_000;
export const DEFAULT_MESSAGE_CHARS = 2_000;

const PLACEHOLDER_RE = /^:hourglass_flowing_sand:/;
const WARNING_RE = /^:warning:|^:lock:/;

/** True for the bot's own in-progress status messages (not real answers). */
export function isStatusPlaceholder(text: string | undefined): boolean {
  if (!text) return false;
  return PLACEHOLDER_RE.test(text.trim());
}

function tsValue(ts: string | undefined): number {
  if (!ts) return Number.NaN;
  const value = Number(ts);
  return Number.isFinite(value) ? value : Number.NaN;
}

function authorLabel(message: SlackThreadMessage, botUserId?: string): string {
  if (message.bot_id) return "Claude (bot)";
  if (!message.user) return "someone";
  if (botUserId && message.user === botUserId) return "Claude (bot)";
  return message.user;
}

function filesSuffix(message: SlackThreadMessage): string {
  if (!message.files || message.files.length === 0) return "";
  const names = message.files
    .map((file) => file.name ?? file.title ?? "file")
    .join(", ");
  return ` [attached: ${names}]`;
}

function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
}

/**
 * Build "author: text" lines, keeping the most recent messages within the
 * character budget. Returns "" when there is nothing usable.
 */
export function buildThreadContext(
  messages: SlackThreadMessage[],
  options: BuildThreadContextOptions = {},
): string {
  const maxChars = options.maxChars ?? DEFAULT_CONTEXT_CHARS;
  const maxMessageChars = options.maxMessageChars ?? DEFAULT_MESSAGE_CHARS;
  const before = options.beforeTs ? Number(options.beforeTs) : Number.POSITIVE_INFINITY;

  const usable = messages
    .filter((message) => {
      if (!message || typeof message !== "object") return false;
      if (message.ts && numberOr(tsValue(message.ts)) >= before) return false;
      // Channel joins, edits, deletes, ... are noise, not conversation.
      if (message.subtype !== undefined && message.subtype !== "file_share") {
        return false;
      }
      return true;
    })
    .sort((a, b) => tsValue(a.ts) - tsValue(b.ts));

  const lines: string[] = [];
  let used = 0;
  let omitted = false;

  for (let index = usable.length - 1; index >= 0; index -= 1) {
    const message = usable[index];
    if (!message) continue;

    const text = (message.text ?? "").trim();
    if (text.length === 0 && (!message.files || message.files.length === 0)) {
      continue;
    }
    if (isStatusPlaceholder(text)) continue;
    // A bare error reply is our own noise, not thread content.
    if (message.bot_id && WARNING_RE.test(text)) continue;

    const body = clip(text.replace(/\s+$/g, ""), maxMessageChars) + filesSuffix(message);
    const line = `${authorLabel(message, options.botUserId)}: ${body}`;

    // +1 for the newline between lines.
    if (used + line.length + 1 > maxChars) {
      omitted = true;
      break;
    }

    lines.push(line);
    used += line.length + 1;
  }

  if (lines.length === 0) return "";

  lines.reverse();

  const header = "[Earlier messages in this Slack thread]";
  const footer = "[End of earlier thread messages]";
  const lead = omitted ? "(only the most recent messages are shown)\n" : "";

  return `${header}\n${lead}${lines.join("\n")}\n${footer}`;
}

function numberOr(value: number): number {
  return Number.isNaN(value) ? Number.POSITIVE_INFINITY : value;
}
