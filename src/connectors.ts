/**
 * Per-user remote MCP connectors: `data/connectors.json`.
 *
 * A connector is an HTTPS (or SSE-over-HTTPS) MCP server a Slack user added to
 * their own runs. No stdio connectors exist: a stdio entry would run a command
 * inside the agent's process tree, which this store never allows.
 *
 * Storage and encryption
 * ----------------------
 * URL and optional auth header are sealed separately with the same v2 AES-GCM
 * envelope as credentials, using scoped pseudo ids:
 *
 *     connector:<userId>:<connectorId>:url
 *     connector:<userId>:<connectorId>:headers
 *
 * The id is authenticated as AAD (`v2|<kid>|<id>`), so a sealed URL or header
 * cannot be opened as a credential/note/channel instruction, cannot be moved to
 * another user or connector, and cannot be swapped between the url and headers
 * fields. Legacy v1 envelopes have no AAD and are refused on read. All values
 * are validated before a mutation is applied; writes are serialized by a Mutex
 * and go through writeJsonAtomic (mode 0600).
 *
 * SSRF protection
 * ---------------
 * `validateConnectorUrl` rejects non-HTTPS schemes, credentials in URLs, and
 * literal host/IP addresses that are not globally public: localhost names,
 * private, loopback, link-local, cloud metadata, documentation, benchmarking,
 * multicast and reserved ranges, IPv6 ULA/link-local/multicast/documentation,
 * IPv4-mapped/compatible/NAT64/6to4/Teredo forms, and alternative IPv4
 * spellings (`127.1`, `2130706433`, `0x7f000001`, octal, ...).
 *
 * `validateConnectorUrlWithDns(raw, lookup)` additionally resolves hostnames
 * through the injected DNS lookup and rejects the target when any returned
 * address is non-public. DNS rebinding remains possible: the lookup is a
 * point-in-time check, and DNS can return a different address when Claude Code
 * actually connects later. Preventing rebinding needs connect-time IP pinning
 * or an egress firewall; this module can only reduce the window.
 */

import { randomUUID } from "node:crypto";
import { lookup as nodeDnsLookup } from "node:dns/promises";

import type {
  McpHttpServerConfig,
  McpSSEServerConfig,
} from "@anthropic-ai/claude-agent-sdk";

import { keyIdOf, openForUser, sealForUser } from "./crypto.js";
import type { KeyRing } from "./keys.js";
import {
  Mutex,
  isSafeSlackId,
  loadStoreData,
  readJsonFile,
  writeJsonAtomic,
  type RotationReport,
} from "./store.js";

export const MAX_CONNECTORS_PER_USER = 10;
export const MAX_CONNECTOR_URL_CHARS = 4096;
export const MAX_HEADER_NAME_CHARS = 128;
export const MAX_HEADER_VALUE_CHARS = 4096;

/** Names that would collide with built-in or in-process MCP servers. */
export const RESERVED_CONNECTOR_NAMES: ReadonlySet<string> = new Set([
  "slack",
  "claude",
  "anthropic",
  "mcp",
  "builtin",
  "system",
  "local",
]);

export type ConnectorTransport = "http" | "sse";

export interface ConnectorAuthHeader {
  name: string;
  value: string;
}

export interface ConnectorInput {
  /** Lowercase slug, unique per user: `^[a-z][a-z0-9-]{0,31}$`. */
  name: string;
  transport: ConnectorTransport;
  url: string;
  authHeader?: ConnectorAuthHeader | null;
  enabled?: boolean;
}

export interface ConnectorPatch {
  name?: string;
  transport?: ConnectorTransport;
  url?: string;
  authHeader?: ConnectorAuthHeader | null;
  enabled?: boolean;
}

/** What `list()` may reveal: metadata plus masked values, never secrets. */
export interface ConnectorSummary {
  id: string;
  name: string;
  transport: ConnectorTransport;
  /** Masked URL, e.g. `https://mcp.example.com/[redacted]`; never the path/query. */
  url: string;
  /** Header name with a masked value, or null when no auth header is set. */
  authHeader: { name: string; maskedValue: string } | null;
  enabled: boolean;
  /** False when the sealed fields cannot be opened (tampered, swapped, wrong key). */
  readable: boolean;
  createdAt: string;
  updatedAt: string;
}

export type RemoteMcpServerConfig = McpHttpServerConfig | McpSSEServerConfig;

export type ConnectorErrorCode =
  | "invalid-user"
  | "invalid-name"
  | "reserved-name"
  | "duplicate-name"
  | "invalid-transport"
  | "invalid-url"
  | "blocked-address"
  | "invalid-header"
  | "limit-reached"
  | "not-found"
  | "dns-failed";

