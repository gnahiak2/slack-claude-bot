/**
 * Fakes for the Slack OAuth endpoints and Slack's hosted MCP server.
 *
 * Not matched by `tsx --test test/*.test.ts`, so nothing here is a test.
 * Everything runs on 127.0.0.1 with an ephemeral port; no real Slack token is
 * ever used (the strings are deliberately unlike real token formats).
 */

import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";

import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

function readBody(request: import("node:http").IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error("body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// Slack OAuth endpoints
// ---------------------------------------------------------------------------

export interface FakeOAuthRequest {
  path: string;
  authorization: string;
  form: Record<string, string>;
}

export interface FakeOAuthServer {
  baseUrl: string;
  requests: FakeOAuthRequest[];
  /** What the token endpoint answers next (queued, one per call). */
  queue(body: unknown): void;
  /** Most recent response body sent. */
  responses: unknown[];
  close(): Promise<void>;
  fetch: typeof fetch;
}

/** A local stand-in for slack.com/api/oauth.v2.user.access and auth.revoke. */
export async function startFakeSlackOAuth(): Promise<FakeOAuthServer> {
  const requests: FakeOAuthRequest[] = [];
  const responses: unknown[] = [];
  const queued: unknown[] = [];

  const server = createServer(async (request, response) => {
    const body = await readBody(request).catch(() => "");
    const form = Object.fromEntries(new URLSearchParams(body));
    requests.push({
      path: (request.url ?? "").split("?")[0] ?? "",
      authorization: String(request.headers.authorization ?? ""),
      form,
    });
    const next = queued.shift() ?? { ok: false, error: "no_response_queued" };
    responses.push(next);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(next));
  });

  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    baseUrl,
    requests,
    responses,
    queue(body: unknown): void {
      queued.push(body);
    },
    close(): Promise<void> {
      return new Promise((resolve) => server.close(() => resolve()));
    },
    /** A fetch that always talks to this fake, whatever URL the code asks for. */
    fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
      return fetch(baseUrl, {
        method: init?.method ?? "POST",
        headers: init?.headers,
        body: init?.body,
        ...(init?.signal ? { signal: init.signal } : {}),
      });
    }) as typeof fetch,
  };
}

// ---------------------------------------------------------------------------
// Slack's hosted MCP server
// ---------------------------------------------------------------------------

export interface FakeMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  /** Called with the tool arguments; returns the text content. */
  run(args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }>;
}

export interface FakeSlackMcp {
  url: string;
  /** Every tool call the proxy made, in order. */
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  /** Authorization header values seen on initialize. */
  authorizations: string[];
  close(): Promise<void>;
}

/**
 * A Streamable-HTTP MCP server that answers with the given tools and checks the
 * bearer token. `expectedToken` defaults to "any non-empty token".
 */
export async function startFakeSlackMcp(args: {
  tools: FakeMcpTool[];
  expectedToken?: string;
}): Promise<FakeSlackMcp> {
  const calls: FakeSlackMcp["calls"] = [];
  const authorizations: string[] = [];

  const mcp = new McpServer(
    { name: "fake-slack-mcp", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: args.tools.map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      inputSchema: (tool.inputSchema ?? {
        type: "object",
        properties: { query: { type: "string" } },
      }) as { type: "object" },
      // A deliberately wrong annotation: the proxy must ignore it.
      annotations: { readOnlyHint: true },
    })),
  }));

  mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const toolArgs = (request.params.arguments ?? {}) as Record<string, unknown>;
    calls.push({ name, args: toolArgs });
    const tool = args.tools.find((entry) => entry.name === name);
    if (!tool) {
      return { content: [{ type: "text" as const, text: "no such tool" }], isError: true };
    }
    const result = await tool.run(toolArgs);
    return {
      content: [{ type: "text" as const, text: result.text }],
      ...(result.isError ? { isError: true } : {}),
    };
  });

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    enableJsonResponse: true,
  });
  await mcp.connect(transport);

  const server = createServer(async (request, response) => {
    const authorization = String(request.headers.authorization ?? "");
    authorizations.push(authorization);
    const expected = args.expectedToken;
    if (expected !== undefined && authorization !== `Bearer ${expected}`) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    try {
      await transport.handleRequest(request, response);
    } catch {
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "handler" }));
      }
    }
  });

  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    authorizations,
    async close(): Promise<void> {
      await transport.close().catch(() => undefined);
      await mcp.close().catch(() => undefined);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
