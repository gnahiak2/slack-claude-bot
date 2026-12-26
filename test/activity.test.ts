import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  ActivityTracker,
  DEFAULT_MAX_ACTIONS,
  LABEL_LIMIT,
  MAX_PHASES,
  activityBlocks,
  activityFallbackText,
  cleanDynamic,
  describeTool,
  displayPath,
  formatDuration,
  isHiddenTool,
  outcomeTitle,
  phaseLines,
  planBlock,
  planText,
  sentenceTitle,
  truncate,
} from "../src/activity.ts";
import type { AgentEvent } from "../src/events.ts";

const WORKSPACE = "/w/U123";

/** Tracker with a controllable clock, as `now` (ms). */
function harness(options: { maxActions?: number; maxPhases?: number } = {}) {
  const clock = { now: 0 };
  const tracker = new ActivityTracker({
    workspaceDir: WORKSPACE,
    now: () => clock.now,
    ...options,
  });
  return {
    tracker,
    tick(ms: number): void {
      clock.now += ms;
    },
  };
}

function tool(log: ActivityTracker, id: string, name: string, input: unknown): void {
  log.apply({ type: "tool_start", id, name, input });
  log.apply({ type: "tool_end", id, ok: true });
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

test("activity: each known tool gets a readable, lowercase, present-progressive label", () => {
  assert.equal(
    describeTool("Read", { file_path: "/w/U123/src/index.ts" }, WORKSPACE),
    "reading `src/index.ts`",
  );
  assert.equal(
    describeTool("Write", { file_path: "notes/todo.md" }, WORKSPACE),
    "editing `notes/todo.md`",
  );
  assert.equal(
    describeTool("Edit", { file_path: "/w/U123/README.md" }, WORKSPACE),
    "editing `README.md`",
  );
  assert.equal(
    describeTool("Bash", { command: "npm test" }, WORKSPACE),
    "running `npm test`",
  );
  assert.equal(
    describeTool("Glob", { pattern: "**/*.ts" }, WORKSPACE),
    "searching for `**/*.ts`",
  );
  assert.equal(
    describeTool("Grep", { pattern: "TODO" }, WORKSPACE),
    "searching for `TODO`",
  );
  assert.equal(
    describeTool("WebSearch", { query: "slack streaming api" }, WORKSPACE),
    "searching the web: slack streaming api",
  );
  assert.equal(
    describeTool("WebFetch", { url: "https://docs.slack.dev/reference" }, WORKSPACE),
    "reading docs.slack.dev",
  );
  assert.equal(
    describeTool("NotebookEdit", { notebook_path: "x" }, WORKSPACE),
    "using NotebookEdit",
  );
});

test("activity: a missing tool input still produces a friendly line", () => {
  assert.equal(describeTool("Read", {}, WORKSPACE), "reading a file");
  assert.equal(describeTool("Bash", {}, WORKSPACE), "running a command");
  assert.equal(describeTool("WebSearch", {}, WORKSPACE), "searching the web");
  assert.equal(describeTool("WebFetch", { url: "not a url" }, WORKSPACE), "reading a page");
});

test("activity: Slack search tools are labelled with their query", () => {
  assert.equal(
    describeTool("mcp__slackuser__slack_search_public", { query: "lily roadmap" }, WORKSPACE),
    "searching Slack: lily roadmap",
  );
  assert.equal(
    describeTool("mcp__slackuser__slack_search_messages", {}, WORKSPACE),
    "searching Slack",
  );
});

test("activity: dynamic parts are cleaned and never exceed the label limit", () => {
  const hostile = "echo \u0007*bold* | cat <secret> `x` grep\tTODO";
  const label = describeTool("Bash", { command: hostile }, WORKSPACE);

  // Our own backticks survive; the dynamic text has none of its own, so the
  // label is exactly `verb \`value\`` and Slack cannot interpret anything.
  assert.equal(label.startsWith("running `"), true);
  assert.equal(label.endsWith("`"), true);
  const dynamic = label.slice("running `".length, -1);
  for (const character of ["<", ">", "|", "`", "\u0007", "\t"]) {
    assert.ok(!dynamic.includes(character), `dynamic part contains ${JSON.stringify(character)}`);
  }
  // Inside inline code `*` is literal, so a glob/search pattern stays readable.
  assert.ok(dynamic.includes("*bold*"));
  assert.ok(dynamic.includes("TODO"));

  // Outside inline code every Slack control character is removed.
  const query = describeTool("WebSearch", { query: "a *bold* <b> `c` | d" }, WORKSPACE);
  assert.equal(query, "searching the web: a bold b c d");

  const command = `echo ${"a".repeat(300)}`;
  const long = describeTool("Bash", { command }, WORKSPACE);
  assert.ok(long.length <= LABEL_LIMIT, `label is ${long.length} chars`);
  assert.ok(long.endsWith("…`"));
});

test("activity: tool input is redacted before it reaches Slack", () => {
  const text = describeTool(
    "Bash",
    { command: "curl -H 'Authorization: Bearer xoxb-secret-token-123' https://example.com" },
    WORKSPACE,
  );
  assert.ok(!text.includes("xoxb-secret-token-123"));
  assert.ok(text.includes("[redacted]"));
});

test("activity: paths are always relative to the workspace", () => {
  assert.equal(displayPath("/w/U123/src/a.ts", WORKSPACE), "src/a.ts");
  assert.equal(displayPath("src/a.ts", WORKSPACE), "src/a.ts");
  assert.equal(displayPath("/w/U123", WORKSPACE), ".");
  assert.equal(displayPath("/etc/passwd", WORKSPACE), "passwd");
  assert.equal(displayPath("/w/OTHER/secret.txt", WORKSPACE), "secret.txt");
  assert.ok(!displayPath("/w/U123/src/a.ts", WORKSPACE).startsWith("/"));
});

test("activity: internal tools are hidden", () => {
  assert.equal(isHiddenTool("TodoWrite"), true);
  assert.equal(isHiddenTool(" Read "), false);

  const { tracker } = harness();
  assert.equal(
    tracker.apply({ type: "tool_start", id: "t1", name: "TodoWrite", input: {} }),
    false,
  );
  assert.equal(tracker.hasActions, false);
  assert.equal(tracker.all.length, 0);
});

test("activity: truncate never exceeds the limit", () => {
  assert.equal(truncate("abc", 10), "abc");
  assert.equal(truncate("abcdef", 4), "abc…");
  assert.equal(truncate("abcdef", 4).length, 4);
  assert.equal(truncate("abcdef", 1), "…");
  assert.equal(truncate("abcdef", 0), "");
  assert.equal(cleanDynamic(" a \n b "), "a b");
});

// ---------------------------------------------------------------------------
// Phase titles
// ---------------------------------------------------------------------------

test("activity: narrated text becomes a sentence-cased phase title", () => {
  assert.equal(sentenceTitle("Let me check the failing test first."), "Let me check the failing test first");
  assert.equal(sentenceTitle("let me check the tests"), "Let me check the tests");
  assert.equal(sentenceTitle("**Bold** start. and the rest"), "Bold start");
  assert.equal(sentenceTitle("- a list item. more"), "A list item");
  assert.equal(sentenceTitle("### Heading here. more"), "Heading here");
  assert.equal(sentenceTitle("   "), null);
  assert.equal(sentenceTitle("..."), null);

  const long = `${"word ".repeat(30)}. more`;
  const title = sentenceTitle(long);
  assert.ok(title !== null);
  assert.ok(title.length <= LABEL_LIMIT, `title is ${title.length} chars`);
  assert.ok(title.endsWith("…"));
});

test("activity: text before a tool call titles its phase, and only then", () => {
  const { tracker } = harness();
  tracker.apply({ type: "text_delta", text: "Let me check the failing test first. Then fix it." });
  tracker.apply({ type: "tool_start", id: "t1", name: "Read", input: { file_path: "a.ts" } });

  const phase = tracker.currentPhase;
  assert.equal(phase?.title, "Let me check the failing test first");
  assert.equal(phase?.status, "in_progress");
  assert.equal(phase?.actions[0]?.label, "reading `a.ts`");
});

test("activity: the answer text after the last tool call is never a phase", () => {
  const { tracker } = harness();
  tool(tracker, "t1", "Read", { file_path: "a.ts" });
  const before = tracker.all.length;

  tracker.apply({ type: "text_delta", text: "Here is the answer. It is long." });
  tracker.apply({ type: "done", text: "Here is the answer.", model: "m" });

  assert.equal(tracker.all.length, before);
  assert.equal(tracker.currentPhase?.actions.length, 1);

  // Text with no tool call at all is a pure chat answer: no plan, no activity
  // message, not even a phase.
  const { tracker: chat } = harness();
  chat.apply({ type: "text_delta", text: "Just an answer." });
  chat.apply({ type: "done", text: "Just an answer.", model: "m" });
  assert.equal(chat.hasActions, false);
  assert.equal(chat.all.length, 0);
});

test("activity: narration renames an auto-titled phase in place", () => {
  const { tracker } = harness();
  tool(tracker, "t1", "Read", { file_path: "a.ts" });

  // No narration yet: the phase is titled with the tool label.
  assert.equal(tracker.currentPhase?.title, "reading `a.ts`");

  tracker.apply({ type: "text_delta", text: "Now I'll look at the tests." });
  tracker.apply({ type: "tool_start", id: "t2", name: "Bash", input: { command: "npm test" } });

  assert.equal(tracker.all.length, 1);
  assert.equal(tracker.currentPhase?.title, "Now I'll look at the tests");
  assert.deepEqual(
    tracker.currentPhase?.actions.map((action) => action.label),
    ["running `npm test`", "reading `a.ts`"],
  );
});

test("activity: narration after real work opens a new phase", () => {
  const { tracker } = harness();
  tracker.apply({ type: "text_delta", text: "Look around the repository." });
  tool(tracker, "t1", "Read", { file_path: "a.ts" });
  tool(tracker, "t2", "Grep", { pattern: "TODO" });

  tracker.apply({ type: "text_delta", text: "Now run the suite." });
  tool(tracker, "t3", "Bash", { command: "npm test" });

  assert.equal(tracker.all.length, 2);
  assert.equal(tracker.all[0]?.title, "Look around the repository");
  assert.equal(tracker.all[0]?.status, "complete");
  assert.equal(tracker.all[1]?.title, "Now run the suite");
  assert.equal(tracker.all[1]?.status, "in_progress");
});

test("activity: phases are capped at 8 and later actions join the last one", () => {
  const { tracker } = harness();
  for (let i = 0; i < 12; i += 1) {
    tracker.apply({ type: "text_delta", text: `Step number ${i}.` });
    tool(tracker, `t${i}`, "Read", { file_path: `f${i}.ts` });
  }

  assert.equal(tracker.all.length, MAX_PHASES);
  assert.equal(tracker.all.at(-1)?.actions.length, 5);
  assert.equal(tracker.all.at(-1)?.title, `Step number ${MAX_PHASES - 1}`);
});

// ---------------------------------------------------------------------------
// Coalescing, failures, timings
// ---------------------------------------------------------------------------

test("activity: an action repeated in the same phase becomes label ×N", () => {
  const { tracker } = harness();
  tracker.apply({ type: "tool_start", id: "t1", name: "Read", input: { file_path: "a.ts" } });
  tracker.apply({ type: "tool_end", id: "t1", ok: true });
  tracker.apply({ type: "tool_start", id: "t2", name: "Read", input: { file_path: "a.ts" } });
  tracker.apply({ type: "tool_end", id: "t2", ok: true });
  tracker.apply({ type: "tool_start", id: "t3", name: "Read", input: { file_path: "a.ts" } });
  tracker.apply({ type: "tool_end", id: "t3", ok: true });

  const actions = tracker.currentPhase?.actions ?? [];
  assert.equal(actions.length, 1);
  assert.equal(actions[0]?.repeat, 3);
  assert.equal(actions[0]?.status, "done");
  assert.ok(phaseLines(tracker.currentPhase!).join("\n").includes("reading `a.ts` ×3"));
});

test("activity: a failed tool is an error line, and the run counts as failed", () => {
  const { tracker } = harness();
  tracker.apply({ type: "tool_start", id: "t1", name: "Bash", input: { command: "sleep 10" } });
  tracker.apply({ type: "tool_end", id: "t1", ok: false });

  assert.equal(tracker.currentAction?.status, "failed");
  assert.equal(tracker.failed, true);
  assert.equal(tracker.running, false);
});

test("activity: durations appear only on phases that ended", () => {
  const { tracker, tick } = harness();
  tracker.apply({ type: "text_delta", text: "First phase." });
  tool(tracker, "t1", "Read", { file_path: "a.ts" });
  tick(12_000);

  // Still running: no duration yet, so a live phase never ticks every second.
  assert.doesNotMatch(phaseLines(tracker.currentPhase!).join("\n"), /·\s*\d+s/);

  tracker.apply({ type: "text_delta", text: "Second phase." });
  tool(tracker, "t2", "Bash", { command: "npm test" });

  const [first] = phaseLines(tracker.all[0]!);
  assert.equal(first, "✓ First phase · 12s");
  const [second] = phaseLines(tracker.all[1]!);
  assert.equal(second, "⏳ Second phase");

  tick(51_000);
  tracker.finishAll("ok");
  const [ended] = phaseLines(tracker.all[1]!);
  assert.equal(ended, "✓ Second phase · 51s");
});

test("activity: duration formatting has no zero padding", () => {
  assert.equal(formatDuration(999), "0s");
  assert.equal(formatDuration(42_000), "42s");
  assert.equal(formatDuration(60_000), "1m");
  assert.equal(formatDuration(63_000), "1m 3s");
  assert.equal(formatDuration(3_600_000), "1h");
  assert.equal(formatDuration(3_720_000), "1h 2m");
});

// The answer's stats footer (`_done in 1m 3s · Opus 5.5 · …_`) lives in
// src/stats.ts with the rest of the stats rendering; see test/stats.test.ts.

// ---------------------------------------------------------------------------
// Block Kit
// ---------------------------------------------------------------------------

/** The rich text Slack expects for a task's details, one array per bullet. */
function bullets(...lines: object[][]): object {
  return {
    type: "rich_text",
    elements: [
      {
        type: "rich_text_list",
        style: "bullet",
        elements: lines.map((elements) => ({ type: "rich_text_section", elements })),
      },
    ],
  };
}

test("activity: a run with no tool action produces no activity message", () => {
  const { tracker } = harness();
  assert.deepEqual(activityBlocks({ tracker, outcome: "running", stopValue: "run-1" }), []);
  assert.deepEqual(activityBlocks({ tracker, outcome: "ok" }), []);
});

test("activity: the running plan shows the latest phase title and a Stop button", () => {
  const { tracker } = harness();
  tracker.apply({ type: "text_delta", text: "Look at the tests." });
  tracker.apply({ type: "tool_start", id: "t1", name: "Bash", input: { command: "npm test" } });

  const blocks = activityBlocks({ tracker, outcome: "running", stopValue: "run-1" });
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0], {
    type: "plan",
    title: "Look at the tests",
    tasks: [
      {
        type: "task_card",
        task_id: "phase-1",
        title: "Look at the tests",
        status: "in_progress",
        details: bullets([
          { type: "text", text: "Running " },
          { type: "text", text: "npm test", style: { code: true } },
        ]),
      },
    ],
  });

  const actions = blocks[1] as { elements?: Array<{ action_id?: string; value?: string }> };
  assert.equal(actions.elements?.[0]?.action_id, "claude_stop");
  assert.equal(actions.elements?.[0]?.value, "run-1");
});