/** A connector operation failed; `message` is safe to show in Slack. */
export class ConnectorError extends Error {
  constructor(
    readonly code: ConnectorErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}

export type IpFamily = 4 | 6;

export type IpClassification =
  | { public: true; family: IpFamily }
  | { public: false; family: IpFamily; reason: string };

export interface ConnectorUrlOk {
  ok: true;
  /** Normalized URL (WHATWG URL serialization). */
  url: string;
  /** Lowercase hostname without IPv6 brackets. */
  hostname: string;
}

export interface ConnectorUrlError {
  ok: false;
  code: ConnectorErrorCode;
  message: string;
}

export type ConnectorUrlResult = ConnectorUrlOk | ConnectorUrlError;

export interface DnsAddress {
  address: string;
  family?: number;
}

/** Injected DNS lookup (defaults to node:dns/promises `lookup(..., {all:true})`). */
export type DnsLookup = (
  hostname: string,
  options: { all: true },
) => Promise<DnsAddress[]>;

export interface DnsCheckResult {
  ok: boolean;
  addresses?: string[];
  code?: ConnectorErrorCode;
  message?: string;
}

interface StoredConnector {
  id: string;
  name: string;
  transport: ConnectorTransport;
  sealedUrl: string;
  sealedHeaders?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ConnectorsFile {
  version: 1;
  users: Record<string, Record<string, StoredConnector>>;
}

export interface ConnectorStoreOptions {
  /** Log sink; messages never contain URL paths, query strings or header values. */
  log?: (message: string) => void;
  /** Injectable clock in milliseconds since the epoch. */
  now?: () => number;
  /** Injectable DNS lookup; production defaults to node:dns/promises. */
  lookup?: DnsLookup;
}

/** Scoped pseudo id used to seal one connector field. */
export function connectorBinding(
  userId: string,
  connectorId: string,
  purpose: "url" | "headers",
): string {
  return `connector:${userId}:${connectorId}:${purpose}`;
}

const DEFAULT_LOOKUP: DnsLookup = async (hostname, options) => {
  const result = await nodeDnsLookup(hostname, options);
  return result as DnsAddress[];
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "unknown error";
}

function checkUserId(userId: string): void {
  if (!isSafeSlackId(userId)) {
    throw new ConnectorError("invalid-user", "Invalid Slack user id.");
  }
}

const CONNECTOR_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const CONNECTOR_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE_FORBIDDEN = /[\u0000-\u001f\u007f]/;

/** Validate and normalize a connector name; throws ConnectorError on failure. */
export function validateConnectorName(raw: string): string {
  if (typeof raw !== "string") {
    throw new ConnectorError(
      "invalid-name",
      "Connector name must be a lowercase slug (letters, digits, hyphens; max 32 chars).",
    );
  }
  const name = raw.trim();
  if (!CONNECTOR_NAME_PATTERN.test(name)) {
    throw new ConnectorError(
      "invalid-name",
      "Connector name must be a lowercase slug: start with a letter, then letters, digits or hyphens, at most 32 characters.",
    );
  }
  if (RESERVED_CONNECTOR_NAMES.has(name)) {
    throw new ConnectorError(
      "reserved-name",
      `The connector name "${name}" is reserved; choose another name.`,
    );
  }
  return name;
}

/** Validate one auth header against header-name grammar and CRLF injection. */
export function validateConnectorHeader(raw: unknown): ConnectorAuthHeader {
  if (typeof raw !== "object" || raw === null) {
    throw new ConnectorError("invalid-header", "The auth header must have a name and value.");
  }
  const record = raw as Record<string, unknown>;
  const name = record.name;
  const value = record.value;
  if (typeof name !== "string" || name.length === 0) {
    throw new ConnectorError("invalid-header", "The auth header needs a name.");
  }
  if (name.length > MAX_HEADER_NAME_CHARS || !HEADER_NAME_PATTERN.test(name)) {
    throw new ConnectorError(
      "invalid-header",
      "That auth header name is not valid (letters, digits and HTTP token punctuation only, no spaces or colons).",
    );
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new ConnectorError("invalid-header", "The auth header needs a non-empty value.");
  }
  if (value.length > MAX_HEADER_VALUE_CHARS) {
    throw new ConnectorError(
      "invalid-header",
      `The auth header value is too long (max ${MAX_HEADER_VALUE_CHARS} characters).`,
    );
  }
  if (HEADER_VALUE_FORBIDDEN.test(value)) {
    throw new ConnectorError(
      "invalid-header",
      "The auth header value cannot contain control characters or line breaks.",
    );
  }
  return { name, value };
}

function checkTransport(value: unknown): ConnectorTransport {
  if (value !== "http" && value !== "sse") {
    throw new ConnectorError(
      "invalid-transport",
      'Connector transport must be "http" or "sse" (stdio servers are not allowed).',
    );
  }
  return value;
}

// ---------------------------------------------------------------------------
// IP literal classification
// ---------------------------------------------------------------------------

/**
 * Parse an IPv4 address, including alternative WHATWG spellings: 1-4 parts,
 * decimal, octal (`0177.0.0.1`), hex (`0x7f000001`) and single integers
 * (`2130706433`). Returns an unsigned 32-bit integer, or null when not IPv4.
 */
export function parseIpv4(value: string): number | null {
  const text = value.endsWith(".") ? value.slice(0, -1) : value;
  if (text.length === 0) return null;
  const parts = text.split(".");
  if (parts.length === 0 || parts.length > 4) return null;

  const numbers: number[] = [];
  for (const part of parts) {
    if (part.length === 0) return null;
    let n: number;
    if (/^0x[0-9a-fA-F]+$/.test(part)) {
      n = Number.parseInt(part.slice(2), 16);
    } else if (/^0[0-7]+$/.test(part)) {
      n = Number.parseInt(part, 8);
    } else if (/^[0-9]+$/.test(part)) {
      n = Number.parseInt(part, 10);
    } else {
      return null;
    }
    if (!Number.isSafeInteger(n) || n < 0) return null;
    numbers.push(n);
  }

  for (let i = 0; i < numbers.length - 1; i += 1) {
    if ((numbers[i] ?? 0) > 255) return null;
  }
  const last = numbers[numbers.length - 1] ?? 0;
  const remainingBits = 8 * (5 - numbers.length);
  const maxLast = remainingBits >= 32 ? 0xffffffff : 2 ** remainingBits - 1;
  if (last > maxLast) return null;

  let result = 0;
  for (let i = 0; i < numbers.length - 1; i += 1) {
    result = result * 256 + (numbers[i] ?? 0);
  }
  result = result * 2 ** remainingBits + last;
  return result >>> 0;
}

/** Parse an IPv6 address into 8 16-bit groups, or null when invalid. */
export function parseIpv6(value: string): number[] | null {
  let text = value;
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  if (!text.includes(":") || text.includes("%")) return null;
  text = text.toLowerCase();

  // Embedded IPv4 tail (e.g. ::ffff:127.0.0.1).
  const lastColon = text.lastIndexOf(":");
  const lastPart = text.slice(lastColon + 1);
  if (lastPart.includes(".")) {
    const v4 = parseIpv4(lastPart);
    if (v4 === null) return null;
    const high = ((v4 >>> 16) & 0xffff).toString(16);
    const low = (v4 & 0xffff).toString(16);
    text = `${text.slice(0, lastColon + 1)}${high}:${low}`;
  }

  const double = text.indexOf("::");
  if (double !== -1 && text.indexOf("::", double + 2) !== -1) return null;

  const parseGroups = (part: string): number[] | null => {
    if (part.length === 0) return [];
    const groups: number[] = [];
    for (const token of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      groups.push(Number.parseInt(token, 16));
    }
    return groups;
  };

  let groups: number[];
  if (double === -1) {
    const parsed = parseGroups(text);
    if (parsed === null || parsed.length !== 8) return null;
    groups = parsed;
  } else {
    const head = parseGroups(text.slice(0, double));
    const tail = parseGroups(text.slice(double + 2));
    if (head === null || tail === null) return null;
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
  }
  return groups;
}

function ipv4InRange(ip: number, base: string, bits: number): boolean {
  const network = parseIpv4(base);
  if (network === null) return false;
  if (bits === 0) return true;
  const mask = bits === 32 ? 0xffffffff : ((0xffffffff << (32 - bits)) >>> 0);
  return ((ip & mask) >>> 0) === ((network & mask) >>> 0);
}

const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [string, number, string]> = [
  ["0.0.0.0", 8, "unspecified/current-network address"],
  ["10.0.0.0", 8, "private address"],
  ["100.64.0.0", 10, "shared/CGNAT address space"],
  ["127.0.0.0", 8, "loopback address"],
  ["169.254.0.0", 16, "link-local/metadata address"],
  ["172.16.0.0", 12, "private address"],
  ["192.0.0.0", 24, "IETF protocol assignment"],
  ["192.0.2.0", 24, "documentation address"],
  ["192.88.99.0", 24, "6to4 relay address"],
  ["192.168.0.0", 16, "private address"],
  ["198.18.0.0", 15, "benchmarking address"],
  ["198.51.100.0", 24, "documentation address"],
  ["203.0.113.0", 24, "documentation address"],
  ["224.0.0.0", 4, "multicast address"],
  ["240.0.0.0", 4, "reserved/broadcast address"],
];

const METADATA_V4 = new Set([
  parseIpv4("169.254.169.254") ?? -1,
  parseIpv4("169.254.170.2") ?? -1,
  parseIpv4("100.100.100.200") ?? -1,
  parseIpv4("192.0.0.192") ?? -1,
]);

function classifyIpv4Number(ip: number): IpClassification {
  if (METADATA_V4.has(ip)) {
    return { public: false, family: 4, reason: "cloud metadata address" };
  }
  for (const [base, bits, reason] of BLOCKED_IPV4_RANGES) {
    if (ipv4InRange(ip, base, bits)) {
      return { public: false, family: 4, reason };
    }
  }
  return { public: true, family: 4 };
}

function classifyIpv6Groups(groups: number[]): IpClassification {
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;

  const blocked = (reason: string): IpClassification => ({ public: false, family: 6, reason });

  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) {
    return blocked("unspecified IPv6 address");
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) {
    return blocked("IPv6 loopback address");
  }
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    ((g4 === 0 && g5 === 0) || g4 === 0xffff)
  ) {
    return blocked("IPv4-compatible or IPv4-mapped IPv6 address");
  }
  if (g0 === 0x0064 && g1 === 0xff9b) return blocked("NAT64 IPv6 address");
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return blocked("discard-only IPv6 address");
  if (g0 === 0x2001 && g1 === 0x0000) return blocked("Teredo IPv6 address");
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0) return blocked("benchmarking IPv6 address");
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return blocked("ORCHID IPv6 address");
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return blocked("ORCHIDv2 IPv6 address");
  if (g0 === 0x2001 && g1 === 0x0db8) return blocked("documentation IPv6 address");
  if (g0 === 0x2002) return blocked("6to4 IPv6 address");
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return blocked("documentation IPv6 address");
  if (g0 === 0x5f00) return blocked("SRv6 IPv6 address");
  if ((g0 & 0xfe00) === 0xfc00) return blocked("unique-local IPv6 address");
  if ((g0 & 0xffc0) === 0xfe80) return blocked("IPv6 link-local address");
  if ((g0 & 0xffc0) === 0xfec0) return blocked("IPv6 site-local address");
  if ((g0 & 0xff00) === 0xff00) return blocked("IPv6 multicast address");
  if ((g0 & 0xe000) !== 0x2000) return blocked("non-global-unicast IPv6 address");

  return { public: true, family: 6 };
}

