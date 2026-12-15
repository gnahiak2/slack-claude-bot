/**
 * Reasoning effort preferences.
 *
 * The SDK's `Options.effort` accepts low, medium, high, xhigh and max (see
 * sdk.d.ts, "Controls how much effort Claude puts into its response"). A user
 * or channel can store one of those, or "default" to defer to the model/SDK.
 *
 * Some models do not support effort levels. The CLI silently downgrades or
 * ignores a level it cannot apply on some models, but older/newer providers can
 * reject the parameter outright; `shouldRetryWithoutEffort` lets the runner
 * retry once without the option when an error clearly says effort is unsupported,
 * rather than failing the user's message.
 */

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

export const EFFORT_DEFAULT_KEYWORD = "default";

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/**
 * Parse an effort command value. Returns an EffortLevel, the reset keyword
 * "default", or null when the value is not recognised.
 */
export function parseEffort(raw: string): EffortLevel | typeof EFFORT_DEFAULT_KEYWORD | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim().toLowerCase();
  if (value.length === 0) return null;
  if (value === EFFORT_DEFAULT_KEYWORD) return EFFORT_DEFAULT_KEYWORD;
  return isEffortLevel(value) ? value : null;
}

export function effortDisplayName(level: EffortLevel | null | undefined): string {
  if (!level) return "Default";
  return level === "xhigh" ? "Extra high (xhigh)" : level.charAt(0).toUpperCase() + level.slice(1);
}

/** True when an SDK error text says the selected model does not accept effort. */
export function shouldRetryWithoutEffort(message: string): boolean {
  if (typeof message !== "string" || message.length === 0) return false;
  return (
    /effort/i.test(message) &&
    /(not supported|unsupported|does not support|doesn'?t support|not valid|invalid|unknown)/i.test(
      message,
    )
  );
}

export function effortRejectionText(raw: string): string {
  const value = raw.trim().slice(0, 40);
  return (
    `:warning: \`${value.replace(/[`<>*|]/g, "")}\` isn't an effort level. ` +
    `Use ${EFFORT_LEVELS.map((level) => `\`${level}\``).join(", ")}, or \`default\`.`
  );
}