test("activity: a finished plan is headed by the outcome and has no button", () => {
  const { tracker, tick } = harness();
  tool(tracker, "t1", "Read", { file_path: "a.ts" });
  tick(42_000);

  tracker.finishAll("ok");
  // The only action already is the title, so it is not repeated as a bullet.
  assert.deepEqual(activityBlocks({ tracker, outcome: "ok", elapsedMs: 102_000 }), [
    {
      type: "plan",
      title: "Completed · 1m 42s",
      tasks: [
        {
          type: "task_card",
          task_id: "phase-1",
          title: "Reading a.ts · 42s",
          status: "complete",
        },
      ],
    },
  ]);

  const completed = activityBlocks({ tracker, outcome: "ok", layout: "text" });
  assert.equal(completed.length, 1);
  const section = completed[0] as { text?: { text?: string } };
  assert.ok(section.text?.text?.startsWith("*Completed*"));
  assert.ok(section.text?.text?.includes("✓ reading `a.ts` · 42s"));
  assert.equal(activityFallbackText(tracker, "ok"), "Completed");

  assert.equal(outcomeTitle("ok"), "Completed");
  assert.equal(outcomeTitle("failed"), "Failed");
  assert.equal(outcomeTitle("stopped"), "Stopped");
});

test("activity: plan bullets are chronological, with repeats, failures and subagents", () => {
  const { tracker } = harness();
  tracker.apply({ type: "text_delta", text: "Search for the thread." });
  for (const id of ["t1", "t2"]) {
    tool(tracker, id, "mcp__slackuser__slack_search_public", { query: "lily roadmap" });
  }
  tracker.apply({ type: "tool_start", id: "t3", name: "WebSearch", input: { query: "a & b" } });
  tracker.apply({ type: "tool_end", id: "t3", ok: false });
  tracker.apply({ type: "subagent_start", id: "s1", agent: "researcher", description: "find docs" });

  assert.deepEqual(planBlock({ tracker, outcome: "running" }).tasks?.[0]?.details, bullets(
    [{ type: "text", text: "Searching Slack: lily roadmap ×2" }],
    [{ type: "text", text: "Searching the web: a & b (failed)" }],
    [{ type: "text", text: "Researcher · find docs" }],
  ));
});

