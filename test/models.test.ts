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
  modelPickerBlocks,
  modelRejectionMessage,
  modelResetText,
  modelSavedText,
  modelSetText,
  normalizeModel,
  parseAllowedModels,
  resolveModel,
} from "../src/models.ts";

const policy = buildModelPolicy({});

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
    assert.match(result.message, /claude-sonnet-5-5/);
    assert.match(result.message, /claude-haiku-5-5/);
    // Only the allowed list is authoritative; the rejected input is echoed
    // back so the user can see what was ignored.
    const allowedPart = result.message.slice(result.message.indexOf("Allowed:"));
    assert.doesNotMatch(allowedPart, /claude-opus-5-5/);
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
  assert.match(describeAllowedModels(policy), /`claude-opus-5-5`, `claude-sonnet-5-5`/);

  const flag = modelRejectionMessage("bogus", policy, "flag");
  assert.match(flag, /bogus/);
  assert.match(flag, /claude-fable-5-2/);
  assert.doesNotMatch(flag, /\/claude-model default/);

  const command = modelRejectionMessage("", policy, "command");
  assert.match(command, /No model was given/);
  assert.match(command, /\/claude-model default/);

  const missing = modelRejectionMessage("", policy, "flag");
  assert.match(missing, /no value/);

  assert.match(modelSavedText("claude-haiku-5-5", policy), /claude-haiku-5-5/);

  // `!model` shares the picker/confirmation texts and points at `--model` for a
  // one-off, while still naming the reset command for that surface.
  assert.match(
    modelCurrentText({ current: "claude-haiku-5-5", usingDefault: false, policy }),
    /Your model is `claude-haiku-5-5`\./,
  );
  assert.match(
    modelCurrentText({ current: DEFAULT_MODEL, usingDefault: true, policy }),
    /\(default\)/,
  );
  assert.match(modelSetText("claude-haiku-5-5", policy), /--model/);
  assert.match(modelResetText(policy), /`claude-opus-5-5`/);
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

  const options = select.options as Array<{ value: string }>;
  assert.deepEqual(
    options.map((option) => option.value),
    [...policy.allowed],
  );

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
