import "./keepAlive.js";
/**
 * Slack over HTTP, end to end: the real bot process, real signed requests, and
 * the unsigned ones a public port also gets.
 */

import test, { after, before } from "node:test";
import assert from "node:assert/strict";

import { SIGNING_SECRET, assertReady, startBot, type BotProcess } from "./botProcess.ts";
import { waitFor } from "./helpers.ts";

let bot: BotProcess;
before(async () => {
  // Slack answers auth.test without a team, so the workspace stays unknown.
  bot = await startBot({
    oauth: true,
    env: { SCHEDULES_ENABLED: "false" },
    api: (method) => (method === "auth.test" ? { ok: true, user_id: "UBOT" } : undefined),
  });
  assertReady(bot);
});
after(async () => {
  assert.equal(await bot.stop(), 0, bot.output());
});

const now = (): number => Math.floor(Date.now() / 1000);
const dm = (ts: string, text: string) => ({
  type: "message",
  channel: "D1",
  channel_type: "im",
  user: "U1",
  text,
  ts,
});

test("http: url_verification is answered, with and without the public prefix", async () => {
  const body = JSON.stringify({ type: "url_verification", challenge: "abc123" });
  for (const path of ["/claude/slack/events", "/slack/events"]) {
    const response = await bot.post(body, { path });
    assert.equal(response.status, 200, path);
    assert.deepEqual(await response.json(), { challenge: "abc123" });
  }
});

test("http: a request Slack did not sign gets 401 and reaches no handler", async () => {
  const before = bot.calls.length;
  const event = dm("1700000000.000100", "!status");
  const cases = [
    { secret: "f".repeat(32) },
    { timestamp: now() - 6 * 60 },
    { headers: { "x-slack-signature": "" } },
    { headers: { "x-slack-signature": "v0=" } },
    { headers: { "x-slack-request-timestamp": "nonsense" } },
  ];
  for (const options of cases) {
    const response = await bot.deliver(event, options);
    assert.equal(response.status, 401, JSON.stringify(options));
  }
  const unsigned = await fetch(`${bot.baseUrl}/slack/events`, { method: "POST", body: "{}" });
  assert.equal(unsigned.status, 401);
  // ssl_check needs no signature, so it must not carry a payload through.
  const smuggled = await fetch(`${bot.baseUrl}/slack/events`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `ssl_check=1&command=%2Fclaude-logout&user_id=U1`,
  });
  assert.equal(smuggled.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(bot.calls.length, before, "no handler ran");
  assert.equal(bot.output().includes(SIGNING_SECRET), false);
});

test("http: an event Slack retries is acknowledged each time and handled once", async () => {
  const event = dm("1700000000.000200", "!help");
  const replies = () =>
    bot.calls.filter((call) => call.method.startsWith("chat.post") && call.body.channel === "D1");
  const count = replies().length;
  for (const retry of [undefined, "1", "2"]) {
    const response = await bot.deliver(event, {
      headers: retry ? { "x-slack-retry-num": retry, "x-slack-retry-reason": "http_timeout" } : {},
    });
    assert.equal(response.status, 200);
  }
  await waitFor(() => replies().length > count, "the reply");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(replies().length, count + 1);
});

test("http: slash commands, buttons and modals are acknowledged", async () => {
  const command = await bot.form(
    {
      command: "/claude-login",
      user_id: "U1",
      team_id: "T1",
      channel_id: "D1",
      trigger_id: "trigger-1",
      response_url: `${bot.baseUrl}/nowhere`,
    },
    { path: "/claude/slack/events" },
  );
  assert.equal(command.status, 200);
  await waitFor(() => bot.calls.some((call) => call.method === "views.open"), "the login modal");

  const user = { id: "U1", team_id: "T1" };
  const button = await bot.form({
    payload: JSON.stringify({
      type: "block_actions",
      user,
      team: { id: "T1" },
      trigger_id: "trigger-2",
      actions: [{ type: "button", action_id: "claude_stop", block_id: "b", value: "run-x" }],
    }),
  });
  assert.equal(button.status, 200);

  // A view answer travels in the HTTP response itself.
  const modal = bot.calls.find((call) => call.method === "views.open")!;
  const raw = modal.body.view;
  const view = (typeof raw === "string" ? JSON.parse(raw) : raw) as { callback_id: string };
  const submit = await bot.form({
    payload: JSON.stringify({
      type: "view_submission",
      user,
      team: { id: "T1" },
      view: { ...view, id: "V1", team_id: "T1", state: { values: {} } },
    }),
  });
  assert.equal(submit.status, 200);
  assert.equal(((await submit.json()) as { response_action: string }).response_action, "errors");
});

test("http: health, landing and OAuth share the port; the rest is 404", async () => {
  for (const path of ["/healthz", "/claude/healthz"]) {
    const response = await fetch(`${bot.baseUrl}${path}`);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { ok: boolean }).ok, true);
  }
  assert.equal((await fetch(`${bot.baseUrl}/claude`)).status, 200);
  assert.equal((await fetch(`${bot.baseUrl}/claude/slack/oauth/callback`)).status, 400);
  assert.equal((await fetch(`${bot.baseUrl}/slack/events`)).status, 405);
  assert.equal((await fetch(`${bot.baseUrl}/claude/slack/events/x`)).status, 404);
});

test("connect: no link is issued while the workspace is unknown, and auth.test is retried", async () => {
  const authTests = () => bot.calls.filter((call) => call.method === "auth.test").length;
  const before = authTests();
  await bot.deliver(dm("1700000000.000300", "!slack connect"));
  const reply = () =>
    bot.calls.find(
      (call) =>
        call.method === "chat.postEphemeral" &&
        /don't know which Slack workspace/.test(JSON.stringify(call.body)),
    );
  await waitFor(() => reply() !== undefined, "the connect reply", { timeoutMs: 20_000 });
  assert.equal(JSON.stringify(reply()!.body).includes("oauth/v2_user"), false, "no link");
  assert.ok(authTests() > before);
  assert.match(bot.output(), /auth\.test answered without a team id/);
  assert.match(bot.output(), /not issuing a connect link for user=U1/);
});
