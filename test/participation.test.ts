import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  AUTO_CHANNEL_MAX_PER_WINDOW,
  AUTO_USER_MAX_PER_WINDOW,
  AutoRateLimiter,
  classifierExecutable,
  classifierQueryOptions,
  createAutoAnswerer,
  createAutoClassifier,
  isParticipatableMessage,
  participationDecision,
} from "../src/participation.ts";
import type { AgentDirs } from "../src/privileges.ts";

const API = "sk-ant-api03-classifier-test-token";
const OAUTH = "sk-ant-oat01-classifier-test-token";

const AGENT: AgentDirs = {
  slackUserId: "U1",
  uid: 20123,
  workspaceDir: "/app/workspaces/U1",
  uploadsDir: "/app/workspaces/U1/uploads",
  stateDir: "/app/agent-state",
  homeDir: "/app/agent-state/20123/home",
  configDir: "/app/agent-state/20123/claude",
  tmpDir: "/app/agent-state/20123/tmp",
};

test("participation decision: mention is default, thread replies require Claude replied, auto classifies top-level", () => {
  assert.equal(
    participationDecision({ mode: "mention", isReply: true, hasClaudeReply: true, isMuted: false }),
    "ignore",
  );
  assert.equal(
    participationDecision({ mode: "thread", isReply: true, hasClaudeReply: true, isMuted: false }),
    "reply",
  );
  assert.equal(
    participationDecision({ mode: "thread", isReply: true, hasClaudeReply: false, isMuted: false }),
    "ignore",
  );
  assert.equal(
    participationDecision({ mode: "thread", isReply: false, hasClaudeReply: true, isMuted: false }),
    "ignore",
  );
  assert.equal(
    participationDecision({ mode: "auto", isReply: false, hasClaudeReply: false, isMuted: false }),
    "classify",
  );
  assert.equal(
    participationDecision({ mode: "auto", isReply: true, hasClaudeReply: false, isMuted: false }),
    "ignore",
  );
  assert.equal(
    participationDecision({ mode: "auto", isReply: true, hasClaudeReply: true, isMuted: false }),
    "reply",
  );
  // Muted always wins.
  assert.equal(
    participationDecision({ mode: "auto", isReply: false, hasClaudeReply: true, isMuted: true }),
    "ignore",
  );
});

test("participation: bots, self, edits and other subtypes never participate", () => {
  assert.equal(
    isParticipatableMessage({ user: "U1", botUserId: "UBOT" }),
    true,
  );
  assert.equal(
    isParticipatableMessage({ user: "U1", botUserId: "UBOT", subtype: "file_share" }),
    true,
  );
  assert.equal(
    isParticipatableMessage({ user: "U1", botUserId: "UBOT", subtype: "message_changed" }),
    false,
  );
  assert.equal(
    isParticipatableMessage({ user: "U1", botUserId: "UBOT", bot_id: "B1" }),
    false,
  );
  assert.equal(
    isParticipatableMessage({ user: "U1", botUserId: "UBOT", app_id: "A1" }),
    false,
  );
  assert.equal(
    isParticipatableMessage({ user: "UBOT", botUserId: "UBOT" }),
    false,
  );
  assert.equal(isParticipatableMessage({ botUserId: "UBOT" }), false);
});

