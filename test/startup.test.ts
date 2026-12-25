import "./keepAlive.js";
/**
 * Startup smoke tests against a local fake Slack API: what startup may depend
 * on, what stops it, and what must not.
 */

import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

import { NEW_SCOPES } from "../src/slackErrors.ts";
import { assertReady, startBot } from "./botProcess.ts";

test("startup: the bot starts when the new scopes are missing, without noisy failures", async () => {
  // An app installed before the new scopes: only auth.test works.
  const bot = await startBot({
    api: (method) =>
      method === "auth.test"
        ? undefined
        : {
            ok: false,
            error: "missing_scope",
            needed: NEW_SCOPES.join(","),
            provided: "chat:write,commands,im:history",
          },
  });
  try {
    assertReady(bot);
    assert.ok(bot.output().includes("connected as claude"), bot.output());
    assert.ok(!/missing_scope|An API error occurred/.test(bot.output()), bot.output());
    // Startup uses nothing but auth.test, so it cannot depend on a scope.
    assert.deepEqual([...new Set(bot.calls.map((call) => call.method))], ["auth.test"]);
    // It listens only once it knows who it is: mentions depend on that.
    const connected = bot.output().indexOf("connected as");
    assert.ok(bot.output().indexOf("http: listening on port") > connected, bot.output());
  } finally {
    assert.equal(await bot.stop(), 0, bot.output());
  }
});

test("startup: a bot token Slack refuses is fatal", async () => {
  const bot = await startBot({ api: () => ({ ok: false, error: "invalid_auth" }) });
  try {
    assert.equal(bot.exitCode(), 1, bot.output());
    assert.match(bot.output(), /fatal: An API error occurred: invalid_auth/);
  } finally {
    await bot.stop();
  }
});

test("startup: a taken port is fatal, because the bot could receive nothing", async () => {
  const taken = http.createServer((_request, response) => response.end("not the bot"));
  await new Promise<void>((resolve) => taken.listen(0, "0.0.0.0", resolve));
  const { port } = taken.address() as { port: number };
  const bot = await startBot({ port });
  try {
    assert.equal(bot.exitCode(), 1, bot.output());
    assert.match(bot.output(), /fatal: .*(EADDRINUSE|in use)/);
  } finally {
    await bot.stop();
    await new Promise<void>((resolve) => taken.close(() => resolve()));
  }
});

test("startup: a missing signing secret is fatal and says where to find it", async () => {
  const bot = await startBot({ env: { SLACK_SIGNING_SECRET_FILE: "/nonexistent/secret" } });
  try {
    assert.equal(bot.exitCode(), 1, bot.output());
    assert.match(bot.output(), /SLACK_SIGNING_SECRET: .*Basic Information/s);
  } finally {
    await bot.stop();
  }
});