/**
 * Classify a literal IPv4/IPv6 address, including alternative IPv4 spellings
 * and bracketed/scoped IPv6 forms. Returns null when the text is not an IP.
 */
export function classifyIpLiteral(value: string): IpClassification | null {
  let text = value.trim();
  if (text.length === 0) return null;
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);

  if (text.includes("%")) {
    // A scoped IPv6 address (e.g. fe80::1%eth0) is never a public target.
    const withoutZone = text.slice(0, text.indexOf("%"));
    if (parseIpv6(withoutZone) !== null) {
      return { public: false, family: 6, reason: "scoped IPv6 address" };
    }
  }

  if (text.includes(":")) {
    const groups = parseIpv6(text);
    return groups === null ? null : classifyIpv6Groups(groups);
  }

  const ipv4 = parseIpv4(text);
  return ipv4 === null ? null : classifyIpv4Number(ipv4);
}

function isBlockedHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/\.$/, "");
  if (host.length === 0) return true;
  if (host === "localhost") return true;
  if (host.endsWith(".localhost")) return true;
  if (host.endsWith(".local") || host.endsWith(".localdomain")) return true;
  if (host.endsWith(".internal") || host.endsWith(".home.arpa")) return true;
  if (host.endsWith(".lan") || host.endsWith(".intranet")) return true;
  if (host === "metadata" || host === "instance-data" || host === "metadata.goog") return true;
  // Single-label names are never public DNS names; reject unless already an IP.
  if (!host.includes(".")) return true;
  return false;
}

