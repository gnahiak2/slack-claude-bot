import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Options } from "@anthropic-ai/claude-agent-sdk";

import { AgentSdkEventAdapter, usageFromResult } from "./adapters/agentSdk.js";
import { classifyToken } from "./credentials.js";
import { type AgentErrorKind, classifyFailure } from "./errors.js";
import {
  type AgentEvent,
  type AgentUsage,
  type AgentUsageReport,
  eventErrorKind,
} from "./events.js";
import {
  AGENT_WRAPPER,
  type AgentDirs,
  agentSandboxAvailable,
} from "./privileges.js";
import { redact, registerSecret, unregisterSecret } from "./redact.js";
import { applyGeneration } from "./tps.js";

/**
 * Wrapper around the Claude Agent SDK `query()` call.
 *
 * Everything here is shaped by the installed SDK typings
 * (@anthropic-ai/claude-agent-sdk 0.3.346, sdk.d.ts):
 *
 *   sdk.d.ts:3784  query({ prompt, options }): Query   // Query extends AsyncGenerator<SDKMessage, void>
 *   sdk.d.ts:1730  Options.abortController  // cancels the run (Stop button / !stop)
 *   sdk.d.ts:1788  Options.allowedTools      (auto-allowed tool names)
 *   sdk.d.ts:1845  Options.tools             (the actual available set)
 *   sdk.d.ts:1865  Options.env               // REPLACES the child env, not merged
 *   sdk.d.ts:2077  Options.includePartialMessages // emits SDKPartialAssistantMessage
 *   sdk.d.ts:2204  Options.model
 *   sdk.d.ts:2221  Options.pathToClaudeCodeExecutable
 *   sdk.d.ts:2236  Options.permissionMode
 *   sdk.d.ts:2248  Options.allowDangerouslySkipPermissions
 *   sdk.d.ts:2337  Options.resume
 *   sdk.d.ts:2573  Options.settingSources    // [] = load no filesystem settings
 *   sdk.d.ts:2724  Options.systemPrompt      // { type: "preset", preset, append }
 *   sdk.d.ts:2142  Options.maxTurns
 *   sdk.d.ts:7052  SDKSystemMessage  { type: "system", subtype: "init", session_id, model }
 *   sdk.d.ts:6786  SDKResultMessage  { type: "result", subtype, result, session_id, is_error, total_cost_usd }
 *   sdk.d.ts:6788  SDKResultSuccess  { duration_ms, duration_api_ms, num_turns, usage, modelUsage }
 *   sdk.d.ts:1628  ModelUsage        { inputTokens, outputTokens, cacheReadInputTokens,
 *                                     cacheCreationInputTokens, costUSD }
 *
 * SDK messages are translated to provider-neutral AgentEvents by
 * adapters/agentSdk.ts; nothing below depends on the Slack layer's rendering.
 */


export const ALLOWED_TOOLS = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
  "WebSearch",
  "WebFetch",
] as const;

export const SYSTEM_PROMPT_APPEND = [
  "You are answering inside a Slack thread.",
  "Reply concisely and in plain conversational text; Slack renders limited Markdown.",
  "Prefer short paragraphs and fenced code blocks for code.",
  "Your working directory is your personal workspace; treat it as the only place you may write files.",
  "Files the user attached in Slack are saved under uploads/ in your workspace; use Read to view images and PDFs.",
].join(" ");

const BASE_ENV_KEYS = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LANGUAGE",
  "TERM",
  "TZ",
  "SHELL",
] as const;

/**
 * Build a deliberately minimal environment for the agent subprocess.
 *
 * The SDK replaces the subprocess env entirely when `Options.env` is set
 * (sdk.mjs, `SM()`: `let Ut = F ? { ...F } : { ...process.env }`), so
 * everything omitted here — the Slack tokens, the master keys, ... — is simply
 * invisible to the agent's Bash tool. The SDK passes this env through
 * `spawn(command, args, { env })` (`spawnLocalProcess`), and the token never
 * becomes a command-line argument.
 *
 * HOME, USER, TMPDIR and CLAUDE_CONFIG_DIR are pinned to this user's own
 * directories, and AGENT_UID tells the setpriv wrapper which uid to become.
 * Nothing here is inherited from another user's run.
 */