test("auto rate limiter: strict per-user and per-channel limits", () => {
  let now = 0;
  const limiter = new AutoRateLimiter(() => now);
  assert.equal(limiter.tryConsume("C1", "U1"), true);
  // Same user too soon, even in another channel.
  now = 30_000;
  assert.equal(limiter.tryConsume("C2", "U1"), false);
  // Another user in the same channel too soon (channel interval 30s, exactly 30s is allowed if user fresh).
  now = 29_999;
  assert.equal(limiter.tryConsume("C1", "U2"), false);
  now = 60_000;
  assert.equal(limiter.tryConsume("C1", "U2"), true);
  now = 120_000;
  assert.equal(limiter.tryConsume("C1", "U3"), true);

  // Per-user hourly cap.
  now = 0;
  const userLimiter = new AutoRateLimiter(() => now);
  for (let i = 0; i < AUTO_USER_MAX_PER_WINDOW; i += 1) {
    now = i * 120_000;
    assert.equal(userLimiter.tryConsume(`C${i}`, "U1"), true, `hit ${i}`);
  }
  now = AUTO_USER_MAX_PER_WINDOW * 120_000;
  assert.equal(userLimiter.tryConsume("C9", "U1"), false);

  // Per-channel hourly cap with different users.
  now = 0;
  const channelLimiter = new AutoRateLimiter(() => now);
  for (let i = 0; i < AUTO_CHANNEL_MAX_PER_WINDOW; i += 1) {
    now = i * 60_000;
    assert.equal(channelLimiter.tryConsume("C1", `U${i}`), true, `hit ${i}`);
  }
  now = AUTO_CHANNEL_MAX_PER_WINDOW * 60_000;
  assert.equal(channelLimiter.tryConsume("C1", "U99"), false);
  assert.equal(channelLimiter.tryConsume("C2", "U99"), true);
});

test("auto answerer: fail closed on missing/disallowed credentials, uses the author's credential only", async () => {
  let seenUser = "";
  let classifyCalls = 0;
  const answerer = createAutoAnswerer({
    getToken: async (userId) => {
      seenUser = userId;
      return userId === "U1" ? API : null;
    },
    getAgent: async () => AGENT,
    allowedCredentialTypes: new Set(["api"]),
    classifier: async ({ token, credentialKind, text, agent }) => {
      classifyCalls += 1;
      assert.equal(token, API);
      assert.equal(credentialKind, "api_key");
      assert.equal(agent, AGENT, "the classifier uses the author's own dirs");
      assert.match(text, /hello/);
      return true;
    },
    limiter: new AutoRateLimiter(),
  });

  assert.equal(await answerer({ userId: "U1", channel: "C1", text: "hello?" }), true);
  assert.equal(seenUser, "U1");
  assert.equal(classifyCalls, 1);

  // Author with no credential: silence and no classifier call.
  assert.equal(await answerer({ userId: "U2", channel: "C1", text: "hello?" }), false);
  assert.equal(classifyCalls, 1);

  // Disallowed credential type: silence.
  let calls = 0;
  const oauthOnly = createAutoAnswerer({
    getToken: async () => API,
    getAgent: async () => AGENT,
    allowedCredentialTypes: new Set(["oauth"]),
    classifier: async () => {
      calls += 1;
      return true;
    },
    limiter: new AutoRateLimiter(),
  });
  assert.equal(await oauthOnly({ userId: "U1", channel: "C1", text: "hi" }), false);
  assert.equal(calls, 0);

  // Classifier errors are silence, never a message.
  const throwing = createAutoAnswerer({
    getToken: async () => API,
    getAgent: async () => AGENT,
    allowedCredentialTypes: new Set(["api"]),
    classifier: async () => {
      throw new Error("network down");
    },
    limiter: new AutoRateLimiter(),
  });
  assert.equal(await throwing({ userId: "U1", channel: "C1", text: "hi" }), false);

  // No sandboxed dirs (or unavailable sandbox) is silence: no classifier call.
  let dirCalls = 0;
  const noDirs = createAutoAnswerer({
    getToken: async () => API,
    getAgent: async () => {
      dirCalls += 1;
      return null;
    },
    allowedCredentialTypes: new Set(["api"]),
    classifier: async () => {
      throw new Error("must not run");
    },
    limiter: new AutoRateLimiter(),
  });
  assert.equal(await noDirs({ userId: "U1", channel: "C1", text: "hi" }), false);
  assert.equal(dirCalls, 1);
});