function normalizeHostname(raw: string): string {
  let host = raw.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  return host;
}

/**
 * Synchronous URL policy check: HTTPS only, no credentials in the URL, no
 * whitespace/control characters, and no localhost/private/link-local/metadata/
 * reserved literal address (including IPv6 and alternative IPv4 spellings).
 */
export function validateConnectorUrl(raw: string): ConnectorUrlResult {
  if (typeof raw !== "string" || raw.length === 0) {
    return { ok: false, code: "invalid-url", message: "A connector needs an HTTPS URL." };
  }
  if (raw.length > MAX_CONNECTOR_URL_CHARS) {
    return {
      ok: false,
      code: "invalid-url",
      message: `The connector URL is too long (max ${MAX_CONNECTOR_URL_CHARS} characters).`,
    };
  }
  if (/[\u0000-\u0020\u007f]/.test(raw)) {
    return {
      ok: false,
      code: "invalid-url",
      message: "The connector URL cannot contain whitespace or control characters.",
    };
  }
  if (raw.includes("\\")) {
    return {
      ok: false,
      code: "invalid-url",
      message: "The connector URL cannot contain backslashes.",
    };
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*@/.test(raw)) {
    return {
      ok: false,
      code: "invalid-url",
      message: "Put credentials in the auth header, not in the URL.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, code: "invalid-url", message: "That connector URL is not valid." };
  }
  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      code: "invalid-url",
      message: "Only HTTPS URLs are allowed for connectors.",
    };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return {
      ok: false,
      code: "invalid-url",
      message: "Put credentials in the auth header, not in the URL.",
    };
  }
  if (parsed.hostname.length === 0) {
    return { ok: false, code: "invalid-url", message: "The connector URL needs a host." };
  }
  if (parsed.hostname.includes("%")) {
    return {
      ok: false,
      code: "blocked-address",
      message: "Scoped or percent-encoded hosts are not allowed for connectors.",
    };
  }

  const hostname = normalizeHostname(parsed.hostname);
  const literal = classifyIpLiteral(hostname);
  if (literal !== null) {
    if (!literal.public) {
      return {
        ok: false,
        code: "blocked-address",
        message: `That address (${literal.reason}) is not a public internet address.`,
      };
    }
  } else if (hostname.includes(":")) {
    return { ok: false, code: "blocked-address", message: "That IPv6 address is not valid." };
  } else if (isBlockedHostname(hostname)) {
    return {
      ok: false,
      code: "blocked-address",
      message: "Localhost, private and internal hostnames are not allowed for connectors.",
    };
  }

  return { ok: true, url: parsed.toString(), hostname };
}