export function buildAgentEnv(
  token: string,
  dirs: AgentDirs,
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const key of BASE_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined && value !== "") env[key] = value;
  }

  // NODE_* (NODE_ENV, NODE_OPTIONS, NODE_EXTRA_CA_CERTS, ...) so node tooling
  // behaves normally, plus anything the base image sets for SSL.
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || value === "") continue;
    if (key.startsWith("NODE_") || key === "SSL_CERT_FILE" || key === "SSL_CERT_DIR") {
      env[key] = value;
    }
  }

  const sandboxed = agentSandboxAvailable();
  env.HOME = dirs.homeDir;
  env.TMPDIR = dirs.tmpDir;
  env.USER = sandboxed ? String(dirs.uid) : (process.env.USER ?? "node");
  env.LOGNAME = env.USER;
  env.SHELL = process.env.SHELL ?? "/bin/sh";
  env.CLAUDE_CONFIG_DIR = dirs.configDir;
  env.AGENT_UID = String(dirs.uid);

  const trimmed = token.trim();
  const kind = classifyToken(trimmed);
  if (kind === "oauth_token") {
    env.CLAUDE_CODE_OAUTH_TOKEN = trimmed;
  } else if (kind === "api_key") {
    env.ANTHROPIC_API_KEY = trimmed;
  } else {
    throw new Error("Unsupported credential format");
  }

  return env;
}


export interface RunQueryParams {
  prompt: string;
  /** This user's paths (workspace + private state). */
  agent: AgentDirs;
  token: string;
  model: string;
  /** Existing SDK session id to resume, if any. */
  resumeSessionId?: string | null;
  /**
   * Provider-neutral live events. The Slack layer renders only these, so the
   * Agent SDK is not part of its API surface.
   */
  onEvent?: (event: AgentEvent) => void;
  /** Aborting this stops the run (Stop button / !stop) and keeps the session. */
  abortController?: AbortController;
}

export interface RunQueryResult {
  ok: boolean;
  /** True when the run was stopped by the user rather than failing. */
  aborted: boolean;
  /** Assistant text on success, short human-readable failure text otherwise. */
  text: string;
  sessionId: string | null;
  totalCostUsd: number | null;
  /** The model this run actually used (from the SDK's init message). */
  model: string | null;
  /** Token usage and generation timing, when a result message reported them. */
  usage: AgentUsage | null;
  /** Why the run failed (auth, rate limit, overloaded, model, or none). */
  errorKind: AgentErrorKind;
}

/** Everything an outcome carries except usage, which `finish` attaches. */
type RunOutcome = Omit<RunQueryResult, "usage">;

const SESSION_MISSING_PATTERN =
  /no conversation found|session[^.]*not (found|exist)|invalid session|session id[^.]*(invalid|unknown)/i;

/**
 * Hold terminal events back for one resume attempt. A stale session fails with
 * an error result and is retried without `resume`; the failed attempt's error
 * must not reach the UI as the final state. Non-terminal events (thinking,
 * tools, text) flow through immediately.
 */
class TerminalGate {
  private held: AgentEvent | null = null;

  constructor(private readonly sink: ((event: AgentEvent) => void) | undefined) {}

  readonly emit = (event: AgentEvent): void => {
    if (event.type === "done" || event.type === "error") {
      this.held = event;
      return;
    }
    this.sink?.(event);
  };

  flush(): void {
    const event = this.held;
    this.held = null;
    if (event) this.sink?.(event);
  }

  discard(): void {
    this.held = null;
  }
}

