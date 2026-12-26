/**
 * Activity model: turn provider-neutral events into the plan Slack shows while
 * Claude works.
 *
 * A run is rendered as a short list of *phases*. A phase is one coherent piece
 * of work ("Look at the failing test", "Run the suite") with the tool calls it
 * made underneath it. Narrated text (anything Claude writes before or between
 * tool calls) titles a phase; a tool call with no phase open starts one titled
 * with that tool's label. Text after the last tool call is the answer, never a
 * phase.
 *
 * Pure code (no Slack client, no timers) so every label, truncation, redaction,
 * coalescing and timing rule is unit-tested.
 */

import path from "node:path";
import type { types } from "@slack/bolt";

import type { AgentEvent } from "./events.js";
import { redact } from "./redact.js";

/** Status of one action line. */
export type ActionStatus = "running" | "done" | "failed";

/** Status of one phase. `pending` exists for future providers with a real plan. */
export type PhaseStatus = "pending" | "in_progress" | "complete" | "error";

export interface PhaseAction {
  /** Id of the first tool call this line represents (tool_end matching). */
  id: string;
  /** One ready-to-render line, already cleaned, redacted and truncated. */
  label: string;
  status: ActionStatus;
  /** How many consecutive identical calls this line represents (`label ×N`). */
  repeat: number;
}

/**
 * One subagent (an Agent tool call) and the nested work it is doing. Rendered
 * under the phase with extra indentation, so the plan shows delegation without
 * turning into a second transcript.
 */
export interface SubagentLine {
  /** The Agent tool call id; nested events carry it as `parentId`. */
  id: string;
  /** Agent type, e.g. `researcher`. */
  agent: string;
  /** The latest nested action, cleaned and truncated. */
  detail: string;
  status: ActionStatus;
  /** The nested tool call `detail` describes (for its tool_end). */
  actionId: string;
}

export interface Phase {
  id: string;
  title: string;
  status: PhaseStatus;
  /** Newest first, so the most recent call is always the first line. */
  actions: PhaseAction[];
  /** Oldest first; capped at MAX_SUBAGENTS_PER_PHASE. */
  subagents: SubagentLine[];
  startedAt: number;
  /** Set once the phase ended; only then is a duration shown. */
  endedAt: number | null;
  /** True when the title came from a tool label (a narration may rename it). */
  autoTitled: boolean;
}

export interface ActivityOptions {
  /** Absolute workspace root; displayed paths are always relative to this. */
  workspaceDir: string;
  /** Action lines kept and shown per phase (default 8). */
  maxActions?: number;
  /** Phases kept per run, hard-capped at MAX_PHASES (default 8). */
  maxPhases?: number;
  /** Clock used for phase durations (injectable for tests). */
  now?: () => number;
}

/** Every phase title and action label fits in this many characters. */
export const LABEL_LIMIT = 48;
/** A hard cap on phases: after this, actions keep appending to the last one. */
export const MAX_PHASES = 8;
/** Action lines shown per phase. */
export const DEFAULT_MAX_ACTIONS = 8;
/** Subagent lines kept per phase (the plan stays a plan, not a transcript). */
export const MAX_SUBAGENTS_PER_PHASE = 3;
/** Total characters a rendered plan may use (section text limit is 3000). */
export const ACTIVITY_TEXT_LIMIT = 2900;

/** Tools that are internal bookkeeping: they never produce an action line. */
export const HIDDEN_TOOLS: ReadonlySet<string> = new Set([
  "TodoWrite",
  "TodoRead",
  "TodoReadAll",
]);

/** Every search tool of the user's Slack MCP server starts with this. */
const SLACK_SEARCH_PREFIX = "mcp__slackuser__slack_search_";

/** True when this tool should not appear in the plan. */
export function isHiddenTool(name: string): boolean {
  return HIDDEN_TOOLS.has(name.trim());
}

