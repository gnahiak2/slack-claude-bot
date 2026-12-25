import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import { buildAgentEnv, buildAgentOptions } from "../src/agent.ts";
import type { AgentDirs } from "../src/privileges.ts";

const dirs: AgentDirs = {
  slackUserId: "U1",
  uid: 20001,
  workspaceDir: "/w/U1",
  uploadsDir: "/w/U1/uploads",
  stateDir: "/state",
  homeDir: "/state/20001/home",
  configDir: "/state/20001/claude",
  tmpDir: "/state/20001/tmp",
};

const OAUTH = "sk-ant-oat01-usertokenvalue0123456789";
const API = "sk-ant-api03-usertokenvalue0123456789";

test("agent env: the user's token lands only in its credential variable", () => {
  const env = buildAgentEnv(OAUTH, dirs);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, OAUTH);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);

  const leaking = Object.entries(env).filter(
    ([key, value]) => key !== "CLAUDE_CODE_OAUTH_TOKEN" && value.includes(OAUTH),
  );
  assert.deepEqual(leaking, []);

  const apiEnv = buildAgentEnv(API, dirs);
  assert.equal(apiEnv.ANTHROPIC_API_KEY, API);
  assert.equal(apiEnv.CLAUDE_CODE_OAUTH_TOKEN, undefined);
});

test("agent options: effort, budget, plugins, fork, connector delivery and hooks are wired", () => {
  const options = buildAgentOptions(
    {
      prompt: "hello",
      agent: dirs,
      token: API,
      model: "claude-opus-5-5",
      effort: "high",
      maxBudgetUsd: 1.5,
      forkSession: true,
      plugins: [{ type: "local", path: "/app/plugins/slack-skills", skipMcpDiscovery: true }],
      mcpServers: {
        stub: { type: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "secret" } },
      },
      extraPreToolUseHooks: [],
    },
    "sess-1",
  );

  assert.equal(options.effort, "high");
  assert.equal(options.maxBudgetUsd, 1.5);
  assert.equal(options.forkSession, true);
  assert.equal(options.resume, "sess-1");
  assert.deepEqual(options.plugins, [
    { type: "local", path: "/app/plugins/slack-skills", skipMcpDiscovery: true },
  ]);
  assert.equal(options.skills, "all");
  assert.deepEqual(options.settingSources, []);
  // Connector auth headers must travel over stdin initialize, never argv.
  assert.equal(options.mcpServersDelivery, "initialize");
  assert.notEqual(options.mcpServersDelivery, "argv");
  assert.equal(options.strictMcpConfig, true);
  assert.equal(options.hooks?.PreToolUse?.[0]?.onFailure, "block");
  // Without transient options none of them are invented.
  const plain = buildAgentOptions(
    { prompt: "hello", agent: dirs, token: API, model: "claude-opus-5-5" },
    null,
  );
  assert.equal(plain.effort, undefined);
  assert.equal(plain.maxBudgetUsd, undefined);
  assert.equal(plain.forkSession, undefined);
  assert.equal(plain.plugins, undefined);
});

test("agent env: the bot's own secrets and deployment variables stay out of the agent env", () => {
  // SOURCE_COMMIT and the COOLIFY_* values are in the bot's environment because
  // Coolify passes its .env to the container; the agent must not inherit them,
  // and the allowlist in buildAgentEnv is what guarantees that.
  const deployCommit = "0123456789abcdef0123456789abcdef01234567";
  const saved = {
    SLACK_BOT_TOKEN: process.env.SLACK_BOT_TOKEN,
    SLACK_APP_TOKEN: process.env.SLACK_APP_TOKEN,
    SLACK_SIGNING_SECRET: process.env.SLACK_SIGNING_SECRET,
    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
    SOURCE_COMMIT: process.env.SOURCE_COMMIT,
    COOLIFY_RESOURCE_UUID: process.env.COOLIFY_RESOURCE_UUID,
  };
  process.env.SLACK_BOT_TOKEN = "xoxb-bot-secret";
  process.env.SLACK_APP_TOKEN = "xapp-app-secret";
  process.env.SLACK_SIGNING_SECRET = "signing-secret-value";
  process.env.ENCRYPTION_KEY = "0123456789abcdef".repeat(4);
  process.env.SOURCE_COMMIT = deployCommit;
  process.env.COOLIFY_RESOURCE_UUID = "coolify-resource-uuid";

  try {
    const env = buildAgentEnv(OAUTH, dirs);
    const dumped = JSON.stringify(env);
    assert.ok(!dumped.includes("xoxb-bot-secret"));
    assert.ok(!dumped.includes("xapp-app-secret"));
    assert.ok(!dumped.includes("0123456789abcdef0123456789abcdef"));
    assert.equal(env.SLACK_BOT_TOKEN, undefined);
    assert.equal(env.SLACK_APP_TOKEN, undefined);
    assert.equal(env.SLACK_SIGNING_SECRET, undefined);
    assert.ok(!dumped.includes("signing-secret-value"));
    assert.equal(env.ENCRYPTION_KEY, undefined);
    assert.equal(env.SOURCE_COMMIT, undefined);
    assert.ok(!dumped.includes(deployCommit));
    assert.equal(env.COOLIFY_RESOURCE_UUID, undefined);

    // The token goes through the SDK's env option only: Options has no argv
    // field for credentials, and the SDK spawns the CLI with `{ env }`.
    assert.ok(!Object.keys(env).some((key) => /ARGV|ARGS/.test(key)));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