export async function runQuery(params: RunQueryParams): Promise<RunQueryResult> {
  // A user's token is registered as a live secret only for the duration of the
  // run, so it is masked if it ever reaches a log line or an error while this
  // user's request is in flight.
  registerSecret(params.token);
  try {
    return await runQueryWithRetry(params);
  } finally {
    unregisterSecret(params.token);
  }
}

async function runQueryWithRetry(params: RunQueryParams): Promise<RunQueryResult> {
  const resume = params.resumeSessionId ?? null;

  if (resume) {
    // The first attempt may fail because its session is stale. Hold its
    // terminal event until the outcome is known, so a retry does not flash a
    // failure in Slack before the fresh run starts.
    const gate = new TerminalGate(params.onEvent);
    const attempt: RunQueryParams = { ...params, onEvent: gate.emit };

    let first: RunQueryResult;
    try {
      first = await runQueryOnce(attempt, resume);
    } catch (err) {
      if (params.abortController?.signal.aborted) {
        gate.discard();
        return { ...abortedResult(null, params.model), usage: null };
      }

      const message = errorText(err);
      const kind = classifyFailure(null, message);
      if (kind !== "none") {
        gate.emit({ type: "error", kind: eventErrorKind(kind), message });
        gate.flush();
        return { ...failure(kind, message, resume, params.model), usage: null };
      }

      // A stale/missing session is the common case here: start a fresh
      // session instead of failing the user's message.
      gate.discard();
      return await runQueryOnce(params, null);
    }

    if (first.ok || first.aborted) {
      gate.flush();
      return first;
    }
    if (!SESSION_MISSING_PATTERN.test(first.text)) {
      gate.flush();
      return first;
    }

    gate.discard();
  }

  return runQueryOnce(params, null);
}

function failure(
  kind: AgentErrorKind,
  text: string,
  sessionId: string | null,
  model: string | null,
): RunOutcome {
  return {
    ok: false,
    aborted: false,
    text,
    sessionId,
    totalCostUsd: null,
    model,
    errorKind: kind,
  };
}

function abortedResult(
  sessionId: string | null,
  model: string | null,
): RunOutcome {
  return {
    ok: false,
    aborted: true,
    text: "Stopped.",
    sessionId,
    totalCostUsd: null,
    model,
    errorKind: "none",
  };
}

