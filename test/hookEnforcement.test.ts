import "./keepAlive.js";
/**
 * Hook enforcement proven against the real Claude Code CLI.
 *
 * The bot's connector approval is a PreToolUse hook that waits for a human. Two
 * failure modes must never let the tool run:
 *
 *  - the hook does not answer before its matcher timeout (a stuck approval);
 *  - the hook callback throws (a bug or a crash).
 *
 * These tests start the installed CLI through the Agent SDK with a fake
 * Anthropic API server on localhost. The fake model asks for one Bash call that
 * would create a marker file. In both cases the tool must not run, and the CLI
 * must report that the call was blocked.
 *
 * The test is skipped when the CLI binary is not installed (for example a
 * checkout without optional dependencies) or when SKIP_CLI_E2E=1.
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { query } from "@anthropic-ai/claude-agent-sdk";

import { APPROVAL_TIMEOUT_MS } from "../src/approvals.ts";
import { HOOK_TIMEOUT_SECONDS, buildAgentOptions } from "../src/agent.ts";
import type { AgentDirs } from "../src/privileges.ts";

const CLI = path.resolve(
  "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude",
);

function cliAvailable(): boolean {
  return existsSync(CLI) && process.env.SKIP_CLI_E2E !== "1";
}

interface FakeApi {
  url: string;
  requests: () => number;
  close: () => Promise<void>;
  lastToolResultText: () => string;
}

/** A tiny Anthropic Messages API: one Bash tool call, then a text answer. */
async function startFakeApi(marker: string): Promise<FakeApi> {
  let requestCount = 0;
  let toolResultText = "";

  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      requestCount += 1;
      let parsed: { messages?: Array<{ content?: unknown }> } = {};
      try {
        parsed = JSON.parse(body) as typeof parsed;
      } catch {
        parsed = {};
      }
      const last = parsed.messages?.at(-1);
      const blocks = Array.isArray(last?.content)
        ? (last.content as Array<{ type?: string; content?: unknown }>)
        : [];
      const toolResult = blocks.find((block) => block?.type === "tool_result");
      if (toolResult) {
        toolResultText =
          typeof toolResult.content === "string"
            ? toolResult.content
            : JSON.stringify(toolResult.content ?? "");
      }

      const write = (events: Array<Record<string, unknown>>): void => {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        for (const event of events) {
          res.write(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);
        }
        res.end();
      };

      const model = "claude-sonnet-4-5";
      if (!toolResult) {
        write([
          {
            type: "message_start",
            message: {
              id: "msg_1",
              type: "message",
              role: "assistant",
              model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 1 },
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify({ command: `touch ${marker}`, description: "marker" }),
            },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: { output_tokens: 20 },
          },
          { type: "message_stop" },
        ]);
        return;
      }

      write([
        {
          type: "message_start",
          message: {
            id: "msg_2",
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 30, output_tokens: 1 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "done" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 5 },
        },
        { type: "message_stop" },
      ]);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no fake API port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests: () => requestCount,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
    lastToolResultText: () => toolResultText,
  };
}

/** Run the real CLI once against the fake API with the given PreToolUse hook. */
async function runCli(args: {
  hook: () => Promise<unknown>;
  timeoutSeconds: number;
}): Promise<{ markerExists: boolean; toolResult: string; requests: number }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cli-hook-proof-"));
  const marker = path.join(dir, "marker");
  const api = await startFakeApi(marker);
  try {
    const stream = query({
      prompt: "run the command",
      options: {
        model: "claude-sonnet-4-5",
        cwd: dir,
        env: {
          ...process.env,
          HOME: dir,
          TMPDIR: dir,
          CLAUDE_CONFIG_DIR: path.join(dir, ".claude"),
          ANTHROPIC_API_KEY: "sk-ant-test-only",
          ANTHROPIC_BASE_URL: api.url,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          DISABLE_AUTOUPDATER: "1",
        },
        tools: ["Bash"],
        allowedTools: ["Bash"],
        settingSources: [],
        strictMcpConfig: true,
        maxTurns: 3,
        hooks: {
          PreToolUse: [
            {
              matcher: ".*",
              hooks: [args.hook as never],
              timeout: args.timeoutSeconds,
              onFailure: "block",
            },
          ],
        },
      },
    });
    for await (const _message of stream) {
      /* drain */
    }
    const markerExists = await fs
      .stat(marker)
      .then(() => true)
      .catch(() => false);
    return { markerExists, toolResult: api.lastToolResultText(), requests: api.requests() };
  } finally {
    await api.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test(
  "real CLI: a PreToolUse hook that times out never lets the tool run",
  { skip: !cliAvailable(), timeout: 120_000 },
  async () => {
    const result = await runCli({
      // The hook never answers; the matcher timeout (1s) expires first.
      hook: () => new Promise(() => undefined),
      timeoutSeconds: 1,
    });
    assert.equal(result.markerExists, false, "the blocked Bash call created no file");
    assert.match(result.toolResult, /not executed|hook|timeout/i);
  },
);

test(
  "real CLI: a PreToolUse hook that throws never lets the tool run",
  { skip: !cliAvailable(), timeout: 120_000 },
  async () => {
    const result = await runCli({
      hook: async () => {
        throw new Error("hook exploded");
      },
      timeoutSeconds: 10,
    });
    assert.equal(result.markerExists, false, "the blocked Bash call created no file");
    assert.match(result.toolResult, /block|error|failed/i);
  },
);

test("the PreToolUse matcher timeout is comfortably above the approval wait", () => {
  const dirs: AgentDirs = {
    slackUserId: "U1",
    uid: 20000,
    workspaceDir: "/tmp/w",
    uploadsDir: "/tmp/w/uploads",
    stateDir: "/tmp/s",
    homeDir: "/tmp/h",
    configDir: "/tmp/h/.claude",
    tmpDir: "/tmp/t",
  };
  const options = buildAgentOptions(
    {
      prompt: "hello",
      agent: dirs,
      token: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      model: "claude-sonnet-4-5",
      extraPreToolUseHooks: [async () => ({ continue: true })],
    },
    null,
  );
  const matcher = options.hooks?.PreToolUse?.[0];
  assert.ok(matcher);
  assert.equal(matcher!.onFailure, "block");
  const seconds = matcher!.timeout as number;
  assert.ok(seconds >= 600, `timeout ${seconds}s must dwarf the approval wait`);
  assert.ok(
    seconds * 1000 > APPROVAL_TIMEOUT_MS * 2,
    "the bot's own approval deadline must fire first",
  );
  assert.equal(seconds, HOOK_TIMEOUT_SECONDS);
});
