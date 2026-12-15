import "./keepAlive.js";
/**
 * The code can be new while the installed Slack app is old.
 *
 * `slack-manifest.yaml` gained `agent_view`, `is_mcp_enabled`, the
 * `app_context_changed` subscription and `assistant:write`; the optional
 * hosted-MCP flow needs a set of user scopes. Re-applying an app manifest is a
 * separate, manual step (and `agent_view` cannot be undone), so this bot must
 * start and work — DMs, channel mentions, `!` commands — against the app that is
 * actually installed, using the manifest from `origin/main`.
 *
 * The test reads that old manifest with git, tells the fake Slack API "this is
 * what the installed app can do", starts the real bot against it, and drives a
 * DM and a channel mention through the real socket-mode path.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { WebSocketServer } from "ws";

import { hexKey, waitFor } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

/** The bot's scopes in a manifest, from the `scopes: bot:` list. */
function botScopesOf(manifest: string): string[] {
  const lines = manifest.split(/\r?\n/);
  const scopes: string[] = [];
  let inBot = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^bot:\s*$/.test(trimmed)) {
      inBot = true;
      continue;
    }
    if (!inBot) continue;
    if (/^-\s+/.test(trimmed)) {
      scopes.push(trimmed.replace(/^-\s+/, ""));
      continue;
    }
    // Any other non-comment, non-empty line at this level ends the list.
    if (trimmed.length > 0 && !trimmed.startsWith("#") && !/^user:\s*$/.test(trimmed)) {
      inBot = false;
    }
  }
  return scopes;
}

/** Methods the old app supports, derived from its scope list. */
function supportedMethods(scopes: string[]): Set<string> {
  const methods = new Set<string>([
    "apps.connections.open",
    "auth.test",
    "chat.postMessage",
    "chat.update",
    "chat.delete",
    "chat.postEphemeral",
    "conversations.open",
    "conversations.replies",
    "conversations.info",
    "views.publish",
    "users.info",
  ]);
  if (scopes.includes("files:write")) methods.add("files.uploadV2");
  if (scopes.includes("reactions:read")) methods.add("reactions.get");
  if (scopes.includes("reactions:write")) methods.add("reactions.add");
  if (scopes.includes("channels:read")) methods.add("conversations.members");
  return methods;
}

