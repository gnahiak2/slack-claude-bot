import "./keepAlive.js";
/**
 * The code can be new while the installed Slack app is old.
 *
 * `slack-manifest.yaml` gained `agent_view`, `is_mcp_enabled`, the
 * `app_context_changed` subscription and `assistant:write`; the optional
 * hosted-MCP flow needs a set of user scopes. Re-applying an app manifest is a
 * separate, manual step (and `agent_view` cannot be undone), so this bot must
 * start and work — DMs, channel mentions, `!` commands — against the app that is
 * actually installed, using the manifest from before the agent view.
 *
 * The test reads that old manifest with git, tells the fake Slack API "this is
 * what the installed app can do", starts the real bot against it, and drives a
 * DM and a channel mention through real signed HTTP requests.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { ROOT, assertReady, startBot } from "./botProcess.ts";
import { waitFor } from "./helpers.ts";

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
  const oldManifest = readFileSync(
    path.join(ROOT, "test/fixtures/manifest-before-agent-view.yaml"),
    "utf8",
  );
  const scopes = botScopesOf(oldManifest);
  assert.ok(scopes.length > 5, scopes.join(","));
  // The point of the test: the installed app does not have the new scope, the
  // new event, or the new features.
  assert.equal(scopes.includes("assistant:write"), false);
  assert.ok(!oldManifest.includes("agent_view"), "the old manifest has no agent_view");

  const supported = supportedMethods(scopes);

  const bot = await startBot({
    env: { SCHEDULES_ENABLED: "false" },
    api: (method) =>
      supported.has(method)
        ? undefined
        : // What an app installed before the manifest update answers.
          {
            ok: false,
            error: "missing_scope",
            needed: "assistant:write",
            provided: scopes.join(","),
          },
  });

  try {
    assertReady(bot);
    assert.ok(bot.output().includes("connected as claude (UBOT"), bot.output());

    // A DM, exactly as Slack delivers it to the installed app.
    await bot.deliver({
      type: "message",
      channel: "D1",
      channel_type: "im",
      user: "U1",
      text: "hello there",
      ts: "1700000000.000100",
    });
    await waitFor(
      () =>
        bot.calls.some(
          (call) =>
            call.method === "chat.postMessage" &&
            call.body.channel === "D1" &&
            String(call.body.text ?? "").includes("/claude-login"),
        ),
      "the DM to be answered",
      { timeoutMs: 20_000 },
    );

    // A channel mention with a `!` command (no model call, no credential).
    await bot.deliver({
      type: "app_mention",
      channel: "C1",
      channel_type: "channel",
      user: "U2",
      text: "<@UBOT> !status",
      ts: "1700000000.000200",
    });
    await waitFor(
      () =>
        bot.calls.some(
          (call) => call.method === "chat.postEphemeral" && call.body.channel === "C1",
        ),
      "the mention to be answered",
      { timeoutMs: 20_000 },
    );

    // Startup used only what the old app offers, and nothing crashed over a
    // missing scope.
    assertReady(bot);
    assert.equal(/An API error occurred/.test(bot.output()), false, bot.output());
  } finally {
    await bot.stop();
  }
});
