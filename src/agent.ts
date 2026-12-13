import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Options } from "@anthropic-ai/claude-agent-sdk";

import { classifyToken } from "./credentials.js";
import { type AgentErrorKind, classifyFailure } from "./errors.js";
import {
  AGENT_WRAPPER,
  type AgentDirs,
  agentSandboxAvailable,
} from "./privileges.js";
import { redact, registerSecret, unregisterSecret } from "./redact.js";

/**
 * Wrapper around the Claude Agent SDK `query()` call.
 *
 * Everything here is shaped by the installed SDK typings
 * (@anthropic-ai/claude-agent-sdk 0.2.141, sdk.d.ts):
 *
 *   query({ prompt, options }): Query   // Query extends AsyncGenerator<SDKMessage, void>
 *   Options.permissionMode / .allowDangerouslySkipPermissions / .allowedTools
 *   Options.settingSources / .systemPrompt / .env / .resume / .cwd / .model
 *   Options.pathToClaudeCodeExecutable  // sdk.d.ts:1491
 *   SDKSystemMessage   { type: "system", subtype: "init", session_id }
 *   SDKResultMessage   { type: "result", subtype, result, session_id, is_error, total_cost_usd }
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
 * (`let Y4 = L4 ? { ...L4 } : { ...process.env }` in sdk.mjs), so everything
 * omitted here — the Slack tokens, the master keys, ... — is simply invisible
 * to the agent's Bash tool. The SDK passes this env through `spawn(..., {env})`;
 * the token never becomes a command-line argument.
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

const TOOL_STATUS: Record<string, string> = {
  Read: "reading files",
  Write: "writing files",
  Edit: "editing files",
  Glob: "searching the workspace",
  Grep: "searching the workspace",
  Bash: "running a command",
  WebSearch: "searching the web",
  WebFetch: "fetching a page",
};

function statusForTool(name: string): string {
  return TOOL_STATUS[name] ?? `using ${name}`;
}

export interface RunQueryParams {
  prompt: string;
  /** This user's paths (workspace + private state). */
  agent: AgentDirs;
  token: string;
  model: string;
  /** Existing SDK session id to resume, if any. */
  resumeSessionId?: string | null;
  /** Called (unthrottled) whenever the agent starts using a tool. */
  onStatus?: (status: string) => void;
}

export interface RunQueryResult {
  ok: boolean;
  /** Assistant text on success, short human-readable failure text otherwise. */
  text: string;
  sessionId: string | null;
  totalCostUsd: number | null;
  /** Why the run failed (auth, rate limit, overloaded, or none). */
  errorKind: AgentErrorKind;
}

interface AssistantContentBlock {
  type?: string;
  name?: string;
}

interface AssistantMessageShape {
  content?: unknown;
}

const SESSION_MISSING_PATTERN =
  /no conversation found|session[^.]*not (found|exist)|invalid session|session id[^.]*(invalid|unknown)/i;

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
    let first: RunQueryResult;
    try {
      first = await runQueryOnce(params, resume);
    } catch (err) {
      const message = errorText(err);
      const kind = classifyFailure(null, message);
      if (kind !== "none") return failure(kind, message, resume);

      // A stale/missing session is the common case here: start a fresh
      // session instead of failing the user's message.
      return await runQueryOnce(params, null);
    }

    if (first.ok) return first;
    if (!SESSION_MISSING_PATTERN.test(first.text)) return first;
  }

  return runQueryOnce(params, null);
}

function failure(
  kind: AgentErrorKind,
  text: string,
  sessionId: string | null,
): RunQueryResult {
  return { ok: false, text, sessionId, totalCostUsd: null, errorKind: kind };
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
    ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
    ...(resume ? { resume } : {}),
  };

  let sessionId: string | null = resume;
  let resultText = "";
  let sawResult = false;
  let isError = false;
  let totalCostUsd: number | null = null;
  let errorDetail = "";
  let apiErrorStatus: number | null = null;
  let assistantError = "";

  const stream = query({ prompt: params.prompt, options });

  for await (const message of stream) {
    if (message.type === "system" && message.subtype === "init") {
      sessionId = message.session_id;
      continue;
    }

    if (message.type === "assistant") {
      if (message.error) assistantError += `\n${message.error}`;

      const blocks = (message.message as unknown as AssistantMessageShape).content;
      if (Array.isArray(blocks)) {
        for (const raw of blocks) {
          const block = raw as AssistantContentBlock;
          if (block.type === "tool_use" && typeof block.name === "string") {
            params.onStatus?.(statusForTool(block.name));
          }
        }
      }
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

      if (message.subtype === "success") {
        resultText = message.result ?? "";
        apiErrorStatus = message.api_error_status ?? null;
      } else {
        errorDetail = message.errors.join("\n");
      }
    }
  }

  const detail = `${assistantError}\n${errorDetail}\n${resultText}`;
  const errorKind = classifyFailure(apiErrorStatus, detail);

  if (!sawResult) {
    return {
      ok: false,
      text: "The agent stopped before producing a result.",
      sessionId,
      totalCostUsd,
      errorKind,
    };
  }

  if (isError) {
    return {
      ok: false,
      text: errorDetail || resultText || "The agent reported an error.",
      sessionId,
      totalCostUsd,
      errorKind,
    };
  }

  // Successful runs are never reclassified from their answer text: Claude may
  // legitimately talk about rate limits or expired tokens in a normal reply.
  const text = resultText.trim();
  return {
    ok: true,
    text: text.length > 0 ? text : "(Claude returned an empty response.)",
    sessionId,
    totalCostUsd,
    errorKind: "none",
  };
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