test("the new code starts and answers DMs and mentions with the old manifest installed", async () => {
  const old = spawnSync("git", ["show", "origin/main:slack-manifest.yaml"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(old.status, 0, old.stderr);
  const scopes = botScopesOf(old.stdout);
  assert.ok(scopes.length > 5, scopes.join(","));
  // The point of the test: the installed app does not have the new scope, the
  // new event, or the new features.
  assert.equal(scopes.includes("assistant:write"), false);
  assert.ok(!old.stdout.includes("agent_view"), "the old manifest has no agent_view");

  const supported = supportedMethods(scopes);

  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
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
        const address = server.address();
        const port = typeof address === "object" && address !== null ? address.port : 0;
        response.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${port}/socket` }));
        return;
      }
      if (method === "auth.test") {
        response.end(
          JSON.stringify({ ok: true, user_id: "UBOT", user: "claude", team_id: "T1" }),
        );
        return;
      }
      if (method === "chat.postMessage" || method === "chat.postEphemeral") {
        response.end(JSON.stringify({ ok: true, ts: "1700000000.000900" }));
        return;
      }
      if (method === "chat.update" || method === "views.publish" || method === "conversations.open") {
        response.end(
          JSON.stringify({ ok: true, ts: "1700000000.000900", channel: { id: "D1" } }),
        );
        return;
      }
      if (supported.has(method)) {
        response.end(JSON.stringify({ ok: true, messages: [], channel: { id: "C1", name: "general" } }));
        return;
      }
      // What an app installed before the manifest update answers.
      response.end(
        JSON.stringify({
          ok: false,
          error: "missing_scope",
          needed: "assistant:write",
          provided: scopes.join(","),
        }),
      );
    });
  });

  const sockets = new WebSocketServer({ server });
  const send = (socket: import("ws").WebSocket, envelope: unknown): void => {
    socket.send(JSON.stringify(envelope));
  };
  sockets.on("connection", (socket) => {
    send(socket, { type: "hello" });
    // The bot is ready when it logs "ready"; the test sends events then.
    (socket as unknown as { deliver?: (event: unknown, ts: string) => void }).deliver = (
      event: unknown,
      ts: string,
    ) => {
      send(socket, {
        envelope_id: `env-${ts}`,
        type: "events_api",
        accepts_response_payload: false,
        payload: { event, team_id: "T1", type: "event_callback", event_id: `Ev-${ts}` },
      });
    };
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(typeof address === "object" && address !== null);
  const port = address.port;

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-legacy-"));
  const secrets = path.join(root, "secrets");
  await fs.mkdir(secrets, { recursive: true, mode: 0o700 });
  const secret = async (name: string, value: string): Promise<string> => {
    const file = path.join(secrets, name);
    await fs.writeFile(file, `${value}\n`, { mode: 0o600 });
    await fs.chmod(file, 0o600);
    return file;
  };
  const botToken = await secret("slack_bot_token", "xoxb-fake-legacy-token");
  const appToken = await secret("slack_app_token", "xapp-fake-legacy-token");
  const keys = await secret("encryption_keys", `k1:${hexKey(43)}`);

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
      SLACK_API_URL: `http://127.0.0.1:${port}/`,
      LOG_LEVEL: "info",
      SCHEDULES_ENABLED: "false",
      SLACK_BOT_TOKEN: "",
      SLACK_APP_TOKEN: "",
      ENCRYPTION_KEY: "",
      // No hosted-MCP configuration: the old app has none either.
      SLACK_CLIENT_ID: "",
      SLACK_OAUTH_REDIRECT_URL: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));

  const output = (): string => logs.join("");

  try {
    try {
      await waitFor(
        () => output().includes("ready (model=") || child.exitCode !== null,
        "the bot to start",
        { timeoutMs: 30_000 },
      );
    } catch (err) {
      console.error(output());
      throw err;
    }
    assert.ok(output().includes("ready (model="), output());
    assert.equal(/fatal:/.test(output()), false, output());
    assert.ok(output().includes("connected as claude (UBOT"), output());

    // A DM, exactly as Slack delivers it to the installed app.
    const socket = [...sockets.clients][0];
    assert.ok(socket, "the bot connected over socket mode");
    const deliver = (socket as unknown as { deliver: (event: unknown, ts: string) => void })
      .deliver;
    deliver(
      {
        type: "message",
        channel: "D1",
        channel_type: "im",
        user: "U1",
        text: "hello there",
        ts: "1700000000.000100",
      },
      "1700000000.000100",
    );
    await waitFor(
      () =>
        calls.some(
          (call) =>
            call.method === "chat.postMessage" &&
            call.body.channel === "D1" &&
            String(call.body.text ?? "").includes("/claude-login"),
        ),
      "the DM to be answered",
      { timeoutMs: 20_000 },
    );

    // A channel mention with a `!` command (no model call, no credential).
    deliver(
      {
        type: "app_mention",
        channel: "C1",
        channel_type: "channel",
        user: "U2",
        text: "<@UBOT> !status",
        ts: "1700000000.000200",
      },
      "1700000000.000200",
    );
    await waitFor(
      () => calls.some((call) => call.method === "chat.postEphemeral" && call.body.channel === "C1"),
      "the mention to be answered",
      { timeoutMs: 20_000 },
    );

    // Startup used only what the old app offers, and nothing crashed over a
    // missing scope.
    assert.equal(/fatal:|An API error occurred/.test(output()), false, output());
    assert.ok(output().includes("ready (model="), output());
  } finally {
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once("close", () => resolve());
    });
    sockets.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
});
