import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import { parseBangCommand, stripMention } from "../src/commands.ts";

const BOT = "U0BOT";

test("stripMention removes a bot mention, including the labelled form", () => {
  assert.equal(stripMention("<@U0BOT> hi", BOT), "hi");
  assert.equal(stripMention("<@U0BOT|claude> hi", BOT), "hi");
  assert.equal(stripMention("  hi  ", BOT), "hi");
  assert.equal(stripMention("<@U0BOT>", BOT), "");

  // Without a bot id nothing can be stripped, only trimmed.
  assert.equal(stripMention("<@U0BOT> hi", ""), "<@U0BOT> hi");
});

test("!stop is only a command on its own", () => {
  assert.deepEqual(parseBangCommand("!stop"), { kind: "stop" });
  assert.deepEqual(parseBangCommand("  !STOP  "), { kind: "stop" });
  assert.deepEqual(parseBangCommand("<@U0BOT> !stop", BOT), { kind: "stop" });

  // An argument makes it a prompt, not a stop; `!stops` is not a command.
  assert.equal(parseBangCommand("!stop please"), null);
  assert.equal(parseBangCommand("!stops"), null);
  assert.equal(parseBangCommand("stopping !stop"), null);
});

test("!model with no argument is the picker", () => {
  assert.deepEqual(parseBangCommand("!model"), { kind: "model", argument: "" });
  assert.deepEqual(parseBangCommand("  !model  "), { kind: "model", argument: "" });
  assert.deepEqual(parseBangCommand("<@U0BOT> !model", BOT), {
    kind: "model",
    argument: "",
  });
});

test("!model takes one trimmed argument and keeps its case", () => {
  assert.deepEqual(parseBangCommand("!model sonnet"), {
    kind: "model",
    argument: "sonnet",
  });
  assert.deepEqual(parseBangCommand("!model   SoNnEt   "), {
    kind: "model",
    argument: "SoNnEt",
  });
  assert.deepEqual(parseBangCommand("<@U0BOT> !model claude-haiku-5-5", BOT), {
    kind: "model",
    argument: "claude-haiku-5-5",
  });
  assert.deepEqual(parseBangCommand("!model default"), {
    kind: "model",
    argument: "default",
  });

  // Tabs and newlines are whitespace too.
  assert.deepEqual(parseBangCommand("!model\thaiku"), {
    kind: "model",
    argument: "haiku",
  });
});

test("case and extra spaces do not change the match", () => {
  assert.deepEqual(parseBangCommand("!MODEL"), { kind: "model", argument: "" });
  assert.deepEqual(parseBangCommand("  !MoDeL   Opus  "), {
    kind: "model",
    argument: "Opus",
  });
});

test("near misses are ordinary prompts", () => {
  // A different word that merely starts with `!model`.
  assert.equal(parseBangCommand("!models"), null);
  assert.equal(parseBangCommand("!modelselect sonnet"), null);

  // The command is not the whole text.
  assert.equal(parseBangCommand("please !model sonnet"), null);
  assert.equal(parseBangCommand("what does !model do"), null);
  assert.deepEqual(parseBangCommand("!model sonnet, then explain"), {
    kind: "model",
    argument: "sonnet, then explain",
  });

  // No `!` at all.
  assert.equal(parseBangCommand("model sonnet"), null);
  assert.equal(parseBangCommand(""), null);
  assert.equal(parseBangCommand("   "), null);
});

test("the bang is required and the command cannot be glued to a mention", () => {
  // `! model` is not `!model`.
  assert.equal(parseBangCommand("! model"), null);
  assert.deepEqual(parseBangCommand("<@U0BOT>!model", BOT), { kind: "model", argument: "" });
});

test("!stats is a command with an optional argument", () => {
  assert.deepEqual(parseBangCommand("!stats"), { kind: "stats", argument: "" });
  assert.deepEqual(parseBangCommand("  !STATS  "), { kind: "stats", argument: "" });
  assert.deepEqual(parseBangCommand("<@U0BOT> !stats", BOT), {
    kind: "stats",
    argument: "",
  });
  assert.deepEqual(parseBangCommand("<@U0BOT|claude> !stats on", BOT), {
    kind: "stats",
    argument: "on",
  });
  assert.deepEqual(parseBangCommand("!stats on"), { kind: "stats", argument: "on" });
  assert.deepEqual(parseBangCommand("!stats off"), { kind: "stats", argument: "off" });
  assert.deepEqual(parseBangCommand("!stats full"), { kind: "stats", argument: "full" });
  assert.deepEqual(parseBangCommand("!stats all"), { kind: "stats", argument: "all" });
  // The argument keeps its case and inner spacing, like `!model`.
  assert.deepEqual(parseBangCommand("!stats  Full "), { kind: "stats", argument: "Full" });
  assert.deepEqual(parseBangCommand("!stats\ton"), { kind: "stats", argument: "on" });
});

