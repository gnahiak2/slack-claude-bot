import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  ConnectorError,
  ConnectorStore,
  MAX_CONNECTORS_PER_USER,
  RESERVED_CONNECTOR_NAMES,
  classifyIpLiteral,
  validateConnectorHeader,
  validateConnectorUrl,
  validateConnectorUrlWithDns,
  type DnsLookup,
} from "../src/connectors.ts";
import { sealV1 } from "../src/crypto.ts";
import { parseKeysFile, type KeyRing } from "../src/keys.ts";
import { hexKey } from "./helpers.ts";

function ringOf(...ids: string[]): KeyRing {
  return parseKeysFile(
    ids.map((id) => `${id}:${hexKey(Number(id.replace(/\D/g, "")))}`).join("\n"),
  );
}

async function tempFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "scb-connectors-"));
  return path.join(dir, "connectors.json");
}

const PUBLIC_DNS: DnsLookup = async () => [{ address: "93.184.216.34", family: 4 }];

interface StoredShape {
  id: string;
  name: string;
  transport: string;
  sealedUrl: string;
  sealedHeaders?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface FileShape {
  version: number;
  users: Record<string, Record<string, StoredShape>>;
}

async function readStored(file: string): Promise<FileShape> {
  return JSON.parse(await fs.readFile(file, "utf8")) as FileShape;
}

async function writeStored(file: string, data: unknown): Promise<void> {
  await fs.writeFile(file, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function corrupt(sealed: string): string {
  const record = JSON.parse(sealed) as Record<string, string>;
  const ct = Buffer.from(record.ct ?? "", "base64");
  ct.writeUInt8((ct.readUInt8(0) ?? 0) ^ 0xff, 0);
  return JSON.stringify({ ...record, ct: ct.toString("base64") });
}

test("ConnectorStore: add/list/toMcpServers encrypts URL and header at rest", async () => {
  const file = await tempFile();
  const ring = ringOf("k1");
  const store = new ConnectorStore(file, ring, {
    lookup: PUBLIC_DNS,
    now: () => Date.parse("2026-12-15T12:00:00.000Z"),
  });
  await store.init();

  const url = "https://mcp.example.com/secret-path?token=URL_SECRET_123";
  const header = { name: "Authorization", value: "Bearer HEADER_SECRET_456" };
  const added = await store.add("U1", {
    name: "my-tools",
    transport: "http",
    url,
    authHeader: header,
  });
  assert.equal(added.name, "my-tools");
  assert.equal(added.readable, true);
  assert.equal(added.url, "https://mcp.example.com/[redacted]");
  assert.deepEqual(added.authHeader, { name: "Authorization", maskedValue: "[redacted]" });
  assert.equal(added.enabled, true);
  assert.ok(added.id.length > 0);

  const raw = await fs.readFile(file, "utf8");
  assert.ok(!raw.includes("URL_SECRET_123"));
  assert.ok(!raw.includes("HEADER_SECRET_456"));
  assert.ok(!raw.includes("secret-path"));
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);

  const listed = await store.list("U1");
  assert.equal(listed.length, 1);
  const listJson = JSON.stringify(listed);
  assert.ok(!listJson.includes("URL_SECRET_123"));
  assert.ok(!listJson.includes("HEADER_SECRET_456"));
  assert.ok(!listJson.includes("secret-path"));

  const servers = await store.toMcpServers("U1");
  assert.deepEqual(servers, {
    "my-tools": {
      type: "http",
      url,
      headers: { Authorization: header.value },
    },
  });

  // Reload from disk, then add an SSE connector without a header.
  const reader = new ConnectorStore(file, ring, { lookup: PUBLIC_DNS });
  await reader.init();
  assert.deepEqual(await reader.toMcpServers("U1"), servers);
  const sse = await reader.add("U1", {
    name: "events",
    transport: "sse",
    url: "https://events.example.com/sse",
  });
  assert.equal(sse.authHeader, null);
  assert.deepEqual((await reader.toMcpServers("U1")).events, {
    type: "sse",
    url: "https://events.example.com/sse",
  });
});

test("ConnectorStore: disabled connectors are skipped, update works, remove frees a slot", async () => {
  const file = await tempFile();
  const store = new ConnectorStore(file, ringOf("k1"), { lookup: PUBLIC_DNS });
  await store.init();

  const added = await store.add("U1", {
    name: "tools",
    transport: "http",
    url: "https://mcp.example.com/a",
    authHeader: { name: "X-Api-Key", value: "one" },
  });
  assert.equal((await store.setEnabled("U1", added.id, false)).enabled, false);
  assert.deepEqual(await store.toMcpServers("U1"), {});

  const updated = await store.update("U1", added.id, {
    name: "renamed",
    transport: "sse",
    url: "https://mcp2.example.com/b",
    authHeader: null,
    enabled: true,
  });
  assert.equal(updated.name, "renamed");
  assert.equal(updated.transport, "sse");
  assert.equal(updated.url, "https://mcp2.example.com/[redacted]");
  assert.equal(updated.authHeader, null);
  assert.deepEqual(await store.toMcpServers("U1"), {
    renamed: { type: "sse", url: "https://mcp2.example.com/b" },
  });

  assert.equal(await store.remove("U1", added.id), true);
  assert.equal(await store.remove("U1", added.id), false);
  assert.deepEqual(await store.list("U1"), []);
  await assert.rejects(
    () => store.update("U1", added.id, { enabled: true }),
    (err: ConnectorError) => err instanceof ConnectorError && err.code === "not-found",
  );
});

test("ConnectorStore: names are safe slugs, unique per user, reserved, and capped at 10", async () => {
  const file = await tempFile();
  const store = new ConnectorStore(file, ringOf("k1"), { lookup: PUBLIC_DNS });
  await store.init();

  assert.ok(RESERVED_CONNECTOR_NAMES.has("slack"));
  await assert.rejects(
    () => store.add("U1", { name: "slack", transport: "http", url: "https://a.example.com/" }),
    (err: ConnectorError) => err instanceof ConnectorError && err.code === "reserved-name",
  );
  for (const bad of ["Upper", "has space", "has_underscore", "-leading", "a/b", "", "x".repeat(33)]) {
    await assert.rejects(
      () => store.add("U1", { name: bad, transport: "http", url: "https://a.example.com/" }),
      (err: ConnectorError) => err instanceof ConnectorError && err.code === "invalid-name",
    );
  }
  await assert.rejects(
    () => store.add("U1", { name: "x", transport: "stdio" as never, url: "https://a.example.com/" }),
    (err: ConnectorError) => err instanceof ConnectorError && err.code === "invalid-transport",
  );

  await store.add("U1", { name: "same", transport: "http", url: "https://a.example.com/" });
  await assert.rejects(
    () => store.add("U1", { name: "same", transport: "http", url: "https://b.example.com/" }),
    (err: ConnectorError) => err instanceof ConnectorError && err.code === "duplicate-name",
  );
  // Same slug is allowed for a different user.
  await store.add("U2", { name: "same", transport: "http", url: "https://a.example.com/" });

  for (let i = 2; i <= MAX_CONNECTORS_PER_USER; i += 1) {
    await store.add("U1", {
      name: `server-${i}`,
      transport: "http",
      url: "https://a.example.com/",
    });
  }
  assert.equal((await store.list("U1")).length, MAX_CONNECTORS_PER_USER);
  await assert.rejects(
    () =>
      store.add("U1", {
        name: "one-too-many",
        transport: "http",
        url: "https://a.example.com/",
      }),
    (err: ConnectorError) => err instanceof ConnectorError && err.code === "limit-reached",
  );

  const first = (await store.list("U1"))[0]!;
  await store.remove("U1", first.id);
  await store.add("U1", { name: "fits-now", transport: "http", url: "https://a.example.com/" });
  assert.equal((await store.list("U1")).length, MAX_CONNECTORS_PER_USER);
});

test("ConnectorStore: header validation rejects CRLF and malformed headers", () => {
  assert.deepEqual(validateConnectorHeader({ name: "Authorization", value: "Bearer abc.def" }), {
    name: "Authorization",
    value: "Bearer abc.def",
  });
  assert.deepEqual(validateConnectorHeader({ name: "X-Token", value: "a b" }), {
    name: "X-Token",
    value: "a b",
  });

  const badHeaders: unknown[] = [
    { name: "Authorization", value: "Bearer x\r\nX-Injected: yes" },
    { name: "Authorization\r\nX: y", value: "Bearer x" },
    { name: "Authorization", value: "Bearer x\nnext" },
    { name: "Authorization", value: "Bearer x\0y" },
    { name: "Bad Name", value: "x" },
    { name: "Bad:Name", value: "x" },
    { name: "", value: "x" },
    { name: "X", value: "" },
    { name: "X", value: "a".repeat(5000) },
    null,
  ];
  for (const header of badHeaders) {
    assert.throws(
      () => validateConnectorHeader(header),
      (err: unknown) => err instanceof ConnectorError && err.code === "invalid-header",
    );
  }
});

test("ConnectorStore: invalid header is refused before anything is written", async () => {
  const file = await tempFile();
  const store = new ConnectorStore(file, ringOf("k1"), { lookup: PUBLIC_DNS });
  await store.init();
  await assert.rejects(
    () =>
      store.add("U1", {
        name: "bad",
        transport: "http",
        url: "https://mcp.example.com/",
        authHeader: { name: "Authorization", value: "Bearer x\r\nX: 1" },
      }),
    /control characters or line breaks/,
  );
  assert.deepEqual(await store.list("U1"), []);
});

test("URL policy: HTTPS only, no credentials, no local/internal names", () => {
  const ok = [
    "https://mcp.example.com/mcp",
    "https://8.8.8.8/mcp",
    "https://[2606:4700:4700::1111]/mcp",
  ];
  for (const url of ok) {
    const checked = validateConnectorUrl(url);
    assert.equal(checked.ok, true, url);
  }

  for (const url of [
    "http://mcp.example.com/",
    "ws://mcp.example.com/",
    "ftp://mcp.example.com/",
    "file:///etc/passwd",
    "not a url",
    "",
    "https://user:pass@mcp.example.com/",
    "https://user@mcp.example.com/",
    "https://@mcp.example.com/",
    "https://mcp.example.com/has space",
    "https://mcp.example.com/\n",
    "https://mcp.example.com\\@127.0.0.1/",
  ]) {
    assert.equal(validateConnectorUrl(url).ok, false, url);
  }

  for (const url of [
    "https://localhost/",
    "https://LOCALHOST./",
    "https://api.localhost/",
    "https://printer.local/",
    "https://metadata.google.internal/",
    "https://service.internal/",
    "https://metadata/",
    "https://instance-data/",
    "https://intranet/",
  ]) {
    const result = validateConnectorUrl(url);
    assert.equal(result.ok, false, url);
    assert.equal(result.ok === false ? result.code : "", "blocked-address", url);
  }
});

test("URL policy: blocks every non-public IPv4 family and alternative spelling", () => {
  const blocked = [
    "0.0.0.0",
    "0.1.2.3",
    "10.0.0.1",
    "10.255.255.255",
    "100.64.0.1",
    "100.100.100.200",
    "100.127.255.254",
    "127.0.0.1",
    "127.255.255.255",
    "169.254.0.1",
    "169.254.169.254",
    "169.254.170.2",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.1",
    "192.0.0.192",
    "192.0.2.1",
    "192.88.99.1",
    "192.168.0.1",
    "192.168.255.255",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.1",
    "255.255.255.255",
  ];
  for (const ip of blocked) {
    const result = validateConnectorUrl(`https://${ip}/mcp`);
    assert.equal(result.ok, false, ip);
    assert.equal(result.ok === false ? result.code : "", "blocked-address", ip);
  }

  // Public neighbours are allowed.
  for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.15.255.255", "172.32.0.1"]) {
    assert.equal(validateConnectorUrl(`https://${ip}/`).ok, true, ip);
  }

  // Alternative IPv4 spellings (normalized by URL or by parseIpv4).
  for (const host of [
    "127.1",
    "127.0.1",
    "2130706433",
    "0x7f000001",
    "0177.0.0.1",
    "0",
    "017700000001",
    "0x7f.0.0.1",
    "169.254.43518",
  ]) {
    const result = validateConnectorUrl(`https://${host}/`);
    assert.equal(result.ok, false, host);
  }
  assert.equal(classifyIpLiteral("0177.0.0.1")?.public, false);
  assert.equal(classifyIpLiteral("0x7f000001")?.public, false);
  assert.equal(classifyIpLiteral("2130706433")?.public, false);
  assert.equal(classifyIpLiteral("127.1")?.public, false);
  assert.equal(classifyIpLiteral("8.8.8.8")?.public, true);
});

test("URL policy: blocks every non-public IPv6 family", () => {
  const blocked = [
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:0:127.0.0.1",
    "::127.0.0.1",
    "64:ff9b::7f00:1",
    "64:ff9b:1::1",
    "100::1",
    "2001::1",
    "2001:2::1",
    "2001:10::1",
    "2001:20::1",
    "2001:db8::1",
    "2002:7f00:1::1",
    "3fff::1",
    "5f00::1",
    "fc00::1",
    "fd00:ec2::254",
    "fe80::1",
    "fec0::1",
    "ff02::1",
    "4000::1",
  ];
  for (const ip of blocked) {
    const result = validateConnectorUrl(`https://[${ip}]/mcp`);
    assert.equal(result.ok, false, ip);
  }
  for (const ip of ["2606:4700:4700::1111", "2001:4860:4860::8888", "2404:6800:4003::1"]) {
    assert.equal(validateConnectorUrl(`https://[${ip}]/`).ok, true, ip);
  }
  // Scoped IPv6 is rejected/blocked.
  assert.equal(classifyIpLiteral("fe80::1%eth0")?.public, false);
  const scoped = validateConnectorUrl("https://[fe80::1%25eth0]/");
  assert.equal(scoped.ok, false);
});

test("DNS check: injected lookup, public-only results, errors, no lookup for literals", async () => {
  let calls = 0;
  const lookup: DnsLookup = async (host, options) => {
    calls += 1;
    assert.equal(host, "mcp.example.com");
    assert.equal(options.all, true);
    return [{ address: "93.184.216.34", family: 4 }];
  };
  const good = await validateConnectorUrlWithDns("https://mcp.example.com/mcp", lookup);
  assert.deepEqual(good, {
    ok: true,
    url: "https://mcp.example.com/mcp",
    hostname: "mcp.example.com",
  });
  assert.equal(calls, 1);

  // Literal hosts are checked without calling DNS.
  let literalCalls = 0;
  const literalLookup: DnsLookup = async () => {
    literalCalls += 1;
    return [{ address: "8.8.8.8" }];
  };
  assert.equal(
    (await validateConnectorUrlWithDns("https://8.8.8.8/", literalLookup)).ok,
    true,
  );
  assert.equal(
    (await validateConnectorUrlWithDns("https://127.0.0.1/", literalLookup)).ok,
    false,
  );
  assert.equal(literalCalls, 0);

  const privateCases: DnsLookup[] = [
    async () => [{ address: "127.0.0.1", family: 4 }],
    async () => [{ address: "10.1.2.3", family: 4 }],
    async () => [{ address: "169.254.169.254", family: 4 }],
    async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }],
    async () => [{ address: "::1", family: 6 }],
    async () => [{ address: "::ffff:127.0.0.1", family: 6 }],
    async () => [{ address: "fd00::1", family: 6 }],
    async () => [{ address: "not-an-ip", family: 4 }],
    async () => [],
    async () => {
      throw new Error("NXDOMAIN");
    },
  ];
  for (const badLookup of privateCases) {
    const result = await validateConnectorUrlWithDns("https://mcp.example.com/", badLookup);
    assert.equal(result.ok, false);
  }

