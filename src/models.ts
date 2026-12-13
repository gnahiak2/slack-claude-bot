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

/** A trailing dated model suffix (`…-20251001`), never part of the name. */
const MODEL_DATE_SUFFIX = /^\d{8}$/;

/** A trailing variant suffix (`[1m]`, `[200k]`), shown as `(1M)` / `(200K)`. */
const MODEL_VARIANT_SUFFIX = /\[([A-Za-z0-9]{1,8})\]$/;

/**
 * How a model is shown to people: `claude-opus-5-5` -> `Opus 5.5`,
 * `claude-haiku-4-5-20251001` -> `Haiku 4.5`, `claude-opus-5-5[1m]` ->
 * `Opus 5.5 (1M)`.
 *
 * Anything that does not look like `claude-<family>-<version...>` is returned
 * unchanged: this is display sugar, never a validator, so it cannot throw.
 */
export function modelDisplayName(id: string): string {
  const value = typeof id === "string" ? id.trim() : "";
  if (value.length === 0 || !/^claude-/i.test(value)) return id;

  let rest = value.slice("claude-".length);

  let suffix = "";
  const variant = MODEL_VARIANT_SUFFIX.exec(rest);
  if (variant !== null) {
    suffix = ` (${(variant[1] ?? "").toUpperCase()})`;
    rest = rest.slice(0, variant.index);
  }

  const parts = rest.split("-").filter((part) => part.length > 0);
  // `claude-20251001` and friends: nothing to name.
  if (parts.length === 0) return id;
  if (parts.length > 1 && MODEL_DATE_SUFFIX.test(parts[parts.length - 1] ?? "")) {
    parts.pop();
  }

  const family = parts[0] ?? "";
  const versions = parts.slice(1);
  if (!/^[A-Za-z]+$/.test(family)) return id;
  if (!versions.every((part) => /^\d+$/.test(part))) return id;

  const name = family.charAt(0).toUpperCase() + family.slice(1).toLowerCase();
  const version = versions.length > 0 ? ` ${versions.join(".")}` : "";
  return `${name}${version}${suffix}`;
}

/** The short name (`opus`) a model is also known by, or null. */
export function modelAliasFor(id: string): string | null {
  const wanted = id.trim().toLowerCase();
  for (const [alias, model] of Object.entries(MODEL_ALIASES)) {
    if (model.toLowerCase() === wanted) return alias;
  }
  return null;
}

/**
 * A display-style model name (`Opus 5.5`, `opus 5.5`, `haiku-5.5`,
 * `haiku5.5`) as a full id, or null. The family is lowercased and the version
 * parts are joined with `-`, so `Opus 5.5` and `claude-opus-5-5` agree.
 */
function displayModelId(input: string): string | null {
  // A trailing variant marker carries no id information here; drop it.
  const trimmed = input.replace(/\s*\[[A-Za-z0-9]{1,8}\]\s*$/, "").trim();
  const match = /^([A-Za-z]+)(?:[\s-]+)?(\d+(?:[.\-]\d+)*)$/.exec(trimmed);
  if (match === null) return null;

  const family = (match[1] ?? "").toLowerCase();
  const version = (match[2] ?? "").replace(/[.\s]+/g, "-");
  if (family.length === 0 || version.length === 0 || family === "claude") return null;

  const id = `claude-${family}-${version}`;
  return MODEL_ID_PATTERN.test(id) ? id : null;
}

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
 * Resolve an alias, a full id or a display-style name (`Opus 5.5`) to a full
 * id, trim, and return null when the input cannot be a model id at all. Does
 * NOT check the allow list: that is `validateModel`.
 */
