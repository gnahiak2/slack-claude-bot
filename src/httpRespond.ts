/** Static responses with the same security headers on every public page. */

import type { ServerResponse } from "node:http";

import { CONTENT_SECURITY_POLICY } from "./webPages.js";

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "x-robots-tag": "noindex, nofollow",
  // No cookies are ever set and no scripts are allowed to run. Deliberately no
  // Strict-Transport-Security: this host is shared with other services and an
  // includeSubDomains policy here would affect them.
  // The only allowance is the hash of the one inline stylesheet.
  "content-security-policy": CONTENT_SECURITY_POLICY,
};

export function respond(
  response: ServerResponse,
  status: number,
  body: string,
  extra: Record<string, string> = {},
): void {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, { ...SECURITY_HEADERS, ...extra });
  response.end(body);
}
