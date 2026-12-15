// Container test: the per-user Slack token never reaches the agent.
//
// Builds the real Slack MCP proxy (dist/slackMcpProxy.js) for a fake Slack
// token, proves the token is only ever an Authorization header inside the bot
// process, and then runs a probe as the agent's own uid that looks for the token
// in its environment, arguments and files.
//
// The token is a fixed, obviously fake string; it is not a Slack token shape.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";

const { prepareRuntimeDirs, ensureAgentDirs } = await import("/app/dist/privileges.js");
const { createSlackMcpProxy } = await import("/app/dist/slackMcpProxy.js");

// The MCP SDK is an application dependency of the bot; load it from there.
const sdkServer = await import(
  "/app/node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js"
);
const streamable = await import(
  "/app/node_modules/@modelcontextprotocol/sdk/dist/esm/server/streamableHttp.js"
);
const types = await import("/app/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js");
const clientIndex = await import(
  "/app/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js"
);
const inMemory = await import("/app/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js");

const TOKEN = "fake-slack-user-token-container-test-9f2";
const USER = "UCONTAINER";
const UID = 20042;
const WS = "/app/workspaces";
const STATE = "/app/agent-state";
const DATA = "/app/data";

const results = [];
function check(name, ok, detail = "") {
  results.push(Boolean(ok));
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

// --- a local stand-in for mcp.slack.com ------------------------------------
const seenAuth = [];
const mcp = new sdkServer.Server(
  { name: "fake-slack", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
mcp.setRequestHandler(types.ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "slack_search_public",
      description: "Search public channels",
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
    },
  ],
}));
mcp.setRequestHandler(types.CallToolRequestSchema, async () => ({
  content: [{ type: "text", text: "a public search result" }],
}));
const transport = new streamable.StreamableHTTPServerTransport({
  sessionIdGenerator: () => randomUUID(),
  enableJsonResponse: true,
});
await mcp.connect(transport);
const httpServer = createServer(async (req, res) => {
  seenAuth.push(String(req.headers.authorization ?? ""));
  if (String(req.headers.authorization ?? "") !== `Bearer ${TOKEN}`) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  try {
    await transport.handleRequest(req, res);
  } catch {
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "handler" }));
    }
  }
});
await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
const port = httpServer.address().port;

// --- the agent's own directories -------------------------------------------
await prepareRuntimeDirs({ dataDir: DATA, workspacesDir: WS, log: () => undefined });
const agent = await ensureAgentDirs({
  slackUserId: USER,
  uid: UID,
  workspaceDir: path.join(WS, USER),
  log: () => undefined,
});

// --- the proxy, exactly as a run builds it ---------------------------------
const bundle = {
  accessToken: TOKEN,
  refreshToken: null,
  expiresAt: null,
  scopes: ["search:read.public"],
  userId: USER,
  teamId: "TCONTAINER",
  enterpriseId: null,
  appId: "ACONTAINER",
  connectedAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const proxy = await createSlackMcpProxy({
  client: {
    chat: {
      postMessage: async () => ({ ok: true, ts: "1.000100" }),
      update: async () => ({ ok: true }),
    },
  },
  approvals: {
    create: () => ({
      id: "container-approval",
      outcome: Promise.resolve({ status: "denied", by: "abort" }),
    }),
    decide: () => "denied",
  },
  tokens: { get: async () => bundle },
  userId: USER,
  channel: "DCONTAINER",
  threadTs: "1.0",
  inRequesterDm: true,
  signal: new AbortController().signal,
  facts: async () => "public",
  url: `http://127.0.0.1:${port}/mcp`,
});

const [clientSide, serverSide] = inMemory.InMemoryTransport.createLinkedPair();
await proxy.server.instance.connect(serverSide);
const client = new clientIndex.Client(
  { name: "container-test", version: "1" },
  { capabilities: {} },
);
await client.connect(clientSide);

const listed = await client.listTools();
check(
  "the proxy forwards Slack's tool list",
  listed.tools.length === 1,
  listed.tools.map((tool) => tool.name).join(","),
);

const called = await client.callTool({
  name: "slack_search_public",
  arguments: { query: "x" },
});
const text = (called.content ?? []).map((entry) => entry.text ?? "").join("\n");
check("the remote call used the token as a bearer header", seenAuth.includes(`Bearer ${TOKEN}`));
check("tool output never contains the token", !text.includes(TOKEN), text.slice(0, 60));

// --- the agent's view ------------------------------------------------------
// A probe as the agent uid: environment, arguments, its own files, and whether
// it can read the bot's data directory.
const probe = spawnSync(
  "setpriv",
  [
    `--reuid=${UID}`,
    `--regid=${UID}`,
    "--clear-groups",
    "--inh-caps=-all",
    "--bounding-set=-all",
    "--no-new-privs",
    "--",
    process.execPath,
    "/test/mcp-agent-probe.mjs",
    path.join(WS, USER),
    path.join(STATE, String(UID)),
  ],
  {
    encoding: "utf8",
    cwd: path.join(WS, USER),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: agent.homeDir },
  },
);
let observation = { ok: false, error: probe.stderr };
try {
  observation = JSON.parse(probe.stdout.trim());
} catch {
  /* keep the failure marker */
}
check("the agent probe ran as the user's uid", observation.uid === UID, String(observation.uid));
const envEntries = Object.entries(observation.env ?? {});
check("the agent has a non-empty environment", envEntries.length > 0, String(envEntries.length));
for (const [name, value] of envEntries) {
  check(`agent env ${name} has no Slack token`, !String(value).includes(TOKEN));
}
check(
  "no agent environment variable is Slack or token shaped",
  !envEntries.some(([name]) => /SLACK|TOKEN/i.test(name)),
  envEntries.map(([name]) => name).join(","),
);
check(
  "the agent's arguments have no token",
  !(observation.argv ?? []).join(" ").includes(TOKEN),
);
check(
  "no file under the agent's directories has the token",
  (observation.hits ?? []).length === 0,
  JSON.stringify(observation.hits ?? []),
);
check("the agent cannot read the bot's data directory", observation.dataReadable === false);

// --- the bot's own stores and the agent's state ----------------------------
async function scanFor(root) {
  const hits = [];
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const content = await fs.readFile(full).catch(() => Buffer.alloc(0));
        if (content.includes(TOKEN)) hits.push(full);
      }
    }
  }
  await walk(root);
  return hits;
}
const dataHits = await scanFor(DATA);
check(
  "the bot's data directory never stores the Slack token in clear",
  dataHits.length === 0,
  dataHits.join(","),
);
const agentHits = await scanFor(path.join(STATE, String(UID)));
check("the agent's state directory has no token", agentHits.length === 0, agentHits.join(","));

const failed = results.filter((ok) => !ok).length;
console.log(`${results.length - failed}/${results.length} checks passed`);
await client.close().catch(() => undefined);
await proxy.close().catch(() => undefined);
await new Promise((resolve) => httpServer.close(resolve));
process.exit(failed === 0 ? 0 : 1);
