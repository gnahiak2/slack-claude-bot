/**
 * Startup configuration from the environment.
 *
 * Every setting is optional and an empty string means "use the default", the
 * same as a variable that is unset. Docker Compose files pass optional values
 * through as `${VAR:-}`, so this is what an operator who leaves a field empty
 * gets. Keeping the parsing here (instead of scattered through index.ts) makes
 * that rule testable for every variable, including the path overrides.
 *
 * Security-sensitive defaults stay strict: an empty ALLOWED_SLACK_USER_IDS or
 * ADMIN_SLACK_USER_IDS means "no filter" / "nobody", never "everyone", and an
 * empty ALLOWED_CREDENTIAL_TYPES means both credential shapes (the documented
 * default), not a wider one.
 */

import path from "node:path";

import { LogLevel } from "@slack/bolt";

import {
  parseInstructionsEditors,
  type InstructionsEditors,
} from "./channelConfig.js";
import { COMMIT_FILE, resolveCommit } from "./commit.js";
import { parseAllowedCredentialTypes, type CredentialType } from "./credentials.js";
import {
  DEFAULT_INTERACTIVE_TIMEOUT_MS,
  DEFAULT_SCHEDULED_TIMEOUT_MS,
  parseTimeoutMinutes,
} from "./deadline.js";
import {
  DEFAULT_MAX_CONCURRENT_RUNS,
  DEFAULT_MAX_CONCURRENT_RUNS_PER_USER,
  parseConcurrency,
} from "./runQueue.js";
import { buildModelPolicy, type ModelPolicy } from "./models.js";
import { parseShutdownWaitMs } from "./shutdown.js";
import {
  parseFooterMode,
  parseShowCostMode,
  parseUserIdList,
  type FooterMode,
  type ShowCostMode,
} from "./stats.js";
import { parseActivitySteps, parseBooleanFlag } from "./live.js";
import { parsePathPrefix } from "./slackPaths.js";

export interface RuntimeConfig {
  /** Resolved DATA_DIR (default `data` relative to the working directory). */
  dataDir: string;
  /** Resolved WORKSPACES_DIR. */
  workspacesDir: string;
  modelPolicy: ModelPolicy;
  allowedUsers: Set<string>;
  allowedCredentialTypes: Set<CredentialType>;
  adminUsers: Set<string>;
  statsFooterMode: FooterMode;
  channelInstructionsEditors: InstructionsEditors;
  showCostMode: ShowCostMode;
  logLevel: LogLevel;
  activitySteps: number;
  streamResponses: boolean;
  nativeStreaming: boolean;
  schedulesEnabled: boolean;
  interactiveTimeoutMs: number;
  scheduledTimeoutMs: number;
  maxConcurrentRuns: number;
  maxConcurrentRunsPerUser: number;
  /** Trimmed override, or undefined when unset/empty (the classifier default). */
  autoClassifierModel: string | undefined;
  /** Optional Slack Web API base URL (tests/proxies); undefined means Slack. */
  slackApiUrl: string | undefined;
  /** The one HTTP port: Slack events, health and the OAuth callback. */
  httpPort: number;
  /** First segment of the public URL, which a proxy may or may not strip. */
  pathPrefix: string;
  shutdownWaitMs: number;
  /**
   * The commit this deployment runs, or null when nothing usable identifies it:
   * a valid `SOURCE_COMMIT` (Coolify's runtime value, or the image ENV built
   * from Orchard's `GIT_SHA`), otherwise the commit recorded in the image at
   * `/app/COMMIT`, otherwise nothing.
   */
  commit: string | null;
}

/** Resolve a directory setting; empty and whitespace mean the default. */
export function parseDirectory(raw: string | undefined, fallback: string): string {
  const value = (raw ?? "").trim();
  return path.resolve(value.length > 0 ? value : fallback);
}

/** `LOG_LEVEL`, with an unknown or empty value falling back to info. */
export function parseLogLevel(raw: string | undefined): LogLevel {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "error":
      return LogLevel.ERROR;
    case "warn":
      return LogLevel.WARN;
    case "debug":
      return LogLevel.DEBUG;
    default:
      return LogLevel.INFO;
  }
}