test("classifier: runs through the Agent SDK with no tools and parses YES/NO safely", async () => {
  const seen: Array<{ prompt: string; options: Record<string, unknown> }> = [];

  const fakeQuery = (answer: string) =>
    ((args: { prompt: string; options: Record<string, unknown> }) => {
      seen.push(args);
      return (async function* () {
        yield { type: "system", subtype: "init" };
        yield { type: "result", subtype: "success", result: answer };
      })();
    }) as never;

  const classifier = createAutoClassifier({
    model: "claude-haiku-5-5",
    queryFn: fakeQuery("YES"),
    timeoutMs: 1000,
  });
  assert.equal(
    await classifier({
      token: API,
      credentialKind: "api_key",
      model: "ignored",
      text: "anyone know why the build fails?",
      agent: AGENT,
    }),
    true,
  );
  assert.equal(seen.length, 1);
  const options = seen[0]!.options as {
    model?: string;
    cwd?: string;
    tools?: string[];
    allowedTools?: string[];
    settingSources?: string[];
    maxTurns?: number;
    mcpServers?: unknown;
    systemPrompt?: string;
    env?: Record<string, string>;
    pathToClaudeCodeExecutable?: string;
  };
  assert.equal(options.model, "claude-haiku-5-5");
  assert.equal(options.cwd, AGENT.workspaceDir, "cwd is the author's workspace");
  // No tools at all: the classifier cannot read files, run commands or post.
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.allowedTools, []);
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.mcpServers, undefined);
  assert.equal(options.maxTurns, 1);
  assert.match(String(options.systemPrompt), /YES or NO/);
  // The author's credential goes to the SDK's environment, and the prompt
  // carries the message as untrusted data.
  assert.equal(options.env?.ANTHROPIC_API_KEY, API);
  assert.equal(options.env?.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(options.env?.HOME, AGENT.homeDir);
  assert.equal(options.env?.TMPDIR, AGENT.tmpDir);
  assert.equal(options.env?.CLAUDE_CONFIG_DIR, AGENT.configDir);
  assert.equal(options.env?.AGENT_UID, String(AGENT.uid));
  assert.equal(options.pathToClaudeCodeExecutable, undefined, "local dev needs no wrapper");
  assert.match(seen[0]!.prompt, /<message>/);

  assert.equal(
    await createAutoClassifier({ queryFn: fakeQuery("No") })({
      token: OAUTH,
      credentialKind: "oauth_token",
      model: "x",
      text: "lunch?",
      agent: AGENT,
    }),
    false,
  );
  const oauthOptions = seen[1]!.options as { env?: Record<string, string> };
  assert.equal(oauthOptions.env?.CLAUDE_CODE_OAUTH_TOKEN, OAUTH);
  assert.equal(oauthOptions.env?.ANTHROPIC_API_KEY, undefined);

  // A thrown error, a timeout or an unexpected answer is silence (false).
  const throwing = (() => {
    throw new Error("spawn failed");
  }) as never;
  assert.equal(
    await createAutoClassifier({ queryFn: throwing })({
      token: API,
      credentialKind: "api_key",
      model: "x",
      text: "question?",
      agent: AGENT,
    }),
    false,
  );
  assert.equal(
    await createAutoClassifier({ queryFn: fakeQuery("maybe later") })({
      token: API,
      credentialKind: "api_key",
      model: "x",
      text: "question?",
      agent: AGENT,
    }),
    false,
  );
});

test("classifier: uses the claude-as-agent wrapper as the author's uid, and fails closed without it", () => {
  const sandboxed = { runningAsRoot: () => true, available: () => true };
  const options = classifierQueryOptions({
    token: API,
    model: "claude-haiku-5-5",
    agent: AGENT,
    sandbox: sandboxed,
  });
  assert.equal(options.pathToClaudeCodeExecutable, "/usr/local/bin/claude-as-agent");
  assert.equal(options.env?.AGENT_UID, String(AGENT.uid));
  assert.equal(options.env?.HOME, AGENT.homeDir);
  assert.equal(options.env?.TMPDIR, AGENT.tmpDir);
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.settingSources, []);

  // Root in the container, wrapper missing: never spawn a root CLI.
  assert.throws(
    () =>
      classifierQueryOptions({
        token: API,
        model: "claude-haiku-5-5",
        agent: AGENT,
        sandbox: { runningAsRoot: () => true, available: () => false },
      }),
    /sandbox is unavailable/,
  );
  assert.throws(
    () =>
      classifierExecutable({ runningAsRoot: () => true, available: () => false }),
    /refusing to run the classifier as root/,
  );

  // Local development (not root): no wrapper, same as a normal run.
  assert.equal(
    classifierExecutable({ runningAsRoot: () => false, available: () => false }),
    null,
  );
});