async function runQueryOnce(
  params: RunQueryParams,
  resume: string | null,
): Promise<RunQueryResult> {
  const env = buildAgentEnv(params.token, params.agent);

  // Run the Claude Code CLI through the setpriv wrapper so the agent gets its
  // own uid: its Bash tool cannot read the bot's /proc/<pid>/environ (which
  // holds ENCRYPTION_KEY and the Slack tokens) or /app/data, and it cannot
  // read another user's workspace or transcripts either.
  const executable = agentSandboxAvailable() ? AGENT_WRAPPER : null;

  const options: Options = {
    cwd: params.agent.workspaceDir,
    model: params.model,
    permissionMode: "bypassPermissions",
    // Required by the SDK whenever permissionMode is "bypassPermissions".
    allowDangerouslySkipPermissions: true,
    // allowedTools = auto-allowed; tools = the actual available set.
    allowedTools: [...ALLOWED_TOOLS],
    tools: [...ALLOWED_TOOLS],
    // Load no user/project/local settings from the host.
    settingSources: [],
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append: SYSTEM_PROMPT_APPEND,
    },
    env,
    maxTurns: 60,
    // Text/thinking deltas. The complete assistant message still follows, so
    // tool input and the final answer are always taken from it.
    includePartialMessages: true,
    ...(params.abortController ? { abortController: params.abortController } : {}),
    ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
    ...(resume ? { resume } : {}),
  };

  const adapter = new AgentSdkEventAdapter({
    textDeltas: true,
    fallbackModel: params.model,
    emit: (event) => params.onEvent?.(event),
  });

  const finish = (outcome: RunOutcome): RunQueryResult => {
    // Tokens per second comes from the stream windows this adapter measured,
    // falling back to the SDK's API time when the stream carried no timing.
    const usage =
      usageReport === null
        ? null
        : applyGeneration(usageReport, adapter.generationSummary);

    adapter.finish({
      ok: outcome.ok,
      aborted: outcome.aborted,
      text: outcome.text,
      model: outcome.model,
      costUsd: outcome.totalCostUsd,
      sessionId: outcome.sessionId,
      errorKind: outcome.errorKind,
      usage,
    });
    return { ...outcome, usage };
  };

  let sessionId: string | null = resume;
  let resultText = "";
  let sawResult = false;
  let isError = false;
  let totalCostUsd: number | null = null;
  let usageReport: AgentUsageReport | null = null;
  let errorDetail = "";
  let apiErrorStatus: number | null = null;
  let assistantError = "";

  const stream = query({ prompt: params.prompt, options });

  try {
    for await (const message of stream) {
      adapter.push(message);

      if (message.type === "assistant") {
        if (message.error) assistantError += `\n${message.error}`;
        continue;
      }

      if (message.type === "result") {
        sawResult = true;
        isError = message.is_error;
        if (typeof message.session_id === "string" && message.session_id.length > 0) {
          sessionId = message.session_id;
        }
        if (typeof message.total_cost_usd === "number") {
          totalCostUsd = message.total_cost_usd;
        }
        usageReport = usageFromResult(message);

        if (message.subtype === "success") {
          resultText = message.result ?? "";
          apiErrorStatus = message.api_error_status ?? null;
        } else {
          errorDetail = (message.errors ?? []).join("\n");
        }
      }
    }
  } catch (err) {
    // Abort is a normal outcome, not a failure: the stop button/!stop asked
    // for it, and the session stays usable for the next message.
    if (params.abortController?.signal.aborted) {
      return finish(abortedResult(adapter.sessionId ?? sessionId, adapter.effectiveModel));
    }

    // The CLI can exit non-zero right after writing its (error) result; the SDK
    // then rethrows the same text ("Claude Code returned an error result: …").
    // Once a result arrived the outcome is known, so keep its session id, cost
    // and classification instead of degrading to a bare thrown error.
    if (!sawResult) throw err;
  }

  if (adapter.sessionId) sessionId = adapter.sessionId;
  const effectiveModel = adapter.effectiveModel ?? params.model;

  if (params.abortController?.signal.aborted) {
    return finish(abortedResult(sessionId, effectiveModel));
  }

  const detail = `${assistantError}\n${errorDetail}\n${resultText}`;
  const errorKind = classifyFailure(apiErrorStatus, detail);

  if (!sawResult) {
    return finish({
      ok: false,
      aborted: false,
      text: "The agent stopped before producing a result.",
      sessionId,
      totalCostUsd,
      model: effectiveModel,
      errorKind,
    });
  }

  if (isError) {
    return finish({
      ok: false,
      aborted: false,
      text: errorDetail || resultText || "The agent reported an error.",
      sessionId,
      totalCostUsd,
      model: effectiveModel,
      errorKind,
    });
  }

  // Successful runs are never reclassified from their answer text: Claude may
  // legitimately talk about rate limits or expired tokens in a normal reply.
  const text = resultText.trim();
  return finish({
    ok: true,
    aborted: false,
    text: text.length > 0 ? text : "(Claude returned an empty response.)",
    sessionId,
    totalCostUsd,
    model: effectiveModel,
    errorKind: "none",
  });
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "Unknown error while talking to Claude.";
}

/**
 * Short, safe error text for Slack. Never includes stack traces and never
 * echoes a credential: every pattern and every registered live secret is
 * masked.
 */
export function publicErrorText(err: unknown): string {
  const raw = errorText(err).replace(/\s+/g, " ").trim();
  const redacted = redact(raw);
  return redacted.length > 300 ? `${redacted.slice(0, 300)}…` : redacted;
}