export const DEFAULT_HTTP_PORT = 3000;

/**
 * `OAUTH_PORT`: the HTTP port for Slack events, health and the OAuth callback
 * (the name predates the first two). A bad value stops startup, because a bot
 * on the wrong port receives nothing.
 */
export function parseHttpPort(raw: string | undefined): number {
  const value = (raw ?? "").trim();
  if (value.length === 0) return DEFAULT_HTTP_PORT;
  const port = /^\d{1,5}$/.test(value) ? Number.parseInt(value, 10) : 0;
  if (port < 1 || port > 65535) throw new Error("OAUTH_PORT is not a port number (1-65535)");
  return port;
}

/**
 * Parse the whole startup configuration. Throws on invalid model settings.
 *
 * `commitFile` is the build-time commit file to fall back on when
 * `SOURCE_COMMIT` is unusable (the image's `/app/COMMIT`, written by
 * `docker/resolve-commit.sh`). Pass `null` to parse the environment alone, which
 * is what a test without an image around it wants.
 */
export function parseRuntimeConfig(
  env: Record<string, string | undefined> = process.env,
  commitFile: string | null = COMMIT_FILE,
): RuntimeConfig {
  const autoClassifierModel = (env.AUTO_CLASSIFIER_MODEL ?? "").trim();
  const slackApiUrl = (env.SLACK_API_URL ?? "").trim();

  return {
    dataDir: parseDirectory(env.DATA_DIR, "data"),
    workspacesDir: parseDirectory(env.WORKSPACES_DIR, "workspaces"),
    modelPolicy: buildModelPolicy({
      allowedModels: env.ALLOWED_MODELS,
      defaultModel: env.CLAUDE_MODEL,
    }),
    allowedUsers: parseUserIdList(env.ALLOWED_SLACK_USER_IDS),
    allowedCredentialTypes: parseAllowedCredentialTypes(env.ALLOWED_CREDENTIAL_TYPES),
    adminUsers: parseUserIdList(env.ADMIN_SLACK_USER_IDS),
    statsFooterMode: parseFooterMode(env.STATS_FOOTER),
    channelInstructionsEditors: parseInstructionsEditors(
      env.CHANNEL_INSTRUCTIONS_EDITORS,
    ),
    showCostMode: parseShowCostMode(env.SHOW_COST),
    logLevel: parseLogLevel(env.LOG_LEVEL),
    activitySteps: parseActivitySteps(env.ACTIVITY_STEPS),
    streamResponses: parseBooleanFlag(env.STREAM_RESPONSES, true),
    nativeStreaming: parseBooleanFlag(env.STREAM_NATIVE, true),
    schedulesEnabled: parseBooleanFlag(env.SCHEDULES_ENABLED, true),
    interactiveTimeoutMs: parseTimeoutMinutes(
      env.INTERACTIVE_RUN_TIMEOUT_MINUTES,
      DEFAULT_INTERACTIVE_TIMEOUT_MS,
    ),
    scheduledTimeoutMs: parseTimeoutMinutes(
      env.SCHEDULED_RUN_TIMEOUT_MINUTES,
      DEFAULT_SCHEDULED_TIMEOUT_MS,
    ),
    maxConcurrentRuns: parseConcurrency(
      env.MAX_CONCURRENT_RUNS,
      DEFAULT_MAX_CONCURRENT_RUNS,
    ),
    maxConcurrentRunsPerUser: parseConcurrency(
      env.MAX_CONCURRENT_RUNS_PER_USER,
      DEFAULT_MAX_CONCURRENT_RUNS_PER_USER,
    ),
    autoClassifierModel:
      autoClassifierModel.length > 0 ? autoClassifierModel : undefined,
    slackApiUrl: slackApiUrl.length > 0 ? slackApiUrl : undefined,
    httpPort: parseHttpPort(env.OAUTH_PORT),
    pathPrefix: parsePathPrefix(env.PUBLIC_PATH_PREFIX),
    shutdownWaitMs: parseShutdownWaitMs(env.SHUTDOWN_WAIT_MS),
    commit: resolveCommit(env, commitFile),
  };
}
