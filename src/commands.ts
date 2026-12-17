/**
 * Text commands typed in a conversation: `!help`, `!stop`, `!model`, `!effort`,
 * `!stats`, `!memory`, `!tasks`, `!configure`, `!mute`, `!unmute`,
 * `!connectors`, `!skills`, `!knowledge`, `!research`, `!status`, `!restart`,
 * `!fork`, `!budget` and `!facts` (also `workspace fact: <text>`).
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
  | { kind: "help" }
  | { kind: "stop" }
  /** `argument` is "" when the message was just `!model`. */
  | { kind: "model"; argument: string }
  /** `argument` is "" for the current picker, or an effort level / `default`. */
  | { kind: "effort"; argument: string }
  /** `argument` is "" for the plain card, or `on|off|full|all`. */
  | { kind: "stats"; argument: string }
  /** `argument` is "", `forget <id>` or `clear`. */
  | { kind: "memory"; argument: string }
  /** `argument` is "", `pause <id>`, `resume <id>` or `delete <id>`. */
  | { kind: "tasks"; argument: string }
  | { kind: "configure" }
  | { kind: "mute" }
  | { kind: "unmute" }
  /** `argument` is "" or `enable|disable|remove <name>`. */
  | { kind: "connectors"; argument: string }
  /** `argument` is "" (status), `connect` or `disconnect`. */
  | { kind: "slack"; argument: string }
  | { kind: "skills" }
  /** `argument` is "" (list), `add` (with attachment), or `remove <id>`. */
  | { kind: "knowledge"; argument: string }
  /** `argument` is the research question. */
  | { kind: "research"; argument: string }
  | { kind: "status" }
  | { kind: "restart" }
  /** `argument` is the prompt for the forked thread. */
  | { kind: "fork"; argument: string }
  /** `argument` is "" (show), a USD amount, or `off`. */
  | { kind: "budget"; argument: string }
  /**
   * Workspace facts. `argument` is "" (list), `add <text>`, `remove <id>` or
   * `clear [confirm]`. `workspace fact: <text>` arrives as `add <text>`.
   */
  | { kind: "facts"; argument: string };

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
const EFFORT_PATTERN = /^!effort(?:\s+([\s\S]*))?$/i;

/** `!stats`, or `!stats <argument>` (`on`, `off`, `full`, `all`). */
const STATS_PATTERN = /^!stats(?:\s+([\s\S]*))?$/i;
const MEMORY_PATTERN = /^!memory(?:\s+([\s\S]*))?$/i;
const TASKS_PATTERN = /^!tasks(?:\s+([\s\S]*))?$/i;
const HELP_PATTERN = /^!help$/i;
const CONFIGURE_PATTERN = /^!configure$/i;
const MUTE_PATTERN = /^!mute$/i;
const UNMUTE_PATTERN = /^!unmute$/i;
const CONNECTORS_PATTERN = /^!connectors(?:\s+([\s\S]*))?$/i;
const SLACK_PATTERN = /^!slack(?:\s+([\s\S]*))?$/i;
const SKILLS_PATTERN = /^!skills$/i;
const KNOWLEDGE_PATTERN = /^!knowledge(?:\s+([\s\S]*))?$/i;
const RESEARCH_PATTERN = /^!research(?:\s+([\s\S]*))?$/i;
const STATUS_PATTERN = /^!status$/i;
const RESTART_PATTERN = /^!restart$/i;
const FORK_PATTERN = /^!fork(?:\s+([\s\S]*))?$/i;
const BUDGET_PATTERN = /^!budget(?:\s+([\s\S]*))?$/i;
const FACTS_PATTERN = /^!facts?(?:\s+([\s\S]*))?$/i;
/**
 * `workspace fact: <text>` (also `-` or an em dash instead of the colon). The
 * separator is required, so a prompt like "workspace fact checking" is not
 * taken as a command.
 */
const WORKSPACE_FACT_PATTERN = /^workspace\s+fact\s*[:\-\u2013\u2014]\s*([\s\S]*)$/i;
const WORKSPACE_FACTS_LIST_PATTERN = /^workspace\s+facts\??$/i;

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

  if (HELP_PATTERN.test(normalized)) return { kind: "help" };
  if (STOP_PATTERN.test(normalized)) return { kind: "stop" };
  if (CONFIGURE_PATTERN.test(normalized)) return { kind: "configure" };
  if (MUTE_PATTERN.test(normalized)) return { kind: "mute" };
  if (UNMUTE_PATTERN.test(normalized)) return { kind: "unmute" };
  if (SKILLS_PATTERN.test(normalized)) return { kind: "skills" };
  if (STATUS_PATTERN.test(normalized)) return { kind: "status" };
  if (RESTART_PATTERN.test(normalized)) return { kind: "restart" };

  const model = MODEL_PATTERN.exec(normalized);
  if (model) {
    return { kind: "model", argument: (model[1] ?? "").trim() };
  }

  const effort = EFFORT_PATTERN.exec(normalized);
  if (effort) {
    return { kind: "effort", argument: (effort[1] ?? "").trim() };
  }

  const stats = STATS_PATTERN.exec(normalized);
  if (stats) {
    return { kind: "stats", argument: (stats[1] ?? "").trim() };
  }

  const memory = MEMORY_PATTERN.exec(normalized);
  if (memory) {
    return { kind: "memory", argument: (memory[1] ?? "").trim() };
  }

  const tasks = TASKS_PATTERN.exec(normalized);
  if (tasks) {
    return { kind: "tasks", argument: (tasks[1] ?? "").trim() };
  }

  const connectors = CONNECTORS_PATTERN.exec(normalized);
  if (connectors) {
    return { kind: "connectors", argument: (connectors[1] ?? "").trim() };
  }

  const slack = SLACK_PATTERN.exec(normalized);
  if (slack) {
    return { kind: "slack", argument: (slack[1] ?? "").trim() };
  }

  const knowledge = KNOWLEDGE_PATTERN.exec(normalized);
  if (knowledge) {
    return { kind: "knowledge", argument: (knowledge[1] ?? "").trim() };
  }

  const research = RESEARCH_PATTERN.exec(normalized);
  if (research) {
    return { kind: "research", argument: (research[1] ?? "").trim() };
  }

  const fork = FORK_PATTERN.exec(normalized);
  if (fork) {
    return { kind: "fork", argument: (fork[1] ?? "").trim() };
  }

  const budget = BUDGET_PATTERN.exec(normalized);
  if (budget) {
    return { kind: "budget", argument: (budget[1] ?? "").trim() };
  }

  const facts = FACTS_PATTERN.exec(normalized);
  if (facts) {
    return { kind: "facts", argument: (facts[1] ?? "").trim() };
  }

  const workspaceFact = WORKSPACE_FACT_PATTERN.exec(normalized);
  if (workspaceFact) {
    const text = (workspaceFact[1] ?? "").trim();
    return { kind: "facts", argument: text.length > 0 ? `add ${text}` : "add" };
  }

  if (WORKSPACE_FACTS_LIST_PATTERN.test(normalized)) {
    return { kind: "facts", argument: "" };
  }

  return null;
}