/**
 * Resolve a hostname through the injected DNS lookup and verify every returned
 * address is a public literal address. A literal IP hostname is checked without
 * calling DNS. DNS rebinding is not prevented by a point-in-time lookup.
 */
export async function resolveConnectorHost(
  hostname: string,
  lookup: DnsLookup,
): Promise<DnsCheckResult> {
  const host = normalizeHostname(hostname);
  const literal = classifyIpLiteral(host);
  if (literal !== null) {
    if (!literal.public) {
      return {
        ok: false,
        code: "blocked-address",
        message: `That address (${literal.reason}) is not a public internet address.`,
      };
    }
    return { ok: true, addresses: [host] };
  }
  if (host.includes(":") || isBlockedHostname(host)) {
    return {
      ok: false,
      code: "blocked-address",
      message: "Localhost, private and internal hostnames are not allowed for connectors.",
    };
  }

  let raw: DnsAddress[] | DnsAddress;
  try {
    raw = await lookup(host, { all: true });
  } catch {
    return {
      ok: false,
      code: "dns-failed",
      message: `Could not resolve the connector host "${host}".`,
    };
  }

  const entries = Array.isArray(raw) ? raw : [raw];
  if (entries.length === 0) {
    return {
      ok: false,
      code: "dns-failed",
      message: `The connector host "${host}" did not resolve to any address.`,
    };
  }

  const addresses: string[] = [];
  for (const entry of entries) {
    const address = typeof entry === "string" ? entry : entry?.address;
    if (typeof address !== "string" || address.length === 0) {
      return {
        ok: false,
        code: "dns-failed",
        message: `The connector host "${host}" resolved to an invalid address.`,
      };
    }
    const classification = classifyIpLiteral(address);
    if (classification === null) {
      return {
        ok: false,
        code: "dns-failed",
        message: `The connector host "${host}" resolved to an invalid address.`,
      };
    }
    if (!classification.public) {
      return {
        ok: false,
        code: "blocked-address",
        message: `The connector host "${host}" resolves to a non-public address (${classification.reason}).`,
      };
    }
    addresses.push(address);
  }
  return { ok: true, addresses };
}

/** Combine the synchronous URL policy check with the injected DNS resolver check. */
export async function validateConnectorUrlWithDns(
  raw: string,
  lookup: DnsLookup,
): Promise<ConnectorUrlResult> {
  const checked = validateConnectorUrl(raw);
  if (!checked.ok) return checked;
  const resolved = await resolveConnectorHost(checked.hostname, lookup);
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code ?? "dns-failed",
      message: resolved.message ?? "The connector host could not be verified.",
    };
  }
  return checked;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

