import "./keepAlive.js";
/**
 * Startup smoke test against a local fake Slack API and Socket Mode endpoint.
 *
 * The fake API answers the two calls startup makes (`apps.connections.open`
 * and `auth.test`) and returns `missing_scope` for every method that needs one
 * of the scopes added after the live app was installed. Startup must still
 * reach "ready"; a missing-scope failure here would mean startup now depends on
 * a scope the live app does not have yet.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { WebSocketServer } from "ws";

import { NEW_SCOPES } from "../src/slackErrors.ts";
import { hexKey, waitFor } from "./helpers.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

/** Fake Slack methods that would need a NEW_SCOPES entry, for the assertion. */
const SCOPED_METHODS = [
  "conversations.info",
  "conversations.history",
  "conversations.members",
  "users.info",
  "users.conversations",
  "reactions.add",
  "reactions.get",
  "files.uploadV2",
  "files.info",
];

test("startup: Bolt starts when the new scopes are missing, without noisy failures", async () => {
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const method = url.replace(/^\//, "").replace(/^api\//, "").replace(/\?.*$/, "");
    calls.push(method);
    res.setHeader("content-type", "application/json");
    if (method === "apps.connections.open") {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      res.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${port}/socket` }));
      return;
    }
    if (method === "auth.test") {
      res.end(
        JSON.stringify({
          ok: true,
          user_id: "UBOT",
          user: "claude",
          team_id: "T1",
          enterprise_id: null,
        }),
      );
      return;
    }
    // Everything else is simulated as an app installed before the new scopes.
    res.end(
      JSON.stringify({
        ok: false,
        error: "missing_scope",
        needed: NEW_SCOPES.join(","),
        provided: "chat:write,commands,im:history",
      }),
    );
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket) => {
    socket.send(JSON.stringify({ type: "hello" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(typeof address === "object" && address !== null);
  const port = address.port;

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "scb-startup-"));
  const secrets = path.join(root, "secrets");
  await fs.mkdir(secrets, { recursive: true, mode: 0o700 });
  const secret = async (name: string, value: string): Promise<string> => {
    const file = path.join(secrets, name);
    await fs.writeFile(file, `${value}\n`, { mode: 0o600 });
    await fs.chmod(file, 0o600);
    return file;
  };
  const botToken = await secret("slack_bot_token", "xoxb-fake-startup-token");
  const appToken = await secret("slack_app_token", "xapp-fake-startup-token");
  const keys = await secret("encryption_keys", `k1:${hexKey(41)}`);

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
      // Keep the environment clean of plain secret names.
      SLACK_BOT_TOKEN: "",
      SLACK_APP_TOKEN: "",
      ENCRYPTION_KEY: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));

  try {
    try {
      await waitFor(
        () =>
          logs.join("").includes("ready (model=") ||
          logs.join("").includes("fatal:") ||
          child.exitCode !== null,
        "the bot to start or fail",
        { timeoutMs: 20_000 },
      );
    } catch (err) {
      console.error(logs.join(""));
      throw err;
    }
    const output = logs.join("");
    assert.ok(output.includes("connected as"), output);
    assert.ok(output.includes("ready (model="), output);
    assert.ok(!/fatal:|missing_scope|An API error occurred/.test(output), output);

    // Startup used only the methods the already-installed app supports.
    assert.ok(calls.includes("apps.connections.open"), calls.join(","));
    assert.ok(calls.includes("auth.test"), calls.join(","));
    const scoped = calls.filter((method) => SCOPED_METHODS.includes(method));
    assert.deepEqual(scoped, [], `startup called scoped methods: ${scoped.join(",")}`);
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