/**
 * Strip control characters and the characters Slack would interpret from a
 * dynamic part of a label.
 *
 * `*` only toggles bold when it is *not* inside inline code, so a value that is
 * rendered inside our own backticks (a path, a command, a search pattern) may
 * keep it: a glob pattern has to stay readable. Everywhere else it is removed.
 */
export function cleanDynamic(raw: string, keepAsterisk = false): string {
  const specials = keepAsterisk ? /[<>`|]/g : /[<>`*|]/g;
  return raw
    // C0/C1 controls, including newlines, tabs and DEL.
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    // Our templates own the backticks; dynamic text must not open links,
    // mentions, bold or pipes.
    .replace(specials, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Truncate to at most `limit` characters, including the ellipsis. Never returns
 * a string longer than `limit`.
 */
export function truncate(text: string, limit: number): string {
  if (limit <= 0) return "";
  if (text.length <= limit) return text;
  if (limit === 1) return "…";
  return `${text.slice(0, limit - 1).trimEnd()}…`;
}

/**
 * A path that is safe to show: relative to the agent workspace, never absolute.
 * A path outside the workspace is reduced to its basename, because the parent
 * directory names may describe another user's data.
 */
export function displayPath(raw: string, workspaceDir: string): string {
  const value = raw.trim();
  if (value.length === 0) return "a file";

  const absolute = path.isAbsolute(value)
    ? path.normalize(value)
    : path.resolve(workspaceDir, value);

  const relative = path.relative(workspaceDir, absolute);
  if (relative.length === 0) return ".";
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return path.basename(absolute) || "a file";
  }
  return relative.split(path.sep).join("/");
}

function record(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return {};
}

function field(input: unknown, ...names: string[]): string {
  const values = record(input);
  for (const name of names) {
    const value = values[name];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return "";
}

/**
 * Build one action label: `verb \`dynamic\``, cleaned and fitted to
 * LABEL_LIMIT without dropping the closing backtick.
 */
function backtickLabel(verb: string, dynamic: string): string {
  const cleaned = cleanDynamic(redact(dynamic), true);
  if (cleaned.length === 0) return verb;
  const room = LABEL_LIMIT - verb.length - 3; // " `" + "`"
  return `${verb} \`${truncate(cleaned, Math.max(1, room))}\``;
}

/**
 * One line for a tool call, lowercase and present-progressive. Tool input is
 * untrusted (it comes from the model and ultimately from prompt content), so it
 * is redacted and stripped of Slack control characters here, before anything is
 * shown in Slack.
 */
export function describeTool(
  name: string,
  input: unknown,
  workspaceDir: string,
): string {
  switch (name) {
    case "Read": {
      const file = field(input, "file_path", "path");
      return file
        ? backtickLabel("reading", displayPath(file, workspaceDir))
        : "reading a file";
    }
    case "Write":
    case "Edit": {
      const file = field(input, "file_path", "path");
      return file
        ? backtickLabel("editing", displayPath(file, workspaceDir))
        : "editing a file";
    }
    case "Bash": {
      const command = field(input, "command", "cmd");
      return command ? backtickLabel("running", command) : "running a command";
    }
    case "Glob":
    case "Grep": {
      const pattern = field(input, "pattern");
      return pattern
        ? backtickLabel("searching for", pattern)
        : "searching the workspace";
    }
    case "WebSearch": {
      const query = field(input, "query");
      if (query.length === 0) return "searching the web";
      const cleaned = cleanDynamic(redact(query));
      const room = LABEL_LIMIT - "searching the web: ".length;
      return `searching the web: ${truncate(cleaned, room)}`;
    }
    case "WebFetch": {
      const url = field(input, "url");
      if (url.length === 0) return "reading a page";
      return `reading ${truncate(cleanDynamic(redact(domainOf(url))), LABEL_LIMIT - 8)}`;
    }
    case "Agent":
    case "Task": {
      // The Agent tool call: the subagent type is the useful part. Its own
      // nested work is rendered separately (see SubagentLine).
      const agent = field(input, "subagent_type");
      if (agent.length > 0) {
        return `delegating to ${truncate(cleanDynamic(redact(agent)), LABEL_LIMIT - 14)}`;
      }
      const description = field(input, "description");
      if (description.length > 0) {
        return `delegating: ${truncate(cleanDynamic(redact(description)), LABEL_LIMIT - 12)}`;
      }
      return "delegating work";
    }
    default: {
      if (name.startsWith(SLACK_SEARCH_PREFIX)) {
        const query = cleanDynamic(redact(field(input, "query")));
        const room = LABEL_LIMIT - "searching Slack: ".length;
        return query ? `searching Slack: ${truncate(query, room)}` : "searching Slack";
      }
      const label = cleanDynamic(redact(name));
      return `using ${truncate(label, LABEL_LIMIT - 6) || "a tool"}`;
    }
  }
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname || "a page";
  } catch {
    return "a page";
  }
}

/**
 * The first sentence of narrated text, as a phase title: markdown markers
 * stripped, sentence-cased, at most LABEL_LIMIT characters. Returns null when
 * there is nothing worth showing.
 */
export function sentenceTitle(raw: string): string | null {
  const cleaned = cleanDynamic(redact(raw))
    // Leading list/heading markers ("- ", "* ", "# ") carry no meaning.
    .replace(/^(?:[-–—]\s+|#{1,6}\s+)/, "")
    .trim();
  if (cleaned.length === 0) return null;

  // First sentence: up to and including the first terminator. A long line with
  // no punctuation is simply cut.
  const match = /^([^.!?]+[.!?]+)?/.exec(cleaned);
  let first = (match?.[1] ?? cleaned).trim();
  // A single leading period ("...") or an empty match falls back to the text.
  if (first.replace(/[.!?]+$/, "").trim().length === 0) first = cleaned;
  first = first.replace(/[.\s]+$/, "");
  if (first.length === 0) return null;

  const cased = first.charAt(0).toUpperCase() + first.slice(1);
  return truncate(cased, LABEL_LIMIT);
}

/**
 * Live, bounded plan of a run. Applies events in order and owns the phase and
 * action coalescing rules.
 */
export class ActivityTracker {
  private readonly phases: Phase[] = [];
  private readonly now: () => number;
  private readonly maxActions: number;
  private readonly maxPhases: number;

  /** Text received since the last tool call: a candidate phase title. */
  private narration = "";
  /** Id of the next phase, unique within one run. */
  private counter = 0;

  /** Tool id -> the action line it belongs to. */
  private readonly byId = new Map<string, PhaseAction>();
  /** How many calls of an action line are still running. */
  private readonly pending = new Map<PhaseAction, number>();
  /** Whether any call of an action line failed. */
  private readonly anyFailed = new Map<PhaseAction, boolean>();

  constructor(private readonly options: ActivityOptions) {
    this.now = options.now ?? (() => Date.now());
    this.maxActions = Math.max(
      1,
      Math.min(20, options.maxActions ?? DEFAULT_MAX_ACTIONS),
    );
    this.maxPhases = Math.max(1, Math.min(MAX_PHASES, options.maxPhases ?? MAX_PHASES));
  }

  /** Apply one event. Returns true when the visible state changed. */
  apply(event: AgentEvent): boolean {
    switch (event.type) {
      case "text_delta":
        // Never rendered on its own: this either titles the next phase or is
        // part of the final answer.
        this.narration += event.text;
        return false;
      case "tool_start":
        return this.startTool(event.id, event.name, event.input);
      case "tool_end":
        return this.endTool(event.id, event.ok);
      case "subagent_start":
        return this.startSubagent(event.id, event.agent, event.description);
      case "subagent_action":
        return this.subagentAction(event.parentId, event.id, event.name, event.input);
      case "subagent_action_end":
        return this.subagentActionEnd(event.parentId, event.id, event.ok);
      case "subagent_end":
        return this.endSubagent(event.parentId, event.ok);
      case "error":
        // The caller classifies the run; finishAll() paints the phases.
        return false;
      case "done":
        return false;
      default:
        return false;
    }
  }

  /**
   * Paint every still-open phase for a finished run. `ok` completes the last
   * phase; stopped and failed runs leave it as an error so the plan shows where
   * the run ended.
   */
  finishAll(outcome: "ok" | "failed" | "stopped"): void {
    const now = this.now();
    for (const phase of this.phases) {
      if (phase.status !== "in_progress") continue;
      phase.status = outcome === "ok" ? "complete" : "error";
      phase.endedAt = now;
      for (const action of phase.actions) {
        if (action.status === "running") {
          action.status = outcome === "ok" ? "done" : "failed";
        }
      }
      for (const line of phase.subagents) {
        if (line.status === "running") {
          line.status = outcome === "ok" ? "done" : "failed";
        }
      }
    }
  }

  /** Every phase, oldest first (at most MAX_PHASES). */
  get all(): readonly Phase[] {
    return this.phases;
  }

  /** The newest phase (the one being worked on or just finished). */
  get currentPhase(): Phase | undefined {
    return this.phases.at(-1);
  }

  /** The newest action line of the newest phase. */
  get currentAction(): PhaseAction | undefined {
    return this.currentPhase?.actions[0];
  }

  /** Number of action lines rendered per phase (ACTIVITY_STEPS). */
  get actionsPerPhase(): number {
    return this.maxActions;
  }

  /** True when at least one real tool produced an action line. */
  get hasActions(): boolean {
    return this.phases.some(
      (phase) => phase.actions.length > 0 || phase.subagents.length > 0,
    );
  }

  /** Number of action lines (coalesced lines count once). */
  get actionCount(): number {
    return this.phases.reduce((total, phase) => total + phase.actions.length, 0);
  }

  /** True while at least one tool call is still in flight. */
  get running(): boolean {
    return this.phases.some((phase) =>
      phase.actions.some((action) => action.status === "running"),
    );
  }

  get failed(): boolean {
    return (
      this.phases.some((phase) => phase.status === "error") ||
      this.phases.some((phase) => phase.actions.some((a) => a.status === "failed"))
    );
  }

  private startTool(id: string, name: string, input: unknown): boolean {
    if (isHiddenTool(name)) return false;

    const label = describeTool(name, input, this.options.workspaceDir);
    const title = this.takeNarration();
    const phase = this.phaseFor(title, label);

    const previous = phase.actions[0];
    if (previous && previous.label === label) {
      // "reading `a.ts`" three times in a row is one line, not three.
      previous.repeat += 1;
      this.byId.set(id, previous);
      this.pending.set(previous, (this.pending.get(previous) ?? 0) + 1);
      previous.status = "running";
      return true;
    }

    const action: PhaseAction = { id, label, status: "running", repeat: 1 };
    phase.actions.unshift(action);
    if (phase.actions.length > this.maxActions) phase.actions.length = this.maxActions;

    this.byId.set(id, action);
    this.pending.set(action, 1);
    return true;
  }

  private endTool(id: string, ok: boolean): boolean {
    const action = this.byId.get(id);
    if (!action) return false;
    this.byId.delete(id);

    if (!ok) this.anyFailed.set(action, true);
    const remaining = Math.max(0, (this.pending.get(action) ?? 1) - 1);
    this.pending.set(action, remaining);

    action.status =
      remaining > 0 ? "running" : this.anyFailed.get(action) === true ? "failed" : "done";
    return true;
  }

  // -- subagents ------------------------------------------------------------

  /**
   * Open a nested line for one Agent tool call. The line lives under the phase
   * that is being worked on; a provider that reports the subagent without a
   * preceding tool call gets a phase of its own.
   */
  private startSubagent(id: string, agent: string, description: string): boolean {
    if (this.findSubagent(id) !== null) return false;

    const last = this.phases.at(-1);
    const phase =
      last && (last.status === "in_progress" || this.phases.length >= this.maxPhases)
        ? last
        : this.addPhase(sentenceTitle(description), `delegating to ${agent}`);

    const name = truncate(cleanDynamic(redact(agent)), 24) || "subagent";
    const detail = truncate(cleanDynamic(redact(description)), LABEL_LIMIT) || "working";

    phase.subagents.push({
      id,
      agent: name,
      detail,
      status: "running",
      actionId: "",
    });
    if (phase.subagents.length > MAX_SUBAGENTS_PER_PHASE) phase.subagents.shift();
    return true;
  }

  /** A tool call inside a subagent becomes that subagent's current line. */
  private subagentAction(
    parentId: string,
    id: string,
    name: string,
    input: unknown,
  ): boolean {
    const found = this.findSubagent(parentId);
    if (found === null) return false;
    if (isHiddenTool(name)) return false;

    found.line.actionId = id;
    found.line.detail = describeTool(name, input, this.options.workspaceDir);
    found.line.status = "running";
    return true;
  }

  private subagentActionEnd(parentId: string, id: string, ok: boolean): boolean {
    const found = this.findSubagent(parentId);
    if (found === null) return false;
    if (found.line.actionId !== id) return false;
    found.line.status = ok ? "done" : "failed";
    return true;
  }

  private endSubagent(parentId: string, ok: boolean): boolean {
    const found = this.findSubagent(parentId);
    if (found === null) return false;
    const status: ActionStatus = ok ? "done" : "failed";
    if (found.line.status === status) return false;
    found.line.status = status;
    return true;
  }

  private findSubagent(
    id: string,
  ): { phase: Phase; line: SubagentLine } | null {
    for (let index = this.phases.length - 1; index >= 0; index -= 1) {
      const phase = this.phases[index];
      if (!phase) continue;
      const line = phase.subagents.find((entry) => entry.id === id);
      if (line) return { phase, line };
    }
    return null;
  }

  /**
   * Pick the phase the next action belongs to.
   *
   *  - no phase yet                       -> a new one (narration or tool label)
   *  - narration, phase is tool-titled    -> rename it in place
   *  - narration, phase has real work     -> a new phase
   *  - no narration                       -> keep appending to the last phase
   *  - already at MAX_PHASES              -> keep appending to the last phase
   */
  private phaseFor(title: string | null, label: string): Phase {
    const last = this.phases.at(-1);
    if (!last) return this.addPhase(title, label);

    if (last.status !== "in_progress") return this.addOrExtend(title, label, last);

    if (title === null) return last;

    if (last.autoTitled && last.actions.length === 1) {
      last.title = title;
      last.autoTitled = false;
      return last;
    }

    return this.addOrExtend(title, label, last);
  }

  private addOrExtend(title: string | null, label: string, last: Phase): Phase {
    if (this.phases.length >= this.maxPhases) {
      // The cap keeps memory and Slack text bounded; later actions still land
      // somewhere visible instead of being dropped.
      return last;
    }
    this.endPhase(last);
    return this.addPhase(title, label);
  }

  private addPhase(title: string | null, fallback: string): Phase {
    const phase: Phase = {
      id: `phase-${++this.counter}`,
      title: truncate(title ?? fallback, LABEL_LIMIT) || fallback,
      status: "in_progress",
      actions: [],
      subagents: [],
      startedAt: this.now(),
      endedAt: null,
      autoTitled: title === null,
    };
    this.phases.push(phase);
    return phase;
  }

  private endPhase(phase: Phase): void {
    if (phase.status !== "in_progress") return;
    phase.status = "complete";
    phase.endedAt = this.now();
    for (const action of phase.actions) {
      if (action.status === "running") action.status = "done";
    }
    for (const line of phase.subagents) {
      if (line.status === "running") line.status = "done";
    }
  }

  /** Consume the narration buffer as a candidate phase title. */
  private takeNarration(): string | null {
    const text = this.narration;
    this.narration = "";
    return sentenceTitle(text);
  }
}

// ---------------------------------------------------------------------------
// Block Kit
// ---------------------------------------------------------------------------

/** How a run ended: `running` while live, then the outcome word. */
export type ActivityOutcome = "running" | "ok" | "failed" | "stopped";
export interface ActivityView {
  tracker: ActivityTracker;
  outcome: ActivityOutcome;
  /** Run id for the Stop button. Omitted when the run is over or stopping. */
  stopValue?: string;
  /** Total run time, shown in the header once the run has ended. */
  elapsedMs?: number;
  /**
   * `plan` (default) is Slack's native collapsible plan block; `text` is the
   * mrkdwn section used when Slack rejects that block.
   */
  layout?: "plan" | "text";
}

const PHASE_ICONS: Record<PhaseStatus, string> = {
  pending: "○",
  in_progress: "⏳",
  complete: "✓",
  error: "✗",
};

const ACTION_ICONS: Record<ActionStatus, string> = {
  running: "⏳",
  done: "✓",
  failed: "✗",
};

/** `42s`, `1m 3s`, `1h 2m`. No zero padding: the number is the point. */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** The outcome word shown as the plan header once the run has ended. */
export function outcomeTitle(outcome: ActivityOutcome): string {
  switch (outcome) {
    case "ok":
      return "Completed";
    case "failed":
      return "Failed";
    case "stopped":
      return "Stopped";
    default:
      return "Working";
  }
}

/** One phase, title line plus its indented action lines and subagents. */
export function phaseLines(phase: Phase, maxActions = DEFAULT_MAX_ACTIONS): string[] {
  const duration =
    phase.endedAt === null ? "" : ` · ${formatDuration(phase.endedAt - phase.startedAt)}`;
  const lines = [`${PHASE_ICONS[phase.status]} ${phase.title}${duration}`];

  for (const action of phase.actions.slice(0, maxActions)) {
    const repeat = action.repeat > 1 ? ` ×${action.repeat}` : "";
    lines.push(`  ${ACTION_ICONS[action.status]} ${action.label}${repeat}`);
  }

  // Nested work: a subagent and the call it is on right now, one indent deeper
  // than the main loop's own actions.
  for (const line of phase.subagents) {
    const detail = truncate(line.detail, LABEL_LIMIT + 16);
    lines.push(`    ${ACTION_ICONS[line.status]} ↳ ${line.agent} · ${detail}`);
  }

  return lines;
}

/** Labels are stored lowercase (the status line needs that); shown capitalised. */
function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Plan and task titles are plain text, where backticks would show literally. */
function plainTitle(text: string): string {
  return capitalise(text.replace(/`/g, ""));
}

/** One bullet: the label's `code` spans become styled text elements. */
function bullet(label: string): types.RichTextSection {
  const elements = capitalise(label)
    .split(/(`[^`]+`)/)
    .filter((part) => part.length > 0)
    .map((part): types.RichTextText =>
      /^`[^`]+`$/.test(part)
        ? { type: "text", text: part.slice(1, -1), style: { code: true } }
        : { type: "text", text: part },
    );
  return { type: "rich_text_section", elements };
}

/** The bullets under one phase, oldest action first, then its subagents. */
function phaseBullets(phase: Phase, maxActions: number): string[] {
  const only = phase.actions.length === 1 ? phase.actions[0] : undefined;
  if (
    phase.autoTitled &&
    phase.subagents.length === 0 &&
    only?.repeat === 1 &&
    only.status !== "failed"
  ) {
    // The title already is this action; do not say it twice.
    return [];
  }

  // An error phase is one the run ended in, so its open calls did not fail
  // themselves: they were cut short.
  const failure = phase.status === "error" ? " (not completed)" : " (failed)";
  const note = (status: ActionStatus): string => (status === "failed" ? failure : "");

  // `actions` is newest first: keep the newest, show them in order.
  const actions = phase.actions.slice(0, maxActions).reverse();
  return [
    ...actions.map(
      (action) =>
        `${action.label}${action.repeat > 1 ? ` ×${action.repeat}` : ""}${note(action.status)}`,
    ),
    ...phase.subagents.map(
      (line) =>
        `${line.agent} · ${truncate(line.detail, LABEL_LIMIT + 16)}${note(line.status)}`,
    ),
  ];
}

/** Slack's native collapsible plan: one task per phase, oldest first. */
export function planBlock(view: ActivityView): types.PlanBlock {
  const { tracker, outcome, elapsedMs } = view;
  const total = elapsedMs === undefined ? "" : ` · ${formatDuration(elapsedMs)}`;

  return {
    type: "plan",
    // No running timer: a title that ticks would defeat identical-render skips.
    title:
      outcome === "running"
        ? plainTitle(tracker.currentPhase?.title ?? "Working…")
        : `${outcomeTitle(outcome)}${total}`,
    tasks: tracker.all.map((phase): types.TaskCardBlock => {
      const duration =
        phase.endedAt === null
          ? ""
          : ` · ${formatDuration(phase.endedAt - phase.startedAt)}`;
      const bullets = phaseBullets(phase, tracker.actionsPerPhase);
      return {
        type: "task_card",
        task_id: phase.id,
        title: `${plainTitle(phase.title)}${duration}`,
        status: phase.status,
        ...(bullets.length === 0
          ? {}
          : {
              details: {
                type: "rich_text",
                elements: [
                  {
                    type: "rich_text_list",
                    style: "bullet",
                    elements: bullets.map(bullet),
                  },
                ],
              },
            }),
      };
    }),
  };
}

/**
 * The `text` layout: heading, then phases oldest first. When the history does not
 * fit in one Slack section, the oldest phases are summarised as a count so the
 * newest work is always what is shown.
 */
export function planText(
  tracker: ActivityTracker,
  outcome: ActivityOutcome,
  budget = ACTIVITY_TEXT_LIMIT,
): string {
  const heading =
    outcome === "running"
      ? `*${truncate(tracker.currentPhase?.title ?? "Working…", LABEL_LIMIT)}*`
      : `*${outcomeTitle(outcome)}*`;

  const blocks: string[] = [];
  let omitted = 0;
  let used = heading.length;

  for (const phase of [...tracker.all].reverse()) {
    const block = phaseLines(phase, tracker.actionsPerPhase).join("\n");
    const addition = 1 + block.length; // the newline between blocks
    // Always keep at least the newest phase, even if it alone is long.
    if (blocks.length > 0 && used + addition > budget) {
      omitted += 1;
      continue;
    }
    blocks.unshift(block);
    used += addition;
  }

  const note = omitted > 0 ? [`… ${omitted} earlier ${omitted === 1 ? "phase" : "phases"}`] : [];
  return [heading, ...note, ...blocks].join("\n");
}

/**
 * The activity message: the plan while running (with a Stop button) and the
 * same plan with an outcome header once it is over. Empty when the run never
 * called a tool, so a pure chat answer gets no activity message at all.
 */
export function activityBlocks(view: ActivityView): types.KnownBlock[] {
  const { tracker, outcome, stopValue } = view;
  if (!tracker.hasActions) return [];

  const blocks: types.KnownBlock[] = [
    view.layout === "text"
      ? {
          type: "section",
          text: { type: "mrkdwn", text: planText(tracker, outcome) },
        }
      : planBlock(view),
  ];

  if (outcome === "running" && stopValue) {
    blocks.push({
      type: "actions",
      block_id: "claude_activity_actions",
      elements: [
        {
          type: "button",
          action_id: "claude_stop",
          style: "danger",
          text: { type: "plain_text", text: "Stop" },
          value: stopValue,
        },
      ],
    });
  }

  return blocks;
}

/** Fallback `text` for the activity message (notifications, accessibility). */
export function activityFallbackText(
  tracker: ActivityTracker,
  outcome: ActivityOutcome,
): string {
  if (outcome !== "running") return outcomeTitle(outcome);
  const title = tracker.currentPhase?.title ?? "Working…";
  return `Working… — ${title}`;
}