function sanitizeStoredConnector(
  connectorId: string,
  raw: unknown,
): StoredConnector | null {
  if (!CONNECTOR_ID_PATTERN.test(connectorId)) return null;
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (record.id !== connectorId) return null;
  if (typeof record.name !== "string") return null;
  try {
    validateConnectorName(record.name);
  } catch {
    return null;
  }
  if (record.transport !== "http" && record.transport !== "sse") return null;
  if (typeof record.sealedUrl !== "string" || record.sealedUrl.length === 0) return null;
  if (
    record.sealedHeaders !== undefined &&
    (typeof record.sealedHeaders !== "string" || record.sealedHeaders.length === 0)
  ) {
    return null;
  }
  if (typeof record.enabled !== "boolean") return null;
  if (
    typeof record.createdAt !== "string" ||
    !Number.isFinite(Date.parse(record.createdAt)) ||
    typeof record.updatedAt !== "string" ||
    !Number.isFinite(Date.parse(record.updatedAt))
  ) {
    return null;
  }
  return {
    id: connectorId,
    name: record.name,
    transport: record.transport,
    sealedUrl: record.sealedUrl,
    ...(record.sealedHeaders !== undefined
      ? { sealedHeaders: record.sealedHeaders as string }
      : {}),
    enabled: record.enabled,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function maskUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}/[redacted]`;
  } catch {
    return "[redacted]";
  }
}

interface OpenedSecret {
  text: string;
  resealed?: string;
}

interface Rotation {
  userId: string;
  connectorId: string;
  field: "sealedUrl" | "sealedHeaders";
  sealed: string;
}

export class ConnectorStore {
  private readonly mutex = new Mutex();
  private users: Record<string, Record<string, StoredConnector>> = {};
  private readonly log: (message: string) => void;
  private readonly now: () => number;
  private readonly lookup: DnsLookup;

  constructor(
    private readonly filePath: string,
    private readonly ring: KeyRing,
    options: ConnectorStoreOptions = {},
  ) {
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? Date.now;
    this.lookup = options.lookup ?? DEFAULT_LOOKUP;
  }

  async init(): Promise<void> {
    const data = loadStoreData<ConnectorsFile>(
      this.filePath,
      await readJsonFile<ConnectorsFile>(this.filePath),
      { required: ["users"] },
    );
    const users: Record<string, Record<string, StoredConnector>> = {};

    {
      for (const [userId, rawRecords] of Object.entries(data.users ?? {})) {
        if (!isSafeSlackId(userId) || typeof rawRecords !== "object" || rawRecords === null) {
          this.log(`connectors: dropping malformed user bucket`);
          continue;
        }
        const kept: Record<string, StoredConnector> = {};
        const names = new Set<string>();
        let count = 0;
        for (const [connectorId, raw] of Object.entries(
          rawRecords as Record<string, unknown>,
        )) {
          if (count >= MAX_CONNECTORS_PER_USER) {
            this.log(`connectors: dropping extra connector beyond the per-user limit`);
            break;
          }
          const clean = sanitizeStoredConnector(connectorId, raw);
          if (clean === null) {
            this.log(`connectors: dropping malformed connector record for user=${userId}`);
            continue;
          }
          if (names.has(clean.name)) {
            this.log(`connectors: dropping duplicate connector name for user=${userId}`);
            continue;
          }
          names.add(clean.name);
          kept[connectorId] = clean;
          count += 1;
        }
        if (count > 0) users[userId] = kept;
      }
    }

    this.users = users;
  }

  /** List one user's connectors with masked URL/header values only. */
  async list(userId: string): Promise<ConnectorSummary[]> {
    checkUserId(userId);
    return this.mutex.run(async () => {
      const summaries: ConnectorSummary[] = [];
      const rotations: Rotation[] = [];
      const records = this.users[userId] ?? {};

      for (const record of Object.values(records)) {
        summaries.push(this.summarize(userId, record, rotations));
      }

      await this.persistRotations(rotations);
      summaries.sort((a, b) => a.name.localeCompare(b.name));
      return summaries;
    });
  }

  /** Add one validated remote MCP connector for this user. */
  async add(userId: string, input: ConnectorInput): Promise<ConnectorSummary> {
    checkUserId(userId);
    if (typeof input !== "object" || input === null) {
      throw new ConnectorError("invalid-url", "Invalid connector input.");
    }
    const name = validateConnectorName(input.name);
    const transport = checkTransport(input.transport);
    const urlCheck = await validateConnectorUrlWithDns(input.url, this.lookup);
    if (!urlCheck.ok) throw new ConnectorError(urlCheck.code, urlCheck.message);
    const enabled = input.enabled === undefined ? true : input.enabled;
    if (typeof enabled !== "boolean") {
      throw new ConnectorError("invalid-url", "Connector enabled must be true or false.");
    }
    const header =
      input.authHeader === undefined || input.authHeader === null
        ? null
        : validateConnectorHeader(input.authHeader);

    return this.mutex.run(async () => {
      const existing = this.users[userId] ?? {};
      if (Object.keys(existing).length >= MAX_CONNECTORS_PER_USER) {
        throw new ConnectorError(
          "limit-reached",
          `You can have at most ${MAX_CONNECTORS_PER_USER} connectors; remove one first.`,
        );
      }
      for (const record of Object.values(existing)) {
        if (record.name === name) {
          throw new ConnectorError(
            "duplicate-name",
            `You already have a connector named "${name}".`,
          );
        }
      }

      const id = randomUUID();
      const nowIso = new Date(this.now()).toISOString();
      const record: StoredConnector = {
        id,
        name,
        transport,
        sealedUrl: sealForUser(this.ring, connectorBinding(userId, id, "url"), urlCheck.url),
        ...(header
          ? {
              sealedHeaders: sealForUser(
                this.ring,
                connectorBinding(userId, id, "headers"),
                JSON.stringify(header),
              ),
            }
          : {}),
        enabled,
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      this.users = { ...this.users, [userId]: { ...existing, [id]: record } };
      await this.persist();
      return this.summarizeFromValues(record, urlCheck.url, header);
    });
  }

  /** Update selected fields on one connector. Omitted fields stay unchanged. */
  async update(
    userId: string,
    connectorId: string,
    patch: ConnectorPatch,
  ): Promise<ConnectorSummary> {
    checkUserId(userId);
    if (!CONNECTOR_ID_PATTERN.test(connectorId)) {
      throw new ConnectorError("not-found", "That connector does not exist.");
    }
    if (typeof patch !== "object" || patch === null) {
      throw new ConnectorError("invalid-url", "Invalid connector update.");
    }

    const nextName =
      patch.name === undefined ? undefined : validateConnectorName(patch.name);
    const nextTransport =
      patch.transport === undefined ? undefined : checkTransport(patch.transport);
    let nextUrl: string | undefined;
    if (patch.url !== undefined) {
      const checked = await validateConnectorUrlWithDns(patch.url, this.lookup);
      if (!checked.ok) throw new ConnectorError(checked.code, checked.message);
      nextUrl = checked.url;
    }
    let nextHeader: ConnectorAuthHeader | null | undefined;
    if (patch.authHeader !== undefined) {
      nextHeader =
        patch.authHeader === null ? null : validateConnectorHeader(patch.authHeader);
    }
    if (patch.enabled !== undefined && typeof patch.enabled !== "boolean") {
      throw new ConnectorError("invalid-url", "Connector enabled must be true or false.");
    }

    return this.mutex.run(async () => {
      const existing = this.users[userId] ?? {};
      const record = existing[connectorId];
      if (record === undefined) {
        throw new ConnectorError("not-found", "That connector does not exist.");
      }
      const name = nextName ?? record.name;
      if (name !== record.name) {
        for (const other of Object.values(existing)) {
          if (other.id !== connectorId && other.name === name) {
            throw new ConnectorError(
              "duplicate-name",
              `You already have a connector named "${name}".`,
            );
          }
        }
      }

      const next: StoredConnector = {
        ...record,
        name,
        transport: nextTransport ?? record.transport,
        ...(nextUrl !== undefined
          ? {
              sealedUrl: sealForUser(
                this.ring,
                connectorBinding(userId, connectorId, "url"),
                nextUrl,
              ),
            }
          : {}),
        ...(nextHeader !== undefined
          ? nextHeader === null
            ? {}
            : {
                sealedHeaders: sealForUser(
                  this.ring,
                  connectorBinding(userId, connectorId, "headers"),
                  JSON.stringify(nextHeader),
                ),
              }
          : {}),
        enabled: patch.enabled ?? record.enabled,
        updatedAt: new Date(this.now()).toISOString(),
      };
      if (nextHeader === null) delete next.sealedHeaders;

      this.users = {
        ...this.users,
        [userId]: { ...existing, [connectorId]: next },
      };
      await this.persist();
      return this.summarize(userId, next, []);
    });
  }

  async setEnabled(
    userId: string,
    connectorId: string,
    enabled: boolean,
  ): Promise<ConnectorSummary> {
    if (typeof enabled !== "boolean") {
      throw new ConnectorError("invalid-url", "Connector enabled must be true or false.");
    }
    return this.update(userId, connectorId, { enabled });
  }

  async remove(userId: string, connectorId: string): Promise<boolean> {
    checkUserId(userId);
    return this.mutex.run(async () => {
      const existing = this.users[userId];
      if (existing === undefined || existing[connectorId] === undefined) return false;
      const nextUser = { ...existing };
      delete nextUser[connectorId];
      const nextUsers = { ...this.users };
      if (Object.keys(nextUser).length > 0) nextUsers[userId] = nextUser;
      else delete nextUsers[userId];
      this.users = nextUsers;
      await this.persist();
      return true;
    });
  }

  /**
   * Decrypted SDK MCP config for one user's enabled connectors, keyed by server
   * name. A record that fails decryption or validation is logged and skipped so
   * one bad record cannot break the rest. Never returns stdio servers.
   */
  async toMcpServers(userId: string): Promise<Record<string, RemoteMcpServerConfig>> {
    checkUserId(userId);
    return this.mutex.run(async () => {
      const records = this.users[userId] ?? {};
      const servers: Record<string, RemoteMcpServerConfig> = {};
      const rotations: Rotation[] = [];

      for (const record of Object.values(records)) {
        if (!record.enabled) continue;
        const opened = this.openRecord(userId, record, rotations);
        if (opened === null) continue;

        let validName: string;
        try {
          validName = validateConnectorName(record.name);
        } catch {
          this.log(`connectors: skipping connector with invalid name for user=${userId}`);
          continue;
        }
        if (servers[validName] !== undefined) {
          this.log(`connectors: skipping duplicate connector name for user=${userId}`);
          continue;
        }

        const urlCheck = validateConnectorUrl(opened.url);
        if (!urlCheck.ok) {
          this.log(
            `connectors: skipping connector ${record.id} for user=${userId}: stored URL is not allowed (${urlCheck.code})`,
          );
          continue;
        }

        const config: RemoteMcpServerConfig = {
          type: record.transport,
          url: urlCheck.url,
          ...(opened.authHeader
            ? { headers: { [opened.authHeader.name]: opened.authHeader.value } }
            : {}),
        };
        servers[validName] = config;
      }

      await this.persistRotations(rotations);
      return servers;
    });
  }

  /**
   * Re-encrypt every readable sealed URL/header field with the active key.
   * Legacy/unreadable fields are left untouched and counted as failed.
   */
  async rotateAll(): Promise<RotationReport> {
    return this.mutex.run(async () => {
      const countKids = (
        users: Record<string, Record<string, StoredConnector>>,
      ): Record<string, number> => {
        const counts: Record<string, number> = {};
        for (const records of Object.values(users)) {
          for (const record of Object.values(records)) {
            for (const sealed of [record.sealedUrl, record.sealedHeaders]) {
              if (sealed === undefined) continue;
              const kid = keyIdOf(sealed);
              counts[kid] = (counts[kid] ?? 0) + 1;
            }
          }
        }
        return counts;
      };

      const report: RotationReport = {
        total: 0,
        reencrypted: 0,
        alreadyActive: 0,
        failed: 0,
        kidsBefore: countKids(this.users),
        kidsAfter: {},
      };
      const next: Record<string, Record<string, StoredConnector>> = { ...this.users };

      for (const [userId, records] of Object.entries(this.users)) {
        for (const [connectorId, record] of Object.entries(records)) {
          let updated = record;
          let changed = false;
          const fields: Array<"sealedUrl" | "sealedHeaders"> = ["sealedUrl"];
          if (record.sealedHeaders !== undefined) fields.push("sealedHeaders");
          for (const field of fields) {
            const sealed = field === "sealedUrl" ? record.sealedUrl : record.sealedHeaders;
            if (sealed === undefined) continue;
            report.total += 1;
            const binding =
              field === "sealedUrl"
                ? connectorBinding(userId, connectorId, "url")
                : connectorBinding(userId, connectorId, "headers");
            const label = `connector ${connectorId} for user=${userId} ${field === "sealedUrl" ? "URL" : "auth header"}`;
            const opened = this.openSecret(binding, sealed, label);
            if (opened === null) {
              report.failed += 1;
              continue;
            }
            if (opened.resealed === undefined) {
              report.alreadyActive += 1;
              continue;
            }
            updated = { ...updated, [field]: opened.resealed };
            changed = true;
            report.reencrypted += 1;
          }
          if (changed) {
            if (next[userId] === records) next[userId] = { ...records };
            next[userId]![connectorId] = updated;
          }
        }
      }

      if (report.reencrypted > 0) {
        this.users = next;
        await this.persist();
      }
      report.kidsAfter = countKids(this.users);
      return report;
    });
  }

  private openSecret(binding: string, sealed: string, label: string): OpenedSecret | null {
    if (keyIdOf(sealed) === "legacy") {
      this.log(
        `connectors: ${label} uses the legacy v1 envelope, which has no scope binding; ignoring it`,
      );
      return null;
    }
    try {
      const opened = openForUser(this.ring, binding, sealed);
      if (!opened.needsRotation) return { text: opened.token };
      return {
        text: opened.token,
        resealed: sealForUser(this.ring, binding, opened.token),
      };
    } catch (err) {
      this.log(
        `connectors: ${label} could not be decrypted (wrong key, or the record was moved between users, connectors or fields, or altered): ${errorMessage(err)}`,
      );
      return null;
    }
  }

  private openRecord(
    userId: string,
    record: StoredConnector,
    rotations: Rotation[],
  ): { url: string; authHeader: ConnectorAuthHeader | null } | null {
    const label = `connector ${record.id} for user=${userId}`;
    const sealedUrl = this.openSecret(
      connectorBinding(userId, record.id, "url"),
      record.sealedUrl,
      `${label} URL`,
    );
    if (sealedUrl === null) return null;
    if (sealedUrl.resealed !== undefined) {
      rotations.push({
        userId,
        connectorId: record.id,
        field: "sealedUrl",
        sealed: sealedUrl.resealed,
      });
    }

    let authHeader: ConnectorAuthHeader | null = null;
    if (record.sealedHeaders !== undefined) {
      const sealedHeaders = this.openSecret(
        connectorBinding(userId, record.id, "headers"),
        record.sealedHeaders,
        `${label} auth header`,
      );
      if (sealedHeaders === null) return null;
      if (sealedHeaders.resealed !== undefined) {
        rotations.push({
          userId,
          connectorId: record.id,
          field: "sealedHeaders",
          sealed: sealedHeaders.resealed,
        });
      }
      try {
        const parsed: unknown = JSON.parse(sealedHeaders.text);
        authHeader = validateConnectorHeader(parsed);
      } catch (err) {
        this.log(
          `connectors: ${label} auth header is malformed: ${errorMessage(err)}`,
        );
        return null;
      }
    }

    return { url: sealedUrl.text, authHeader };
  }

  private summarize(
    userId: string,
    record: StoredConnector,
    rotations: Rotation[],
  ): ConnectorSummary {
    const opened = this.openRecord(userId, record, rotations);
    if (opened === null) {
      return {
        id: record.id,
        name: record.name,
        transport: record.transport,
        url: "[unreadable]",
        authHeader: null,
        enabled: record.enabled,
        readable: false,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
      };
    }
    return this.summarizeFromValues(record, opened.url, opened.authHeader);
  }

  private summarizeFromValues(
    record: StoredConnector,
    url: string,
    authHeader: ConnectorAuthHeader | null,
  ): ConnectorSummary {
    return {
      id: record.id,
      name: record.name,
      transport: record.transport,
      url: maskUrl(url),
      authHeader: authHeader
        ? { name: authHeader.name, maskedValue: "[redacted]" }
        : null,
      enabled: record.enabled,
      readable: true,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  private async persistRotations(rotations: Rotation[]): Promise<void> {
    if (rotations.length === 0) return;
    const next: Record<string, Record<string, StoredConnector>> = { ...this.users };
    for (const rotation of rotations) {
      const currentUser = next[rotation.userId];
      const current = currentUser?.[rotation.connectorId];
      if (currentUser === undefined || current === undefined) continue;
      if (next[rotation.userId] === currentUser) {
        next[rotation.userId] = { ...currentUser };
      }
      next[rotation.userId]![rotation.connectorId] = {
        ...current,
        [rotation.field]: rotation.sealed,
      };
    }
    this.users = next;
    try {
      await this.persist();
    } catch (err) {
      this.log(`connectors: could not persist re-encrypted records: ${errorMessage(err)}`);
    }
  }

  private persist(): Promise<void> {
    const payload: ConnectorsFile = { version: 1, users: this.users };
    return writeJsonAtomic(this.filePath, payload);
  }
}
