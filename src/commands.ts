/**
 * Text commands typed in a conversation: `!stop`, `!model` and `!stats`.
 *
 * These are plain messages (not slash commands), so they can arrive as an
 * `app_mention` or as a `message` event. Both triggers run the same pure parser,
 * which only matches a command that is the *whole* trimmed text (after a leading
 * bot mention is stripped): `!models` or "please !model this" are ordinary
 * prompts, never commands.
 *
 * The parser is a pure function so the matching rules are unit-tested without
 * Slack (see test/commands.test.ts).
 */

/** What a message like `!model sonnet` means. */
export type BangCommand =
  | { kind: "stop" }
  /** `argument` is "" when the message was just `!model`. */
  | { kind: "model"; argument: string }
  /** `argument` is "" for the plain card, or `on|off|full|all`. */
  | { kind: "stats"; argument: string };

/** Strip a bot mention like `<@U123>` / `<@U123|bot>` from message text. */
export function stripMention(text: string, botUserId: string): string {
  if (!botUserId) return text.trim();
  const escaped = botUserId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mention = new RegExp(`<@${escaped}(?:\\|[^>]*)?>`, "g");
  return text
    .replace(mention, " ")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** `!stop` exactly; no argument is accepted (that would just be a prompt). */
const STOP_PATTERN = /^!stop$/i;

/**
 * `!model` exactly, or `!model <argument>`. The leading `!` plus the required
 * whitespace after `model` is what keeps `!models` out.
 */
const MODEL_PATTERN = /^!model(?:\s+([\s\S]*))?$/i;

/** `!stats`, or `!stats <argument>` (`on`, `off`, `full`, `all`). */
const STATS_PATTERN = /^!stats(?:\s+([\s\S]*))?$/i;

/**
 * Parse a message into a command, or null when it is an ordinary prompt.
 *
 * `botUserId` lets a channel mention (`<@U123> !model`) be treated exactly like
 * the bare command; in a DM it can stay empty.
 */
export function parseBangCommand(
  text: string,
  botUserId = "",
): BangCommand | null {
  const normalized = stripMention(text, botUserId);

  if (STOP_PATTERN.test(normalized)) return { kind: "stop" };

  const model = MODEL_PATTERN.exec(normalized);
  if (model) {
    return { kind: "model", argument: (model[1] ?? "").trim() };
  }

  const stats = STATS_PATTERN.exec(normalized);
  if (stats) {
    return { kind: "stats", argument: (stats[1] ?? "").trim() };
  }

  return null;
}