test("!stats near misses are ordinary prompts", () => {
  assert.equal(parseBangCommand("!statistics"), null);
  assert.equal(parseBangCommand("!stats2"), null);
  assert.equal(parseBangCommand("stats"), null);
  assert.equal(parseBangCommand("show me !stats"), null);
  // No whitespace after the command: not glued input, so not a command.
  assert.equal(parseBangCommand("!stats!"), null);
  // A longer argument is still `!stats` (the handler explains the options).
  assert.deepEqual(parseBangCommand("!stats on please"), {
    kind: "stats",
    argument: "on please",
  });
});

test("!help, !memory and !tasks are commands with their own arguments", () => {
  assert.deepEqual(parseBangCommand("!help"), { kind: "help" });
  assert.deepEqual(parseBangCommand("  !HELP "), { kind: "help" });
  assert.deepEqual(parseBangCommand("<@U0BOT> !help", BOT), { kind: "help" });
  assert.equal(parseBangCommand("!help me"), null);

  assert.deepEqual(parseBangCommand("!memory"), { kind: "memory", argument: "" });
  assert.deepEqual(parseBangCommand("!memory channel"), {
    kind: "memory",
    argument: "channel",
  });
  assert.deepEqual(parseBangCommand("!memory forget abc-123"), {
    kind: "memory",
    argument: "forget abc-123",
  });
  assert.deepEqual(parseBangCommand("!memory clear"), {
    kind: "memory",
    argument: "clear",
  });
  assert.deepEqual(parseBangCommand("!memory channel", BOT), {
    kind: "memory",
    argument: "channel",
  });
  assert.equal(parseBangCommand("!memories"), null);
  assert.equal(parseBangCommand("tell me !memory"), null);

  assert.deepEqual(parseBangCommand("!tasks"), { kind: "tasks", argument: "" });
  assert.deepEqual(parseBangCommand("!tasks pause s1"), {
    kind: "tasks",
    argument: "pause s1",
  });
  assert.deepEqual(parseBangCommand("!tasks resume s1"), {
    kind: "tasks",
    argument: "resume s1",
  });
  assert.deepEqual(parseBangCommand("!tasks delete s1"), {
    kind: "tasks",
    argument: "delete s1",
  });
  assert.equal(parseBangCommand("!task"), null);
  assert.equal(parseBangCommand("show !tasks"), null);
});

test("!effort, !configure, !mute/!unmute, !budget and session commands parse", () => {
  assert.deepEqual(parseBangCommand("!effort"), { kind: "effort", argument: "" });
  assert.deepEqual(parseBangCommand("!effort xhigh"), { kind: "effort", argument: "xhigh" });
  assert.deepEqual(parseBangCommand("!effort default"), { kind: "effort", argument: "default" });
  assert.equal(parseBangCommand("!efforts high"), null);

  assert.deepEqual(parseBangCommand("!configure"), { kind: "configure" });
  assert.equal(parseBangCommand("!configure please"), null);
  assert.deepEqual(parseBangCommand("!mute"), { kind: "mute" });
  assert.deepEqual(parseBangCommand("!unmute"), { kind: "unmute" });
  assert.equal(parseBangCommand("!muted"), null);

  assert.deepEqual(parseBangCommand("!budget"), { kind: "budget", argument: "" });
  assert.deepEqual(parseBangCommand("!budget 20"), { kind: "budget", argument: "20" });
  assert.deepEqual(parseBangCommand("!budget off"), { kind: "budget", argument: "off" });

  assert.deepEqual(parseBangCommand("!status"), { kind: "status" });
  assert.deepEqual(parseBangCommand("!restart"), { kind: "restart" });
  assert.equal(parseBangCommand("!restarts"), null);
  assert.deepEqual(parseBangCommand("!fork do the next step"), {
    kind: "fork",
    argument: "do the next step",
  });
  assert.deepEqual(parseBangCommand("!fork"), { kind: "fork", argument: "" });
});

test("connectors, skills, knowledge and research commands parse", () => {
  assert.deepEqual(parseBangCommand("!connectors"), { kind: "connectors", argument: "" });
  assert.deepEqual(parseBangCommand("!connectors enable linear"), {
    kind: "connectors",
    argument: "enable linear",
  });
  assert.deepEqual(parseBangCommand("!skills"), { kind: "skills" });
  assert.equal(parseBangCommand("!skill"), null);
  assert.deepEqual(parseBangCommand("!knowledge add"), {
    kind: "knowledge",
    argument: "add",
  });
  assert.deepEqual(parseBangCommand("!knowledge remove abc"), {
    kind: "knowledge",
    argument: "remove abc",
  });
  assert.deepEqual(parseBangCommand("!research what changed in 2026"), {
    kind: "research",
    argument: "what changed in 2026",
  });
  assert.deepEqual(parseBangCommand("<@U0BOT> !research why", BOT), {
    kind: "research",
    argument: "why",
  });
});