  // Store refuses a connector when DNS resolves privately.
  const file = await tempFile();
  let storeCalls = 0;
  const store = new ConnectorStore(file, ringOf("k1"), {
    lookup: async () => {
      storeCalls += 1;
      return [{ address: "10.0.0.7", family: 4 }];
    },
  });
  await store.init();
  await assert.rejects(
    () => store.add("U1", { name: "internal", transport: "http", url: "https://mcp.example.com/" }),
    (err: ConnectorError) => err instanceof ConnectorError && err.code === "blocked-address",
  );
  assert.equal(storeCalls, 1);
  assert.deepEqual(await store.list("U1"), []);
});

test("ConnectorStore: tampered or swapped records are isolated from good ones", async () => {
  const file = await tempFile();
  const ring = ringOf("k1");
  const logs: string[] = [];
  const store = new ConnectorStore(file, ring, { lookup: PUBLIC_DNS });
  await store.init();

  const first = await store.add("U1", {
    name: "first",
    transport: "http",
    url: "https://mcp.example.com/first",
    authHeader: { name: "Authorization", value: "Bearer FIRST_SECRET" },
  });
  const second = await store.add("U1", {
    name: "second",
    transport: "http",
    url: "https://mcp.example.com/second",
    authHeader: { name: "Authorization", value: "Bearer SECOND_SECRET" },
  });
  await store.add("U1", {
    name: "good",
    transport: "sse",
    url: "https://good.example.com/sse",
    authHeader: { name: "X-Good", value: "GOOD_SECRET" },
  });
  await store.add("U2", {
    name: "other",
    transport: "http",
    url: "https://other.example.com/other",
    authHeader: { name: "Authorization", value: "Bearer OTHER_SECRET" },
  });

  const data = await readStored(file);
  const u1 = data.users.U1!;
  const u2 = data.users.U2!;
  const firstRec = u1[first.id]!;
  const secondRec = u1[second.id]!;
  const otherRec = Object.values(u2)[0]!;
  assert.ok(firstRec && secondRec && otherRec);

  // Tamper first's URL ciphertext.
  firstRec.sealedUrl = corrupt(firstRec.sealedUrl);
  // Swap second's header seal with first's header (same user, different connector id).
  secondRec.sealedHeaders = firstRec.sealedHeaders;
  // Add a fourth record whose URL was sealed for U2.
  u1.swapped = {
    ...secondRec,
    id: "swapped",
    name: "swapped",
    sealedUrl: otherRec.sealedUrl,
    ...(secondRec.sealedHeaders ? { sealedHeaders: secondRec.sealedHeaders } : {}),
  };
  // Legacy v1 record is refused too.
  u1.legacy = {
    ...secondRec,
    id: "legacy",
    name: "legacy",
    sealedUrl: sealV1(Buffer.from(hexKey(99), "hex"), "https://legacy.example.com/"),
    ...(secondRec.sealedHeaders ? { sealedHeaders: secondRec.sealedHeaders } : {}),
  };
  await writeStored(file, data);

  const reader = new ConnectorStore(file, ring, {
    lookup: PUBLIC_DNS,
    log: (line) => logs.push(line),
  });
  await reader.init();

  const listed = await reader.list("U1");
  const byName = new Map(listed.map((entry) => [entry.name, entry]));
  assert.equal(byName.get("first")?.readable, false);
  assert.equal(byName.get("first")?.url, "[unreadable]");
  assert.equal(byName.get("second")?.readable, false);
  assert.equal(byName.get("swapped")?.readable, false);
  assert.equal(byName.get("legacy")?.readable, false);
  assert.equal(byName.get("good")?.readable, true);
  assert.equal(byName.get("good")?.url, "https://good.example.com/[redacted]");
  assert.ok(logs.every((line) => !line.includes("SECRET")));

  // Only the good connector reaches the SDK config; bad records do not throw.
  const servers = await reader.toMcpServers("U1");
  assert.deepEqual(servers, {
    good: {
      type: "sse",
      url: "https://good.example.com/sse",
      headers: { "X-Good": "GOOD_SECRET" },
    },
  });

  // U2's connector still decrypts for U2 (only U1's copied record failed).
  assert.deepEqual(await reader.toMcpServers("U2"), {
    other: {
      type: "http",
      url: "https://other.example.com/other",
      headers: { Authorization: "Bearer OTHER_SECRET" },
    },
  });
});

