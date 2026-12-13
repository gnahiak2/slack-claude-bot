/**
 * Model selection: aliases, the allow list, the per-message `--model` flag, and
 * the order in which a run's model is decided.
 *
 * The rules are pure functions so they are unit-tested without Slack or the
 * Agent SDK:
 *
 *   1. a `--model <alias|id>` prefix on the message      (this run only)
 *   2. the user's saved preference (`/claude-model`)     (persisted)
 *   3. `CLAUDE_MODEL`                                    (server default)
 *
 * Every candidate is checked against `ALLOWED_MODELS`; anything else is refused
 * with a message that lists what is allowed.
 */

import type { types } from "@slack/bolt";

/** Used when `CLAUDE_MODEL` is unset (it must also be in the allow list). */
export const DEFAULT_MODEL = "claude-opus-5-5";

/** Short names accepted anywhere a model id is accepted. */
export const MODEL_ALIASES: Readonly<Record<string, string>> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
};

/** Used when `ALLOWED_MODELS` is unset. */
export const DEFAULT_ALLOWED_MODELS: readonly string[] = [
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-fable-5-2",
];

/** The word that means "forget my preference" / "use the server default". */
export const MODEL_DEFAULT_KEYWORD = "default";

/**
 * A model id, strictly enough to be safe in a Slack message and a log line:
 * no whitespace, no control characters, no leading dash.
 */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

/** Block Kit ids for the `/claude-model` picker. */
export const MODEL_SELECT_ACTION_ID = "claude_model_select";
export const MODEL_SELECT_BLOCK_ID = "claude_model_block";

export interface ModelPolicy {
  /** Full model ids, in the order they should be offered. Never empty. */
  allowed: readonly string[];
  /** The model used when the user has no preference. Always in `allowed`. */
  defaultModel: string;
}

/** True when `value` is the reset keyword rather than a model. */
export function isDefaultKeyword(value: string): boolean {
  return value.trim().toLowerCase() === MODEL_DEFAULT_KEYWORD;
}

/**
 * Resolve an alias to its full id, trim, and return null when the input cannot
 * be a model id at all. Does NOT check the allow list: that is `validateModel`.
 */
