import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_ALLOWED_MODELS,
  DEFAULT_MODEL,
  MODEL_ALIASES,
  buildModelPolicy,
  describeAllowedModels,
  extractModelFlag,
  isDefaultKeyword,
  modelCurrentText,
  modelDisplayName,
  modelPickerBlocks,
  modelRejectionMessage,
  modelResetText,
  modelSavedText,
  modelSelectOptions,
  modelSetText,
  normalizeModel,
  parseAllowedModels,
  resolveModel,
} from "../src/models.ts";
import { parseBangCommand } from "../src/commands.ts";

const policy = buildModelPolicy({});

test("display names: an id is shown as family plus dotted version", () => {
  assert.equal(modelDisplayName("claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelDisplayName("claude-sonnet-5-5"), "Sonnet 5.5");
  assert.equal(modelDisplayName("claude-haiku-5-5"), "Haiku 5.5");
  assert.equal(modelDisplayName("claude-fable-5-2"), "Fable 5.2");
  assert.equal(modelDisplayName("claude-opus-4-8"), "Opus 4.8");
  assert.equal(modelDisplayName("claude-opus-5"), "Opus 5");
  assert.equal(modelDisplayName("claude-sonnet-4-6"), "Sonnet 4.6");

  // A dated snapshot loses the date, which is an id detail, not a name.
  assert.equal(modelDisplayName("claude-haiku-4-5-20251001"), "Haiku 4.5");
  assert.equal(modelDisplayName("claude-sonnet-5-5-20260101"), "Sonnet 5.5");

  // A variant suffix becomes a readable marker.
  assert.equal(modelDisplayName("claude-opus-5-5[1m]"), "Opus 5.5 (1M)");
  assert.equal(modelDisplayName("claude-sonnet-4-5[1m]"), "Sonnet 4.5 (1M)");
});

test("display names: anything unrecognised is returned unchanged, never thrown", () => {
  for (const weird of [
    "",
    "   ",
    "claude-",
    "claude-5-5", // family is not a word
    "claude-3-5-sonnet-20241022",
    "claude-opus-beta",
    "gpt-4",
    "Opus 5.5",
    "../etc/passwd",
  ]) {
    assert.equal(modelDisplayName(weird), weird, JSON.stringify(weird));
  }
});

test("aliases resolve to full ids", () => {
  assert.equal(normalizeModel("opus"), "claude-opus-5-5");
  assert.equal(normalizeModel("sonnet"), "claude-sonnet-5-5");
  assert.equal(normalizeModel("haiku"), "claude-haiku-5-5");
  assert.equal(normalizeModel("fable"), "claude-fable-5-2");

  // Case and surrounding whitespace do not matter.
  assert.equal(normalizeModel("  SoNnEt  "), "claude-sonnet-5-5");

  // Every alias maps to a model in the default allow list.
  for (const full of Object.values(MODEL_ALIASES)) {
    assert.ok(DEFAULT_ALLOWED_MODELS.includes(full), full);
  }
});

test("full ids pass through, junk is not a model name", () => {
  assert.equal(normalizeModel("claude-opus-5-5"), "claude-opus-5-5");
  assert.equal(normalizeModel("claude-sonnet-5-5-20260101"), "claude-sonnet-5-5-20260101");
  assert.equal(normalizeModel("default"), "default");
  assert.equal(isDefaultKeyword(" DEFAULT "), true);

  for (const junk of ["", "   ", "-claude", "two words", "claude opus", "claude\topus"]) {
    assert.equal(normalizeModel(junk), null, JSON.stringify(junk));
  }
  assert.equal(normalizeModel(`claude-${"x".repeat(300)}`), null);
});

test("ALLOWED_MODELS parsing: default, aliases in the list, dedupe, trimming", () => {
  assert.deepEqual(parseAllowedModels(undefined), [...DEFAULT_ALLOWED_MODELS]);
  assert.deepEqual(parseAllowedModels("   "), [...DEFAULT_ALLOWED_MODELS]);
  assert.deepEqual(parseAllowedModels(" , ,"), [...DEFAULT_ALLOWED_MODELS]);

  assert.deepEqual(parseAllowedModels("opus, haiku"), [
    "claude-opus-5-5",
    "claude-haiku-5-5",
  ]);
  assert.deepEqual(
    parseAllowedModels("sonnet, claude-sonnet-5-5, claude-opus-5-5"),
    ["claude-sonnet-5-5", "claude-opus-5-5"],
  );

  // An entry that is not a model name is a configuration error, not a
  // silently shorter list.
  assert.throws(() => parseAllowedModels("sonnet,not a model"), /ALLOWED_MODELS/);
  assert.throws(() => parseAllowedModels("sonnet,default"), /ALLOWED_MODELS/);
});

test("the server default comes from CLAUDE_MODEL and must be allowed", () => {
  assert.equal(buildModelPolicy({}).defaultModel, DEFAULT_MODEL);

  assert.equal(
    buildModelPolicy({ defaultModel: "sonnet" }).defaultModel,
    "claude-sonnet-5-5",
  );
  assert.equal(
    buildModelPolicy({ defaultModel: "claude-haiku-5-5" }).defaultModel,
    "claude-haiku-5-5",
  );

  // Not in the allow list -> refuse to start.
  assert.throws(
    () => buildModelPolicy({ allowedModels: "sonnet", defaultModel: "opus" }),
    /CLAUDE_MODEL=.*not in ALLOWED_MODELS/,
  );
  // Not a model name at all -> refuse to start.
  assert.throws(() => buildModelPolicy({ defaultModel: "not a model" }), /not a model name/);
  assert.throws(() => buildModelPolicy({ defaultModel: "default" }), /not a model name/);

  // Aliases are allowed in the default too.
  const aliased = buildModelPolicy({ allowedModels: "opus,sonnet", defaultModel: "sonnet" });
  assert.deepEqual(aliased.allowed, ["claude-opus-5-5", "claude-sonnet-5-5"]);
  assert.equal(aliased.defaultModel, "claude-sonnet-5-5");
});

test("--model is only a flag at the start of the message", () => {
  assert.deepEqual(extractModelFlag("--model sonnet explain this"), {
    text: "explain this",
    value: "sonnet",
    missingValue: false,
  });

  // Extra whitespace before and after the flag.
  assert.deepEqual(extractModelFlag("   --model    haiku   hi"), {
    text: "hi",
    value: "haiku",
    missingValue: false,
  });

  // `=` form.
  assert.deepEqual(extractModelFlag("--model=claude-opus-5-5 hello"), {
    text: "hello",
    value: "claude-opus-5-5",
    missingValue: false,
  });

  // Flag and nothing else.
  assert.deepEqual(extractModelFlag("--model"), {
    text: "",
    value: null,
    missingValue: true,
  });
  assert.deepEqual(extractModelFlag("--model   "), {
    text: "",
    value: null,
    missingValue: true,
  });

  // Not at the start: left alone, still part of the prompt.
  const mid = extractModelFlag("please use --model sonnet");
  assert.equal(mid.value, null);
  assert.equal(mid.text, "please use --model sonnet");

  // Not a flag at all (no separator after --model).
  assert.equal(extractModelFlag("--modelsonnet hi").value, null);

  // No flag: the text is just trimmed.
  assert.deepEqual(extractModelFlag("  hello  "), {
    text: "hello",
    value: null,
    missingValue: false,
  });
});

test("resolution order: flag > preference > server default", () => {
  const picked = resolveModel({ policy });
  assert.deepEqual(picked, { ok: true, model: DEFAULT_MODEL, source: "default" });

  const fromPref = resolveModel({ preference: "claude-haiku-5-5", policy });
  assert.deepEqual(fromPref, { ok: true, model: "claude-haiku-5-5", source: "preference" });

  // The preference may be stored as an alias, and as different casing.
  assert.deepEqual(resolveModel({ preference: "fable", policy }), {
    ok: true,
    model: "claude-fable-5-2",
    source: "preference",
  });

  const fromFlag = resolveModel({
    flag: "sonnet",
    preference: "claude-haiku-5-5",
    policy,
  });
  assert.deepEqual(fromFlag, { ok: true, model: "claude-sonnet-5-5", source: "flag" });

  // An explicit `default` wins over the preference.
  assert.deepEqual(resolveModel({ flag: "default", preference: "haiku", policy }), {
    ok: true,
    model: DEFAULT_MODEL,
    source: "default",
  });
});

test("unknown or disallowed models are refused with the allowed list", () => {
  const narrow = buildModelPolicy({ allowedModels: "sonnet,haiku", defaultModel: "sonnet" });

  for (const bad of ["opus", "gpt-4", "claude-opus-5-5", "?"]) {
    const result = resolveModel({ flag: bad, policy: narrow });
    assert.equal(result.ok, false, bad);
    if (result.ok) continue;
    assert.match(result.message, /Sonnet 5\.5/);
    assert.match(result.message, /Haiku 5\.5/);
    // Only the allowed list is authoritative; the rejected input is echoed
    // back so the user can see what was ignored.
    const allowedPart = result.message.slice(result.message.indexOf("Allowed:"));
    assert.doesNotMatch(allowedPart, /Opus 5\.5/);
    assert.match(result.message, /--model/);
  }

  // A saved preference that is no longer allowed is ignored (not an error):
  // ALLOWED_MODELS can change under a stored value.
  assert.deepEqual(resolveModel({ preference: "claude-opus-5-5", policy: narrow }), {
    ok: true,
    model: "claude-sonnet-5-5",
    source: "default",
  });

  // A bad flag still fails even when the preference is fine.
  assert.equal(
    resolveModel({ flag: "nope", preference: "sonnet", policy: narrow }).ok,
    false,
  );
});

test("model messages: rejection lists allowed models, footer is short", () => {
  assert.equal(
    describeAllowedModels(policy),
    "Opus 5.5 (`opus`), Sonnet 5.5 (`sonnet`), Haiku 5.5 (`haiku`), Fable 5.2 (`fable`)",
  );

  // A model without an alias shows the id, which is what a user would type.
  const noAlias = buildModelPolicy({
    allowedModels: "claude-opus-4-8",
    defaultModel: "claude-opus-4-8",
  });
  assert.equal(describeAllowedModels(noAlias), "Opus 4.8 (`claude-opus-4-8`)");

  const flag = modelRejectionMessage("bogus", policy, "flag");
  assert.match(flag, /bogus/);
  assert.match(flag, /Fable 5\.2 \(`fable`\)/);
  assert.doesNotMatch(flag, /\/claude-model default/);

  const command = modelRejectionMessage("", policy, "command");
  assert.match(command, /No model was given/);
  assert.match(command, /\/claude-model default/);

  const missing = modelRejectionMessage("", policy, "flag");
  assert.match(missing, /no value/);

  assert.match(modelSavedText("claude-haiku-5-5", policy), /Haiku 5\.5/);

  // `!model` shares the picker/confirmation texts and points at `--model` for a
  // one-off, while still naming the reset command for that surface.
  assert.match(
    modelCurrentText({ current: "claude-haiku-5-5", usingDefault: false, policy }),
    /Your model is `Haiku 5\.5`\./,
  );
  assert.match(
    modelCurrentText({ current: DEFAULT_MODEL, usingDefault: true, policy }),
    /\(default\)/,
  );
  assert.match(modelSetText("claude-haiku-5-5", policy), /--model/);
  assert.match(modelResetText(policy), /`Opus 5\.5`/);
  assert.match(modelResetText(policy), /--model/);

  const bang = modelRejectionMessage("bogus", policy, "bang");
  assert.match(bang, /!model default/);
  assert.doesNotMatch(bang, /\/claude-model default/);

  // A rejected value is echoed back for context, but never in a form Slack
  // would turn into a mention or a link.
  const hostile = modelRejectionMessage("<!channel>&x|y", policy, "flag");
  assert.doesNotMatch(hostile, /</);
  assert.doesNotMatch(hostile, /&/);
  assert.match(hostile, /!channel/);
});

test("the picker preselects the current model and offers only allowed ones", () => {
  const blocks = modelPickerBlocks("claude-haiku-5-5", policy) as Array<
    Record<string, unknown>
  >;

  const actions = blocks.find((block) => block.type === "actions");
  assert.ok(actions);
  const elements = actions.elements as Array<Record<string, unknown>>;
  const select = elements[0];
  assert.ok(select);
  assert.equal(select.type, "static_select");

  const options = select.options as Array<{
    value: string;
    text: { type: string; text: string };
  }>;
  assert.deepEqual(
    options.map((option) => option.value),
    [...policy.allowed],
  );

  // Options show the pretty name; only the value is the raw id.
  assert.deepEqual(
    options.map((option) => option.text.text),
    ["Opus 5.5", "Sonnet 5.5", "Haiku 5.5", "Fable 5.2"],
  );
  assert.equal(options[0]?.text.type, "plain_text");

  const initial = select.initial_option as { value: string };
  assert.equal(initial.value, "claude-haiku-5-5");

  // A current value outside the list (e.g. ALLOWED_MODELS changed) does not
  // produce an initial_option that Slack would reject.
  const stale = modelPickerBlocks("claude-opus-4-1", policy) as Array<
    Record<string, unknown>
  >;
  const staleActions = stale.find((block) => block.type === "actions");
  const staleSelect = (staleActions?.elements as Array<Record<string, unknown>>)[0];
  assert.equal(staleSelect.initial_option, undefined);
});

test("display-style input resolves to full ids for !model, /claude-model and --model", () => {
  // `normalizeModel` accepts what a footer shows, in any casing.
  assert.equal(normalizeModel("Opus 5.5"), "claude-opus-5-5");
  assert.equal(normalizeModel("opus 5.5"), "claude-opus-5-5");
  assert.equal(normalizeModel("Sonnet 5.5"), "claude-sonnet-5-5");
  assert.equal(normalizeModel("sonnet 5.5"), "claude-sonnet-5-5");
  assert.equal(normalizeModel("haiku-5.5"), "claude-haiku-5-5");
  assert.equal(normalizeModel("haiku5.5"), "claude-haiku-5-5");
  assert.equal(normalizeModel("Opus 4.8"), "claude-opus-4-8");
  assert.equal(normalizeModel("opus 5"), "claude-opus-5");
  assert.equal(normalizeModel("Sonnet 4.6"), "claude-sonnet-4-6");

  // A display name only saves when the id behind it is allowed.
  assert.deepEqual(resolveModel({ flag: "Opus 5.5", policy }), {
    ok: true,
    model: "claude-opus-5-5",
    source: "flag",
  });
  const narrower = buildModelPolicy({
    allowedModels: "haiku",
    defaultModel: "haiku",
  });
  assert.equal(resolveModel({ flag: "Sonnet 5.5", policy: narrower }).ok, false);

  // `!model` takes the whole rest of the message as the argument; the same
  // display style then goes through `resolveModel`.
  const bang = parseBangCommand("!model Opus 5.5");
  assert.deepEqual(bang, { kind: "model", argument: "Opus 5.5" });
  if (bang?.kind === "model") {
    assert.deepEqual(resolveModel({ flag: bang.argument, policy }), {
      ok: true,
      model: "claude-opus-5-5",
      source: "flag",
    });
  }

  // `/claude-model sonnet 5.5` hands `body.text` to `resolveModel` unchanged.
  assert.deepEqual(resolveModel({ flag: "sonnet 5.5", policy }), {
    ok: true,
    model: "claude-sonnet-5-5",
    source: "flag",
  });
});

test("--model takes one token, or a version continuation that is a model", () => {
  const allowed = [...DEFAULT_ALLOWED_MODELS];

  // The documented two-token case: `Opus 5.5 fix the bug`.
  assert.deepEqual(extractModelFlag("--model opus 5.5 fix the bug", { allowed }), {
    text: "fix the bug",
    value: "opus 5.5",
    missingValue: false,
  });
  assert.equal(
    extractModelFlag("--model Opus 5.5 fix the bug", { allowed }).value,
    "Opus 5.5",
  );
  assert.equal(
    extractModelFlag("--model sonnet 5.5 fix the bug", { allowed }).value,
    "sonnet 5.5",
  );

  // Single-token display forms still work, so quoting is never needed.
  assert.deepEqual(extractModelFlag("--model haiku-5.5 summarise this", { allowed }), {
    text: "summarise this",
    value: "haiku-5.5",
    missingValue: false,
  });
  assert.equal(
    extractModelFlag("--model haiku5.5 summarise this", { allowed }).value,
    "haiku5.5",
  );
  assert.equal(extractModelFlag("--model=opus 5.5 fix the bug", { allowed }).value, "opus 5.5");

  // A prompt that starts with a number after an alias: `claude-opus-5` is not
  // in the allow list, so the `5` belongs to the prompt. If it is allowed, the
  // version wins instead. This is the documented ambiguity.
  assert.deepEqual(extractModelFlag("--model opus 5 bugs to fix", { allowed }), {
    text: "5 bugs to fix",
    value: "opus",
    missingValue: false,
  });
  assert.deepEqual(
    extractModelFlag("--model opus 5 bugs to fix", {
      allowed: ["claude-opus-5", "claude-opus-5-5"],
    }),
    { text: "bugs to fix", value: "opus 5", missingValue: false },
  );

  // A number that does not complete a model stays in the prompt.
  assert.deepEqual(extractModelFlag("--model opus 9 fix things", { allowed }), {
    text: "9 fix things",
    value: "opus",
    missingValue: false,
  });

  // Ordinary prompts are untouched.
  assert.deepEqual(extractModelFlag("--model opus fix the bug", { allowed }), {
    text: "fix the bug",
    value: "opus",
    missingValue: false,
  });

  // Without an allow list the parser stays a pure one-token flag.
  assert.deepEqual(extractModelFlag("--model opus 5.5 hi"), {
    text: "5.5 hi",
    value: "opus",
    missingValue: false,
  });
});

test("picker options come from the policy with display text and raw values", () => {
  const options = modelSelectOptions(policy);
  assert.deepEqual(
    options.map((option) => ({ text: option.text.text, value: option.value })),
    [
      { text: "Opus 5.5", value: "claude-opus-5-5" },
      { text: "Sonnet 5.5", value: "claude-sonnet-5-5" },
      { text: "Haiku 5.5", value: "claude-haiku-5-5" },
      { text: "Fable 5.2", value: "claude-fable-5-2" },
    ],
  );
});