test("ConnectorStore: malformed file records are dropped without breaking the rest", async () => {
  const file = await tempFile();
  const ring = ringOf("k1");
  const seed = new ConnectorStore(file, ring, { lookup: PUBLIC_DNS });
  await seed.init();
  await seed.add("U1", { name: "valid", transport: "http", url: "https://mcp.example.com/" });

  const data = await readStored(file);
  data.users.U1!.broken = {
    id: "wrong-id",
    name: "broken",
    transport: "http",
    sealedUrl: "x",
    enabled: true,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  };
  data.users.U1!.reserved = {
    ...data.users.U1!.valid!,
    id: "reserved",
    name: "slack",
  };
  await writeStored(file, data);

  const reader = new ConnectorStore(file, ring, { lookup: PUBLIC_DNS });
  await reader.init();
  const names = (await reader.list("U1")).map((entry) => entry.name);
  assert.deepEqual(names, ["valid"]);
});

test("ConnectorStore: concurrent adds are serialized and survive reload", async () => {
  const file = await tempFile();
  const store = new ConnectorStore(file, ringOf("k1"), { lookup: PUBLIC_DNS });
  await store.init();

  await Promise.all(
    ["a", "b", "c", "d", "e"].map((name) =>
      store.add("U1", {
        name,
        transport: "http",
        url: `https://${name}.example.com/mcp`,
      }),
    ),
  );
  const reloaded = new ConnectorStore(file, ringOf("k1"), { lookup: PUBLIC_DNS });
  await reloaded.init();
  const listed = await reloaded.list("U1");
  assert.deepEqual(
    listed.map((entry) => entry.name),
    ["a", "b", "c", "d", "e"],
  );
  assert.equal(Object.keys(await reloaded.toMcpServers("U1")).length, 5);
});

test("ConnectorStore: unsafe user ids are refused everywhere", async () => {
  const store = new ConnectorStore(await tempFile(), ringOf("k1"), { lookup: PUBLIC_DNS });
  await store.init();
  for (const fn of [
    () => store.list("../u"),
    () => store.add("../u", { name: "x", transport: "http", url: "https://a.example.com/" }),
    () => store.update("../u", "id", { enabled: false }),
    () => store.remove("../u", "id"),
    () => store.toMcpServers("../u"),
  ]) {
    await assert.rejects(fn, /Invalid Slack user id/);
  }
});
