import test from "node:test";
import assert from "node:assert/strict";

import { buildAgentEnv } from "../src/agent.ts";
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

test("agent env: the bot's own secrets are never copied into the agent env", () => {
  const saved = {
    SLACK_BOT_TOKEN: process.env.SLACK_BOT_TOKEN,
    SLACK_APP_TOKEN: process.env.SLACK_APP_TOKEN,
    ENCRYPTION_KEY: process.env.ENCRYPTION_KEY,
  };
  process.env.SLACK_BOT_TOKEN = "xoxb-bot-secret";
  process.env.SLACK_APP_TOKEN = "xapp-app-secret";
  process.env.ENCRYPTION_KEY = "0123456789abcdef".repeat(4);

  try {
    const env = buildAgentEnv(OAUTH, dirs);
    const dumped = JSON.stringify(env);
    assert.ok(!dumped.includes("xoxb-bot-secret"));
    assert.ok(!dumped.includes("xapp-app-secret"));
    assert.ok(!dumped.includes("0123456789abcdef0123456789abcdef"));
    assert.equal(env.SLACK_BOT_TOKEN, undefined);
    assert.equal(env.SLACK_APP_TOKEN, undefined);
    assert.equal(env.ENCRYPTION_KEY, undefined);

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
