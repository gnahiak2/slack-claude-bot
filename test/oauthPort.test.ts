import "./keepAlive.js";
/**
 * The OAuth callback port is bound before any agent can run, a port that is
 * already taken turns the feature off instead of crashing the bot, and connect
 * links are refused (with a retry of auth.test) while the bot's workspace is
 * unknown.
 *
 * Startup order matters here: the callback server must be listening before Bolt
 * can deliver an event (which is what starts an agent run), and a failure must
 * leave a working bot with Slack's hosted-MCP tools disabled.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { WebSocketServer } from "ws";

import { hexKey, waitFor } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

interface Bot {
  logs: string[];
  output(): string;
  deliver(event: unknown, ts: string): void;
  calls: Array<{ method: string; body: Record<string, unknown> }>;
  stop(): Promise<void>;
}

/** Start the real bot against a fake Slack API and socket, and drive it. */
async function startBot(args: {
  /** What auth.test answers. */
  authTest?: () => Record<string, unknown>;
  /** Another listener to occupy OAUTH_PORT first. */
  occupyPort?: number;
  env?: Record<string, string>;
}): Promise<Bot> {
  const calls: Bot["calls"] = [];

  const server = http.createServer((request, response) => {
    const url = request.url ?? "";
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const method = url.replace(/^\//, "").replace(/^api\//, "").replace(/\?.*$/, "");
      let body: Record<string, unknown> = {};
      try {
        body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        body = Object.fromEntries(new URLSearchParams(raw));
      }
      calls.push({ method, body });
      response.setHeader("content-type", "application/json");
      if (method === "apps.connections.open") {
        const own = server.address();
        const port = typeof own === "object" && own !== null ? own.port : 0;
        response.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${port}/socket` }));
        return;
      }
      if (method === "auth.test") {
        response.end(
          JSON.stringify(
            args.authTest ? args.authTest() : { ok: true, user_id: "UBOT", team_id: "T1" },
          ),
        );
        return;
      }
      response.end(JSON.stringify({ ok: true, ts: "1700000000.000900", channel: { id: "D1" } }));
    });
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket) => {
    socket.send(JSON.stringify({ type: "hello" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const own = server.address();
  assert.ok(typeof own === "object" && own !== null);

  // A free port for the callback server, so the test never collides with a
  // real service (3000 is often taken).
  let oauthPort = args.occupyPort;
  if (oauthPort === undefined) {
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const probeAddress = probe.address();
    oauthPort = typeof probeAddress === "object" && probeAddress !== null ? probeAddress.port : 0;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-port-"));
  const secrets = path.join(root, "secrets");
  await fs.mkdir(secrets, { recursive: true, mode: 0o700 });
  const secret = async (name: string, value: string): Promise<string> => {
    const file = path.join(secrets, name);
    await fs.writeFile(file, `${value}\n`, { mode: 0o600 });
    await fs.chmod(file, 0o600);
    return file;
  };
  const botToken = await secret("slack_bot_token", "xoxb-fake-port-token");
  const appToken = await secret("slack_app_token", "xapp-fake-port-token");
  const keys = await secret("encryption_keys", `k1:${hexKey(44)}`);
  const clientSecret = await secret("slack_client_secret", "fake-client-secret-for-port-test");

  const logs: string[] = [];
  const child = spawn(path.join(ROOT, "node_modules", ".bin", "tsx"), ["src/index.ts"], {
    cwd: ROOT,
    env: {
      ...process.env,
      DATA_DIR: path.join(root, "data"),
      WORKSPACES_DIR: path.join(root, "workspaces"),
      AGENT_STATE_DIR: path.join(root, "agent-state"),
      SLACK_BOT_TOKEN_FILE: botToken,
      SLACK_APP_TOKEN_FILE: appToken,
      ENCRYPTION_KEYS_FILE: keys,
      SLACK_CLIENT_SECRET_FILE: clientSecret,
      SLACK_CLIENT_ID: "1234.5678",
      SLACK_OAUTH_REDIRECT_URL: "https://api.example.com/claude/slack/oauth/callback",
      OAUTH_PORT: String(oauthPort),
      SLACK_API_URL: `http://127.0.0.1:${own.port}/`,
      SCHEDULES_ENABLED: "false",
      LOG_LEVEL: "info",
      SLACK_BOT_TOKEN: "",
      SLACK_APP_TOKEN: "",
      ENCRYPTION_KEY: "",
      ...(args.env ?? {}),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));

  const output = (): string => logs.join("");
  try {
    await waitFor(() => output().includes("ready (model=") || child.exitCode !== null, "the bot to start", {
      timeoutMs: 30_000,
    });
  } catch (err) {
    console.error(output());
    throw err;
  }

  const socket = [...sockets.clients][0];
  assert.ok(socket, "the bot connected over socket mode");

  return {
    logs,
    calls,
    output,
    deliver: (event, ts) => {
      socket.send(
        JSON.stringify({
          envelope_id: `env-${ts}`,
          type: "events_api",
          accepts_response_payload: false,
          payload: { event, team_id: "T1", type: "event_callback", event_id: `Ev-${ts}` },
        }),
      );
    },
    stop: async () => {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once("close", () => resolve());
      });
      sockets.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

test("startup: a taken OAuth port disables the feature, and the bot still starts", async () => {
  // Something else already listens on the port the bot would use.
  const taken = http.createServer((_request, response) => {
    response.writeHead(200);
    response.end("not the bot");
  });
  await new Promise<void>((resolve) => taken.listen(0, "0.0.0.0", resolve));
  const address = taken.address();
  assert.ok(typeof address === "object" && address !== null);

  const bot = await startBot({ occupyPort: address.port });
  try {
    const output = bot.output();
    assert.equal(/fatal:/.test(output), false, output);
    assert.ok(output.includes("ready (model="), output);
    // The feature is on but the port could not be bound: it is turned off, and
    // the reason is logged without the bot failing.
    assert.match(output, /slack oauth: callback server could not start/);
    assert.match(output, /Slack's hosted-MCP tools are off for this run/);
    // The bot is still fully connected to Slack.
    assert.ok(output.includes("connected as"), output);
  } finally {
    await bot.stop();
    await new Promise<void>((resolve) => taken.close(() => resolve()));
  }
});

test("connect: no link is issued while the workspace is unknown, and auth.test is retried", async () => {
  // auth.test answers, but without a team: the workspace is unknown, so a link
  // cannot be pinned to it.
  const bot = await startBot({ authTest: () => ({ ok: true, user_id: "UBOT" }) });
  try {
    bot.deliver(
      {
        type: "message",
        channel: "D1",
        channel_type: "im",
        user: "U1",
        text: "!slack connect",
        ts: "1700000000.000100",
      },
      "1700000000.000100",
    );
    await waitFor(
      () => bot.calls.some((call) => call.method === "chat.postEphemeral"),
      "the connect reply",
      { timeoutMs: 20_000 },
    );

    const reply = bot.calls.find((call) => call.method === "chat.postEphemeral")!;
    const rendered = JSON.stringify(reply.body);
    assert.equal(rendered.includes("oauth/v2_user"), false, "no authorization link");
    assert.match(rendered, /don't know which Slack workspace/);
    // auth.test was retried: once at startup and again when the link was asked
    // for, three attempts each.
    const authTests = bot.calls.filter((call) => call.method === "auth.test").length;
    assert.ok(authTests >= 2, `auth.test calls: ${authTests}`);
    assert.match(bot.output(), /auth\.test answered without a team id/);
    // The callback server was already listening before Bolt was connected, so a
    // callback can never arrive before the bot knows its own identity.
    const listening = bot.output().indexOf("slack oauth: callback server listening");
    const connected = bot.output().indexOf("connected as");
    assert.ok(listening >= 0 && connected > listening, bot.output());
    assert.match(bot.output(), /not issuing a connect link for user=U1/);
  } finally {
    await bot.stop();
  }
});