export function normalizeModel(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (isDefaultKeyword(trimmed)) return MODEL_DEFAULT_KEYWORD;

  const alias = MODEL_ALIASES[trimmed.toLowerCase()];
  if (alias !== undefined) return alias;

  // A full id is taken as-is: never re-read `claude-…` as a display name.
  if (/^claude-/i.test(trimmed)) {
    return MODEL_ID_PATTERN.test(trimmed) ? trimmed : null;
  }

  // Display-style names users can copy from a footer: `Opus 5.5`, `haiku-5.5`.
  const display = displayModelId(trimmed);
  if (display !== null) return display;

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

/** `Opus 5.5 (\`opus\`), …` for a message body. */
export function describeAllowedModels(policy: ModelPolicy): string {
  return policy.allowed
    .map((model) => {
      // The alias is the shortest thing a user can type; without one, the id is.
      const typed = modelAliasFor(model) ?? model;
      return `${modelDisplayName(model)} (\`${typed}\`)`;
    })
    .join(", ");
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
  return `Your model is \`${modelDisplayName(args.current)}\`${suffix}. Allowed: ${allowed}.`;
}

/** Text confirming a choice, used by `/claude-model` and the picker. */
export function modelSavedText(model: string, policy: ModelPolicy): string {
  const shown = modelDisplayName(model);
  if (model === policy.defaultModel) {
    return `:white_check_mark: Saved. You're on the default model, \`${shown}\`.`;
  }
  return `:white_check_mark: Saved. Your messages now run on \`${shown}\`.`;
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
    `:rewind: Back on the default model, \`${modelDisplayName(policy.defaultModel)}\`. ` +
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
const MODEL_FLAG_PREFIX = /^\s*--model(?:=|\s+|$)/;

/** A version continuation: `5`, `5.5`, `4.5-1`. */
const MODEL_FLAG_VERSION = /^[.\-]?\d+(?:[.\-]\d+)*$/;

/** Options for `extractModelFlag`. */
export interface ModelFlagOptions {
  /**
   * The full ids that are allowed. Supplying them lets a display-style value
   * (`--model Opus 5.5`) take more than one token, and only when the joined
   * value is a model that exists.
   */
  allowed?: readonly string[];
}

function isAllowedInput(value: string, allowed: readonly string[]): boolean {
  const normalized = normalizeModel(value);
  return normalized !== null && matchAllowedModel(normalized, allowed) !== null;
}

export function extractModelFlag(
  text: string,
  options: ModelFlagOptions = {},
): ModelFlag {
  const prefix = MODEL_FLAG_PREFIX.exec(text);
  if (prefix === null) {
    return { text: text.trim(), value: null, missingValue: false };
  }

  const rest = text.slice(prefix[0].length);
  const tokens: Array<{ value: string; end: number }> = [];
  const token = /\S+/g;
  for (let match = token.exec(rest); match !== null; match = token.exec(rest)) {
    tokens.push({ value: match[0], end: match.index + match[0].length });
  }

  const first = tokens[0];
  if (first === undefined) {
    return { text: "", value: null, missingValue: true };
  }

  // `--model Opus 5.5` is one model in two tokens. Only version-shaped tokens
  // can extend the value, so `--model opus fix the bug` is untouched.
  const candidates: Array<{ value: string; end: number }> = [first];
  if (options.allowed !== undefined) {
    for (let index = 1; index < tokens.length && candidates.length < 3; index += 1) {
      const next = tokens[index];
      const previous = candidates[candidates.length - 1];
      if (next === undefined || previous === undefined) break;
      if (!MODEL_FLAG_VERSION.test(next.value)) break;
      candidates.push({ value: `${previous.value} ${next.value}`, end: next.end });
    }
  }

  // The longest value that is an allowed model wins; otherwise the first token
  // is the value and any number after it belongs to the prompt.
  let chosen = first;
  if (options.allowed !== undefined) {
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const candidate = candidates[index];
      if (candidate !== undefined && isAllowedInput(candidate.value, options.allowed)) {
        chosen = candidate;
        break;
      }
    }
  }

  return {
    text: rest.slice(chosen.end).trim(),
    value: chosen.value.length > 0 ? chosen.value : null,
    missingValue: chosen.value.length === 0,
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
    // Shown as `Opus 5.5`; the value stays the raw id Slack hands back.
    text: { type: "plain_text", text: modelDisplayName(model) },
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
          `*Model:* \`${modelDisplayName(current)}\`` +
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

