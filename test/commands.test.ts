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
