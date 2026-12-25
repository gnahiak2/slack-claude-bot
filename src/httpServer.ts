/**
 * The bot's one public HTTP port.
 *
 *   POST <events>    Slack events, interactivity and slash commands. Bolt's
 *                    HTTPReceiver checks the signature and dispatches.
 *   GET  <callback>  the OAuth callback, only while that feature is configured
 *   GET  <health>    {"ok":true,"commit":"..."}
 *   GET  <landing>   a fixed page
 *   anything else    404
 *
 * Every path is answered with and without its public prefix, because a proxy
 * may or may not strip it (see ./slackPaths.ts).
 *
 * The port is public, so a request body is bounded here, in size and in time,
 * before Bolt sees it: Bolt has to read the whole body to check the signature
 * and applies no limit of its own.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { parseCommit } from "./commit.js";
import { respond } from "./httpRespond.js";
import type { WebPaths } from "./slackPaths.js";
import { PAGE_LANDING, PAGE_METHOD, PAGE_NOT_FOUND } from "./webPages.js";

/** Slack's payloads are far smaller; anything above this is not from Slack. */
export const MAX_EVENT_BODY_BYTES = 1024 * 1024;
/** Slack gives up on a delivery after 3 seconds, so a slower body is useless. */
export const EVENT_BODY_TIMEOUT_MS = 5_000;
/** Idle limit for one connection, from the moment it is accepted. */
export const SOCKET_TIMEOUT_MS = 15_000;
/** Hard cap on simultaneous connections. */
export const MAX_CONNECTIONS = 256;
/** How long `close()` lets open requests finish. */
export const CLOSE_GRACE_MS = 2_000;

export type RequestHandler = (request: IncomingMessage, response: ServerResponse) => void;

export interface BotServerDeps {
  port: number;
  paths: WebPaths;
  /** Receives event requests with `rawBody` already read (Bolt honours it). */
  events: RequestHandler;
  /** The OAuth callback, or null when that feature is off. */
  oauth: RequestHandler | null;
  /** Reported by the health route when it is a full commit SHA. */
  commit?: string | null;
  log: (message: string) => void;
  /** Overrides EVENT_BODY_TIMEOUT_MS (tests). */
  bodyTimeoutMs?: number;
  /** Overrides SOCKET_TIMEOUT_MS (tests). */
  socketTimeoutMs?: number;
}

export interface BotServer {
  server: Server;
  listen(): Promise<void>;
  close(): Promise<void>;
}

type BodyResult = { ok: true; body: Buffer } | { ok: false; status: 400 | 408 | 413 };

/** Read a request body, bounded in bytes and in time. Never rejects. */
function readBody(request: IncomingMessage, timeoutMs: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    if (Number(request.headers["content-length"] ?? 0) > MAX_EVENT_BODY_BYTES) {
      resolve({ ok: false, status: 413 });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: BodyResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.off("data", onData);
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.byteLength;
      if (total > MAX_EVENT_BODY_BYTES) finish({ ok: false, status: 413 });
      else chunks.push(chunk);
    };
    const timer = setTimeout(() => finish({ ok: false, status: 408 }), timeoutMs);
    request.on("data", onData);
    request.once("end", () => finish({ ok: true, body: Buffer.concat(chunks) }));
    // Stays attached: a reset after the answer must not be an unhandled error.
    request.on("error", () => finish({ ok: false, status: 400 }));
    request.once("close", () => finish({ ok: false, status: 400 }));
  });
}

export function createBotServer(deps: BotServerDeps): BotServer {
  const { paths } = deps;
  const bodyTimeoutMs = deps.bodyTimeoutMs ?? EVENT_BODY_TIMEOUT_MS;
  const socketTimeoutMs = deps.socketTimeoutMs ?? SOCKET_TIMEOUT_MS;
  // Parsed once: the route only ever reports a value that passed the check.
  const commit = parseCommit(deps.commit);
  const healthBody = JSON.stringify(commit === null ? { ok: true } : { ok: true, commit });

  async function handleEvents(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const read = await readBody(request, bodyTimeoutMs);
    if (!read.ok) {
      if (response.destroyed) return;
      // The rest of the body is never read, so the connection cannot be reused.
      response.once("finish", () => request.destroy());
      response.writeHead(read.status, { connection: "close" });
      response.end();
      return;
    }
    deps.events(Object.assign(request, { rawBody: read.body }), response);
  }

  const server = createServer((request, response) => {
    const path = (request.url ?? "").split("?")[0] ?? "";

    if (paths.events.includes(path)) {
      if (request.method !== "POST") {
        respond(response, 405, PAGE_METHOD, { allow: "POST" });
        return;
      }
      handleEvents(request, response).catch(() => {
        // Never leak a message, and never leave Slack without an answer.
        deps.log("http: an event request could not be handled");
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
      return;
    }
    if (deps.oauth !== null && paths.callback.includes(path)) {
      deps.oauth(request, response);
      return;
    }

    const health = paths.health.includes(path);
    if (!health && !paths.landing.includes(path)) {
      respond(response, 404, PAGE_NOT_FOUND);
    } else if (request.method !== "GET") {
      respond(response, 405, PAGE_METHOD, { allow: "GET" });
    } else if (health) {
      respond(response, 200, healthBody, { "content-type": "application/json; charset=utf-8" });
    } else {
      respond(response, 200, PAGE_LANDING);
    }
  });

  server.requestTimeout = 5_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 2_000;
  server.maxConnections = MAX_CONNECTIONS;
  // Applies from accept, so a client that never finishes its headers is dropped
  // too: neither Node nor Bun enforces the header limits above promptly.
  server.on("connection", (socket) => {
    socket.setTimeout(socketTimeoutMs, () => socket.destroy());
  });
  // An error on the server must be logged, never left to crash the bot.
  server.on("error", (error: unknown) => {
    deps.log(`http: server error: ${error instanceof Error ? error.message : "unknown error"}`);
  });

  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(deps.port, () => {
          server.removeListener("error", reject);
          resolve();
        });
      }),
    close: () =>
      new Promise((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        // A request that is still open gets a short grace, so an ack in flight
        // is delivered; after that it must not hold shutdown open.
        const timer = setTimeout(() => {
          server.closeAllConnections();
          resolve();
        }, CLOSE_GRACE_MS);
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
        server.closeIdleConnections();
      }),
  };
}
