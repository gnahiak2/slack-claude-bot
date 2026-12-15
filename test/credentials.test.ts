import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyToken,
  credentialTypeOf,
  describeAllowedCredentialTypes,
  describeCredentialKind,
  disallowedCredentialMessage,
  isCredentialTypeAllowed,
  isValidToken,
  parseAllowedCredentialTypes,
} from "../src/credentials.ts";

test("classifyToken: OAuth vs API key vs unknown", () => {
  assert.equal(classifyToken("sk-ant-oat01-abcdefghijklmnop"), "oauth_token");
  assert.equal(classifyToken("sk-ant-api03-abcdefghijklmnop"), "api_key");
  assert.equal(classifyToken("nope"), null);
  assert.equal(classifyToken(""), null);
  assert.equal(credentialTypeOf("oauth_token"), "oauth");
  assert.equal(credentialTypeOf("api_key"), "api");
});

test("isValidToken rejects junk", () => {
  assert.equal(isValidToken("sk-ant-oat01-abcdefghijklmnop"), true);
  assert.equal(isValidToken("sk-ant-oat-short"), false);
  assert.equal(isValidToken("sk-ant-oat01-abc defghijklmnop"), false);
  assert.equal(isValidToken("xoxb-1234567890-abcdefghij"), false);
});

test("ALLOWED_CREDENTIAL_TYPES defaults to both", () => {
  for (const raw of [undefined, "", "  "]) {
    const allowed = parseAllowedCredentialTypes(raw);
    assert.equal(allowed.has("oauth"), true);
    assert.equal(allowed.has("api"), true);
  }
});

test("ALLOWED_CREDENTIAL_TYPES can restrict to api keys", () => {
  const allowed = parseAllowedCredentialTypes("api");
  assert.equal(allowed.has("api"), true);
  assert.equal(allowed.has("oauth"), false);
  assert.equal(isCredentialTypeAllowed("api_key", allowed), true);
  assert.equal(isCredentialTypeAllowed("oauth_token", allowed), false);
  assert.match(describeAllowedCredentialTypes(allowed), /API keys/);
});

test("ALLOWED_CREDENTIAL_TYPES can restrict to oauth", () => {
  const allowed = parseAllowedCredentialTypes("oauth");
  assert.equal(isCredentialTypeAllowed("oauth_token", allowed), true);
  assert.equal(isCredentialTypeAllowed("api_key", allowed), false);
});

test("ALLOWED_CREDENTIAL_TYPES is case-insensitive and trims", () => {
  const allowed = parseAllowedCredentialTypes(" API , OAuth ");
  assert.equal(allowed.has("api"), true);
  assert.equal(allowed.has("oauth"), true);
});

test("ALLOWED_CREDENTIAL_TYPES rejects typos", () => {
  assert.throws(() => parseAllowedCredentialTypes("apikey"), /unknown value/);
  assert.throws(() => parseAllowedCredentialTypes("api,bogus"), /unknown value/);
});

test("disallowedCredentialMessage explains what to paste", () => {
  const apiOnly = parseAllowedCredentialTypes("api");
  const message = disallowedCredentialMessage("oauth_token", apiOnly);
  assert.match(message, /only accepts/);
  assert.match(message, /API key/);
  assert.match(message, /sk-ant-api/);
  assert.match(message, /\/claude-login/);
  assert.match(message, /OAuth token/);

  const oauthOnly = parseAllowedCredentialTypes("oauth");
  const oauthMessage = disallowedCredentialMessage("api_key", oauthOnly);
  assert.match(oauthMessage, /setup-token/);
});

test("describeCredentialKind names the stored shape", () => {
  assert.match(describeCredentialKind("oauth_token"), /OAuth token/);
  assert.match(describeCredentialKind("api_key"), /API key/);
  assert.match(describeCredentialKind(null), /unrecognised/);
});
