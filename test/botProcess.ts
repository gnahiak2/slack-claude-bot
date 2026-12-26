/**
 * Runs the real bot as its own process against a fake Slack Web API, and talks
 * to it the way Slack does: signed HTTP requests.
 *
 * Set BOT_EXECUTABLE to drive the compiled binary instead of the source.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { FAKE_SIGNING_SECRET, hexKey, waitFor } from "./helpers.ts";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const SIGNING_SECRET = FAKE_SIGNING_SECRET;
export const BOT_COMMAND: readonly [string, ...string[]] = process.env.BOT_EXECUTABLE
  ? [path.resolve(process.env.BOT_EXECUTABLE)]
  : [process.execPath, path.join(ROOT, "src", "main.ts")];

export interface ApiCall {
  method: string;
  body: Record<string, unknown>;
}

export interface BotProcess {
  calls: ApiCall[];
  baseUrl: string;
  port: number;
  output(): string;
  exitCode(): number | null;
  /** POST a signed body; `sign` overrides what the signature covers. */
  post(body: string, options?: PostOptions): Promise<Response>;
  /** Deliver one Events API event. */
  deliver(event: Record<string, unknown>, options?: PostOptions): Promise<Response>;
  /** Deliver a slash command, or an interactive payload when it has no `command`. */
  form(fields: Record<string, string>, options?: PostOptions): Promise<Response>;
  stop(): Promise<number | null>;
}

export interface PostOptions {
  path?: string;
  headers?: Record<string, string>;
  secret?: string;
  /** Seconds since the epoch. */
  timestamp?: number;
  contentType?: string;
}

export function signedHeaders(body: string, options: PostOptions = {}): Record<string, string> {
  const timestamp = String(options.timestamp ?? Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", options.secret ?? SIGNING_SECRET)
    .update(`v0:${timestamp}:${body}`)
    .digest("hex");
  return {
    "content-type": options.contentType ?? "application/json",
    "x-slack-request-timestamp": timestamp,
    "x-slack-signature": `v0=${signature}`,
    ...options.headers,
  };
}

/** A port nothing listens on right now. */
export async function freePort(): Promise<number> {
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/**
 * Start the bot and wait until it is ready or has exited. `api` answers a Web
 * API method; undefined means a generic success.
 */
export async function startBot(
  options: {
    api?: (method: string, body: Record<string, unknown>) => unknown;
    env?: Record<string, string>;
    port?: number;
    /** Also configure Slack's hosted-MCP OAuth. */
    oauth?: boolean;
    cwd?: string;
  } = {},
): Promise<BotProcess> {
  const calls: ApiCall[] = [];
  const api = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const method = (request.url ?? "").replace(/^\/(api\/)?/, "").replace(/\?.*$/, "");
      let body: Record<string, unknown>;
      try {
        body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        body = Object.fromEntries(new URLSearchParams(raw));
      }
      calls.push({ method, body });
      const fallback =
        method === "auth.test"
          ? { ok: true, user_id: "UBOT", user: "claude", team_id: "T1", enterprise_id: null }
          : { ok: true, ts: "1700000000.000900", channel: { id: "D1" } };
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(options.api?.(method, body) ?? fallback));
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  const apiPort = (api.address() as { port: number }).port;
  const port = options.port ?? (await freePort());

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-bot-"));
  const secret = async (name: string, value: string): Promise<string> => {
    const file = path.join(root, name);
    await fs.writeFile(file, `${value}\n`, { mode: 0o600 });
    return file;
  };

  const logs: string[] = [];
  const [command, ...args] = BOT_COMMAND;
  const child = spawn(command, args, {
    cwd: options.cwd ?? ROOT,
    env: {
      ...process.env,
      DATA_DIR: path.join(root, "data"),
      WORKSPACES_DIR: path.join(root, "workspaces"),
      AGENT_STATE_DIR: path.join(root, "agent-state"),
      SLACK_BOT_TOKEN_FILE: await secret("slack_bot_token", "xoxb-fake-test-token"),
      SLACK_SIGNING_SECRET_FILE: await secret("slack_signing_secret", SIGNING_SECRET),
      ENCRYPTION_KEYS_FILE: await secret("encryption_keys", `k1:${hexKey(41)}`),
      SLACK_CLIENT_SECRET_FILE: await secret("slack_client_secret", "fake-client-secret"),
      SLACK_CLIENT_ID: options.oauth ? "1234.5678" : "",
      SLACK_OAUTH_REDIRECT_URL: options.oauth
        ? "https://api.example.com/claude/slack/oauth/callback"
        : "",
      OAUTH_PORT: String(port),
      SLACK_API_URL: `http://127.0.0.1:${apiPort}/`,
      LOG_LEVEL: "info",
      // Keep the environment clean of plain secret names.
      SLACK_BOT_TOKEN: "",
      SLACK_SIGNING_SECRET: "",
      ENCRYPTION_KEYS: "",
      ENCRYPTION_KEY: "",
      SLACK_CLIENT_SECRET: "",
      ...options.env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const output = (): string => logs.join("");

  const stop = async (): Promise<number | null> => {
    child.kill("SIGTERM");
    await closed;
    api.closeAllConnections();
    await new Promise<void>((resolve) => api.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
    return child.exitCode;
  };

  try {
    await waitFor(
      () => output().includes("ready (model=") || child.exitCode !== null,
      "the bot to start or exit",
      { timeoutMs: 30_000 },
    );
  } catch (err) {
    console.error(output());
    await stop();
    throw err;
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  const post = (body: string, request: PostOptions = {}): Promise<Response> =>
    fetch(`${baseUrl}${request.path ?? "/slack/events"}`, {
      method: "POST",
      headers: signedHeaders(body, request),
      body,
    });

  return {
    calls,
    baseUrl,
    port,
    output,
    exitCode: () => child.exitCode,
    post,
    deliver: (event, request) =>
      post(
        JSON.stringify({
          type: "event_callback",
          team_id: "T1",
          event_id: `Ev-${String(event.ts)}`,
          event,
        }),
        request,
      ),
    form: (fields, request) =>
      post(new URLSearchParams(fields).toString(), {
        ...request,
        contentType: "application/x-www-form-urlencoded",
      }),
    stop,
  };
}

/** Assert that the bot reached "ready" and logged nothing fatal. */
export function assertReady(bot: BotProcess): void {
  assert.ok(bot.output().includes("ready (model="), bot.output());
  assert.equal(/fatal:/.test(bot.output()), false, bot.output());
}
