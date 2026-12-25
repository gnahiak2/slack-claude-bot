import "./keepAlive.js";
/** The public port's own limits: body size, slow clients, connections. */

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

import {
  MAX_CONNECTIONS,
  MAX_EVENT_BODY_BYTES,
  createBotServer,
  type BotServerDeps,
} from "../src/httpServer.ts";
import { parsePathPrefix, resolveOAuthPaths, resolveWebPaths } from "../src/slackPaths.ts";

async function start(overrides: Partial<BotServerDeps> = {}) {
  const bodies: Buffer[] = [];
  const logs: string[] = [];
  const server = createBotServer({
    port: 0,
    paths: resolveWebPaths("claude", null),
    events: (request, response) => {
      bodies.push((request as unknown as { rawBody: Buffer }).rawBody);
      response.end("ok");
    },
    oauth: null,
    log: (message) => logs.push(message),
    ...overrides,
  });
  await server.listen();
  const { port } = server.server.address() as { port: number };
  return { server, port, bodies, logs, url: `http://127.0.0.1:${port}/slack/events` };
}

/** Send raw bytes; resolves with what came back once the server hangs up. */
function raw(port: number, data: string): Promise<{ text: string; ms: number }> {
  return new Promise((resolve) => {
    const started = Date.now();
    let text = "";
    const socket = net.connect(port, "127.0.0.1", () => socket.write(data));
    socket.on("data", (chunk) => (text += chunk.toString("utf8")));
    socket.on("error", () => undefined);
    socket.on("close", () => resolve({ text, ms: Date.now() - started }));
  });
}

test("body: a normal one arrives whole; an oversized one is refused, chunked or not", async () => {
  const bot = await start();
  try {
    const exact = "x".repeat(MAX_EVENT_BODY_BYTES);
    assert.equal((await fetch(bot.url, { method: "POST", body: exact })).status, 200);
    assert.equal(bot.bodies[0]!.toString("utf8"), exact);

    const declared = await raw(
      bot.port,
      `POST /slack/events HTTP/1.1\r\nHost: x\r\nContent-Length: ${MAX_EVENT_BODY_BYTES + 1}\r\n\r\n`,
    );
    assert.match(declared.text, /^HTTP\/1\.1 413/);

    const size = MAX_EVENT_BODY_BYTES + 1;
    const chunked = await raw(
      bot.port,
      `POST /slack/events HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n${size.toString(16)}\r\n${"x".repeat(size)}\r\n`,
    );
    assert.match(chunked.text, /^HTTP\/1\.1 413/);
    assert.equal(bot.bodies.length, 1);
  } finally {
    await bot.server.close();
  }
});

test("slow clients: an unfinished body gets 408, unfinished headers are dropped", async () => {
  const bot = await start({ bodyTimeoutMs: 200, socketTimeoutMs: 1_000 });
  try {
    const body = await raw(
      bot.port,
      "POST /slack/events HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc",
    );
    assert.match(body.text, /^HTTP\/1\.1 408/);
    for (const data of ["", "GET /healthz HTTP/1.1\r\nHost: x\r\n"]) {
      const dropped = await raw(bot.port, data);
      assert.ok(dropped.ms < 4_000, `dropped after ${dropped.ms}ms`);
    }
    assert.equal(bot.bodies.length, 0);
    assert.equal((await fetch(`http://127.0.0.1:${bot.port}/healthz`)).status, 200);
  } finally {
    await bot.server.close();
  }
});

test("server: bounded, survives errors, and close() lets an open request finish", async () => {
  let answer: (() => void) | undefined;
  const bot = await start({
    events: (_request, response) => {
      answer = () => response.end("late");
    },
  });
  assert.equal(bot.server.server.maxConnections, MAX_CONNECTIONS);
  bot.server.server.emit("error", new Error("simulated socket error"));
  assert.ok(bot.logs.some((line) => line.includes("simulated socket error")));

  const pending = fetch(bot.url, { method: "POST", body: "{}" });
  while (answer === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
  const closing = bot.server.close();
  answer();
  assert.equal(await (await pending).text(), "late");
  await closing;
  await assert.rejects(fetch(bot.url, { method: "POST", body: "{}" }));
  await bot.server.close();
});

test("paths: the prefix is configurable and every route also exists without it", () => {
  assert.deepEqual(resolveWebPaths(parsePathPrefix(undefined), null).events, [
    "/claude/slack/events",
    "/slack/events",
  ]);
  assert.equal(parsePathPrefix(" /bots/ "), "bots");
  assert.throws(() => parsePathPrefix("a/b"), /PUBLIC_PATH_PREFIX/);
  const oauth = resolveOAuthPaths("https://api.example.com/claude/slack/oauth/callback");
  assert.deepEqual(resolveWebPaths("bots", oauth).health, [
    "/bots/healthz",
    "/claude/healthz",
    "/healthz",
  ]);
  // The callback can never take over the events route.
  assert.equal(resolveOAuthPaths("https://api.example.com/claude/slack/events"), null);
});
