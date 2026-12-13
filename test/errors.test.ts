import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyError,
  classifyFailure,
  classifyHttpStatus,
  failureMessage,
  needsRelogin,
} from "../src/errors.ts";

test("classifier: auth errors", () => {
  const samples = [
    "401 Unauthorized",
    "API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"invalid x-api-key\"}}",
    "Invalid API key provided",
    "OAuth token has expired",
    "error: oauth_org_not_allowed",
    "Not logged in. Please run /login",
    "authentication_failed",
    "HTTP 403 forbidden",
  ];

  for (const sample of samples) {
    assert.equal(classifyError(sample), "auth", sample);
  }
});

test("classifier: usage / rate limits", () => {
  const samples = [
    "429 Too Many Requests",
    "rate_limit_error: your rate limit is exhausted",
    "You've hit your limit · resets 3pm",
    "you have hit your limit",
    "usage limit reached",
    "API Error: 429 {\"type\":\"rate_limit_error\"}",
  ];

  for (const sample of samples) {
    assert.equal(classifyError(sample), "rate_limit", sample);
  }
});

test("classifier: overloaded", () => {
  const samples = [
    "API Error: 529 {\"type\":\"overloaded_error\"}",
    "overloaded_error",
    "Service temporarily unavailable",
  ];

  for (const sample of samples) {
    assert.equal(classifyError(sample), "overloaded", sample);
  }
});

test("classifier: ordinary errors and empty text are not auth/limit errors", () => {
  assert.equal(classifyError(""), "none");
  assert.equal(classifyError("   "), "none");
  assert.equal(classifyError("ENOENT: spawn failed"), "none");
  assert.equal(classifyError("The agent stopped before producing a result."), "none");

  // An ordinary answer that merely mentions limits is not an error.
  assert.equal(classifyError("Here is how rate limits work in the API…"), "none");
});

test("classifier: status codes win over body text", () => {
  assert.equal(classifyHttpStatus(401), "auth");
  assert.equal(classifyHttpStatus(403), "auth");
  assert.equal(classifyHttpStatus(429), "rate_limit");
  assert.equal(classifyHttpStatus(529), "overloaded");
  assert.equal(classifyHttpStatus(500), "none");
  assert.equal(classifyHttpStatus(null), "none");

  assert.equal(classifyFailure(429, "401 Unauthorized"), "rate_limit");
  assert.equal(classifyFailure(undefined, "401 Unauthorized"), "auth");
  assert.equal(classifyFailure(null, "nothing to see"), "none");
});

test("failureMessage: auth suggests /claude-login and names the credential", () => {
  const body = failureMessage("auth", "401 Unauthorized", "an OAuth token from `claude setup-token`");
  assert.match(body, /\/claude-login/);
  assert.match(body, /OAuth token/);

  const api = failureMessage("auth", "", "a Claude Console API key");
  assert.match(api, /API key/);
  assert.match(api, /\/claude-login/);
});

test("failureMessage: usage limit and overloaded are friendly", () => {
  const limit = failureMessage("rate_limit", "", "a credential");
  assert.match(limit, /usage/);
  assert.doesNotMatch(limit, /Something went wrong/);

  const overloaded = failureMessage("overloaded", "", "a credential");
  assert.match(overloaded, /overloaded/);

  const other = failureMessage("none", "boom", "a credential");
  assert.match(other, /Something went wrong/);
  assert.match(other, /boom/);
});

test("needsRelogin only for auth", () => {
  assert.equal(needsRelogin("auth"), true);
  assert.equal(needsRelogin("rate_limit"), false);
  assert.equal(needsRelogin("overloaded"), false);
  assert.equal(needsRelogin("none"), false);
});