export function normalizeModel(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (isDefaultKeyword(trimmed)) return MODEL_DEFAULT_KEYWORD;

  const alias = MODEL_ALIASES[trimmed.toLowerCase()];
  if (alias !== undefined) return alias;

  return MODEL_ID_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * Find `candidate` in `allowed`, comparing ids case-insensitively but returning
 * the spelling from the list. Returns null when it is not allowed.
 */
export function matchAllowedModel(
  candidate: string,
  allowed: readonly string[],
): string | null {
  const wanted = candidate.toLowerCase();
  return allowed.find((model) => model.toLowerCase() === wanted) ?? null;
}

/** Parse `ALLOWED_MODELS` (comma-separated ids and/or aliases). */
export function parseAllowedModels(raw: string | undefined): string[] {
  const parts = (raw ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  if (parts.length === 0) return [...DEFAULT_ALLOWED_MODELS];

  const resolved: string[] = [];
  const rejected: string[] = [];
  for (const part of parts) {
    const model = normalizeModel(part);
    if (model === null || model === MODEL_DEFAULT_KEYWORD) {
      rejected.push(part);
      continue;
    }
    if (!resolved.some((seen) => seen.toLowerCase() === model.toLowerCase())) {
      resolved.push(model);
    }
  }

  // A typo in ALLOWED_MODELS silently shrinking the list would be worse than
  // refusing to start: say exactly which entries are unusable.
  if (rejected.length > 0) {
    throw new Error(
      `ALLOWED_MODELS contains ${rejected.length === 1 ? "an entry that is" : "entries that are"} ` +
        `not a model name: ${rejected.map((part) => JSON.stringify(part)).join(", ")}`,
    );
  }

  if (resolved.length === 0) return [...DEFAULT_ALLOWED_MODELS];
  return resolved;
}

/**
 * Build the effective policy, failing fast when `CLAUDE_MODEL` cannot be used.
 * Called once at startup, before Slack is touched.
 */
export function buildModelPolicy(args: {
  allowedModels?: string | undefined;
  defaultModel?: string | undefined;
}): ModelPolicy {
  const allowed = parseAllowedModels(args.allowedModels);

  const rawDefault = (args.defaultModel ?? "").trim();
  const requested = rawDefault.length === 0 ? DEFAULT_MODEL : rawDefault;
  const normalized = normalizeModel(requested);

  if (normalized === null || normalized === MODEL_DEFAULT_KEYWORD) {
    throw new Error(
      `CLAUDE_MODEL=${JSON.stringify(requested)} is not a model name (allowed: ${allowed.join(", ")})`,
    );
  }

  const defaultModel = matchAllowedModel(normalized, allowed);
  if (defaultModel === null) {
    throw new Error(
      `CLAUDE_MODEL=${JSON.stringify(requested)} is not in ALLOWED_MODELS (allowed: ${allowed.join(", ")})`,
    );
  }

  return { allowed, defaultModel };
}

/** `opus`, `claude-opus-5-5`, ... for a message body. */
export function describeAllowedModels(policy: ModelPolicy): string {
  return policy.allowed.map((model) => `\`${model}\``).join(", ");
}

/**
 * The reply for a model the policy does not accept. `raw` is only ever a model
 * name the user typed, never a secret; anything Slack could interpret is
 * dropped from the echo (the value is invalid anyway).
 */
export function modelRejectionMessage(
  raw: string,
  policy: ModelPolicy,
  where: "flag" | "command" | "bang",
): string {
  const shown = raw
    .trim()
    .replace(/[<>&|`]/g, "")
    .slice(0, 60);
  const subject =
    shown.length === 0
      ? (where === "flag" ? "That `--model` has no value." : "No model was given.")
      : where === "flag"
        ? `\`--model ${shown}\` isn't a model I can use here.`
        : `\`${shown}\` isn't a model I can use here.`;
  const reset =
    where === "flag"
      ? ""
      : ` Run \`${where === "bang" ? "!model" : "/claude-model"}` +
        ` ${MODEL_DEFAULT_KEYWORD}\` to go back to the default.`;
  return `:x: ${subject} Allowed: ${describeAllowedModels(policy)}.${reset}`;
}

/** `Your model is …`, shown by `/claude-model` and `!model`. */
export function modelCurrentText(args: {
  current: string;
  /** True when the user never picked one (the server default applies). */
  usingDefault: boolean;
  policy: ModelPolicy;
}): string {
  const suffix = args.usingDefault ? " (default)" : "";
  const allowed = describeAllowedModels(args.policy);
  return `Your model is \`${args.current}\`${suffix}. Allowed: ${allowed}.`;
}

/** Text confirming a choice, used by `/claude-model` and the picker. */
export function modelSavedText(model: string, policy: ModelPolicy): string {
  if (model === policy.defaultModel) {
    return `:white_check_mark: Saved. You're on the default model, \`${model}\`.`;
  }
  return `:white_check_mark: Saved. Your messages now run on \`${model}\`.`;
}

/**
 * Confirmation for `!model <name>`: the saved preference, plus the reminder
 * that `--model` exists for a single message.
 */
export function modelSetText(model: string, policy: ModelPolicy): string {
  return `${modelSavedText(model, policy)} Use \`--model <name>\` for a single message.`;
}

/** Confirmation for `default` (reset), with the same per-message hint. */
export function modelResetText(policy: ModelPolicy): string {
  return (
    `:rewind: Back on the default model, \`${policy.defaultModel}\`. ` +
    "Use `--model <name>` for a single message."
  );
}

export interface ModelFlag {
  /** The message with the flag removed and surrounding whitespace trimmed. */
  text: string;
  /** Raw value after `--model`, or null when the message has no flag at all. */
  value: string | null;
  /** True when the message starts with `--model` followed by nothing. */
  missingValue: boolean;
}

/**
 * Match `--model <value>` at the *start* of a message (after the bot mention
 * was stripped). `--model=sonnet` is accepted too, as are extra spaces.
 */
const MODEL_FLAG_PATTERN = /^\s*--model(?:=|\s+|$)(\S*)\s*/;

export function extractModelFlag(text: string): ModelFlag {
  const match = MODEL_FLAG_PATTERN.exec(text);
  if (match === null) {
    return { text: text.trim(), value: null, missingValue: false };
  }

  const value = match[1] ?? "";
  return {
    text: text.slice(match[0].length).trim(),
    value: value.length > 0 ? value : null,
    missingValue: value.length === 0,
  };
}

export type ModelSource = "flag" | "preference" | "default";

export type ModelResolution =
  | { ok: true; model: string; source: ModelSource }
  | { ok: false; source: ModelSource; message: string };

/**
 * Decide the model for one run.
 *
 * `flag` is the raw `--model` value (null when absent) and `preference` the
 * saved per-user model (null when unset). An explicit flag is refused when it
 * is not allowed; a saved preference that is no longer allowed (because
 * `ALLOWED_MODELS` changed) is ignored instead of breaking every run for that
 * user.
 */
export function resolveModel(args: {
  flag?: string | null;
  preference?: string | null;
  policy: ModelPolicy;
}): ModelResolution {
  const { policy } = args;

  const flag = (args.flag ?? "").trim();
  if (flag.length > 0) {
    if (isDefaultKeyword(flag)) {
      return { ok: true, model: policy.defaultModel, source: "default" };
    }
    const normalized = normalizeModel(flag);
    const allowed = normalized === null ? null : matchAllowedModel(normalized, policy.allowed);
    if (allowed === null) {
      return { ok: false, source: "flag", message: modelRejectionMessage(flag, policy, "flag") };
    }
    return { ok: true, model: allowed, source: "flag" };
  }

  const preference = (args.preference ?? "").trim();
  if (preference.length > 0) {
    const normalized = normalizeModel(preference) ?? "";
    const allowed = normalized.length > 0 ? matchAllowedModel(normalized, policy.allowed) : null;
    if (allowed !== null) return { ok: true, model: allowed, source: "preference" };
  }

  return { ok: true, model: policy.defaultModel, source: "default" };
}

/** Options for a model picker, one per allowed model. */
export function modelSelectOptions(policy: ModelPolicy): types.PlainTextOption[] {
  return policy.allowed.map((model) => ({
    text: { type: "plain_text", text: model },
    value: model,
  }));
}

/**
 * The `static_select` itself, with the current model preselected when it is
 * still allowed. A current value outside the list (e.g. `ALLOWED_MODELS`
 * changed) deliberately gets no `initial_option`: Slack rejects one that is not
 * in `options`.
 */
export function modelSelectElement(
  current: string,
  policy: ModelPolicy,
  actionId: string = MODEL_SELECT_ACTION_ID,
): types.StaticSelect {
  const options = modelSelectOptions(policy);
  const initial = options.find((option) => option.value === current);

  return {
    type: "static_select",
    action_id: actionId,
    placeholder: { type: "plain_text", text: "Pick a model" },
    options,
    ...(initial ? { initial_option: initial } : {}),
  };
}

/**
 * Block Kit for `/claude-model` and the App Home model section: what the user
 * is on now, plus a static select of the allowed models with the current one
 * preselected. The action id is a parameter so Home can use its own handler.
 */
export function modelPickerBlocks(
  current: string,
  policy: ModelPolicy,
  actionId: string = MODEL_SELECT_ACTION_ID,
  blockId: string = MODEL_SELECT_BLOCK_ID,
): types.KnownBlock[] {
  return [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          `*Model:* \`${current}\`` +
          (current === policy.defaultModel ? " (the server default)" : ""),
      },
    },
    {
      type: "actions",
      block_id: blockId,
      elements: [modelSelectElement(current, policy, actionId)],
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text:
            `Tip: start a message with \`--model <name>\` to use a model once. ` +
            `\`/claude-model ${MODEL_DEFAULT_KEYWORD}\` resets.`,
        },
      ],
    },
  ];
}

