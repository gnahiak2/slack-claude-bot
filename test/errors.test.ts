import "./keepAlive.js";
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

test("classifier: model unavailable", () => {
  const samples = [
    // SDKAssistantMessageError from 0.3.296 on.
    "model_not_found",
    "API Error: 404 {\"type\":\"not_found_error\",\"message\":\"model: claude-opus-9\"} model_not_found",
    "The model `claude-opus-9` was not found",
    "unknown model: claude-nope",
    "Invalid model: claude-nope",
    "claude-fable-5-2 is not available for your account",
    "model claude-haiku-9 is not available to this organization",
    "you do not have access to the model claude-opus-9",
    "This model is not available to your plan",
  ];

  for (const sample of samples) {
    assert.equal(classifyError(sample), "model", sample);
  }
});

test("classifier: model patterns do not swallow unrelated errors", () => {
  // A generic invalid request must not be reported as a model problem.
  assert.equal(classifyError("invalid_request"), "none");
  // Usage limits win over any model mention (they are matched first).
  assert.equal(
    classifyError("You've hit your limit for claude-opus-5-5 · resets 3pm"),
    "rate_limit",
  );
  assert.equal(classifyError("401 Unauthorized for model claude-opus-5-5"), "auth");
  // Ordinary prose about models is not an error.
  assert.equal(classifyError("Here is how you pick a model in the SDK…"), "none");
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

test("failureMessage: a model failure points at /claude-model", () => {
  const body = failureMessage("model", "model_not_found", "an OAuth token");
  assert.match(body, /\/claude-model/);
  assert.match(body, /--model/);
  assert.doesNotMatch(body, /Something went wrong/);
  // The detail is still available for debugging.
  assert.match(body, /model_not_found/);
});

test("needsRelogin only for auth", () => {
  assert.equal(needsRelogin("auth"), true);
  assert.equal(needsRelogin("rate_limit"), false);
  assert.equal(needsRelogin("overloaded"), false);
  assert.equal(needsRelogin("model"), false);
  assert.equal(needsRelogin("none"), false);
});