test("activity: a call cut short by Stop is not called a failure", () => {
  const { tracker } = harness();
  tracker.apply({ type: "tool_start", id: "t1", name: "WebSearch", input: { query: "x" } });
  tracker.finishAll("stopped");

  const task = planBlock({ tracker, outcome: "stopped", elapsedMs: 3000 }).tasks?.[0];
  assert.equal(task?.status, "error");
  assert.deepEqual(
    task?.details,
    bullets([{ type: "text", text: "Searching the web: x (not completed)" }]),
  );
});

test("activity: stopped and failed runs leave the open phase as an error", () => {
  for (const outcome of ["stopped", "failed"] as const) {
    const { tracker } = harness();
    tracker.apply({ type: "tool_start", id: "t1", name: "Bash", input: { command: "npm test" } });
    tracker.finishAll(outcome);

    assert.equal(tracker.currentPhase?.status, "error");
    assert.equal(tracker.currentAction?.status, "failed");
    assert.match(planText(tracker, outcome), new RegExp(`^\\*${outcomeTitle(outcome)}\\*`));
  }
});

test("activity: the plan stays inside one Slack section", () => {
  const { tracker } = harness({ maxActions: 20 });
  for (let phase = 0; phase < MAX_PHASES; phase += 1) {
    for (let action = 0; action < 20; action += 1) {
      tool(tracker, `p${phase}a${action}`, "Bash", {
        command: `npm run task-${phase}-${action}-abcdefgh`,
      });
    }
    tracker.apply({ type: "text_delta", text: `Phase ${phase}.` });
  }

  const text = planText(tracker, "ok");
  assert.ok(text.length <= 2900, `plan is ${text.length} chars`);
  assert.ok(text.includes("… "), "old phases are summarised");
  assert.equal(DEFAULT_MAX_ACTIONS, 8);
});

test("activity: events feed the tracker without throwing on unknown shapes", () => {
  const { tracker } = harness();
  const events: AgentEvent[] = [
    { type: "thinking" },
    { type: "thinking", summary: "Reading the request" },
    { type: "text_delta", text: "hi" },
    { type: "done", text: "hi", model: "m" },
  ];
  for (const event of events) tracker.apply(event);
  assert.equal(tracker.hasActions, false);
});
