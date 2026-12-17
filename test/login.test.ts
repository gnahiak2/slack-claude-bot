import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import { SUBSCRIPTION_TERMS_WARNING } from "../src/credentials.ts";
import { POLICY_URL } from "../src/policy.ts";
import {
  LOGIN_STORE_FAILED_TEXT,
  LOGIN_SUBMIT_CALLBACK,
  TOKEN_BLOCK_ID,
  loginSavedText,
  loginTokenError,
  loginView,
} from "../src/login.ts";

const OAUTH = "sk-ant-oat01-verysecrettokenvalue0123456789";
const API = "sk-ant-api03-anothersecretvalue0123456789";

function ackPayload(problem: string): string {
  // Mirrors the ack the modal handler sends back to Slack.
  return JSON.stringify({
    response_action: "errors",
    errors: { [TOKEN_BLOCK_ID]: problem },
  });
}

test("modal ack: a rejected OAuth token is not echoed", () => {
  const problem = loginTokenError(OAUTH, new Set(["api"]));
  assert.ok(problem, "expected an error message");
  assert.ok(!ackPayload(problem).includes(OAUTH));
  assert.match(problem, /only accepts/);
});

test("modal ack: a rejected API key is not echoed", () => {
  const problem = loginTokenError(API, new Set(["oauth"]));
  assert.ok(problem);
  assert.ok(!ackPayload(problem).includes(API));
});

test("modal ack: malformed input is rejected with fixed text only", () => {
  const garbage = "xoxb-not-a-claude-token";
  const problem = loginTokenError(garbage, new Set(["oauth", "api"]));
  assert.ok(problem);
  assert.ok(!ackPayload(problem).includes(garbage));
  assert.match(problem, /sk-ant-oat/);
});

test("modal ack: a valid token produces no error payload", () => {
  assert.equal(loginTokenError(OAUTH, new Set(["oauth", "api"])), null);
  assert.equal(loginTokenError(API, new Set(["oauth", "api"])), null);
});

test("modal: view and reply text never contain a token", () => {
  const view = JSON.stringify(loginView("U123", new Set(["oauth", "api"])));
  assert.ok(view.includes(LOGIN_SUBMIT_CALLBACK));
  assert.ok(
    view.includes(SUBSCRIPTION_TERMS_WARNING),
    "subscription logins carry the terms warning",
  );
  assert.match(view, /code\.claude\.com\/docs\/en\/legal-and-compliance/);
  assert.ok(view.includes(POLICY_URL), "the login modal links the policy");
  assert.ok(!view.includes(OAUTH));
  assert.ok(!loginSavedText("oauth_token").includes("sk-ant"));
  assert.ok(!LOGIN_STORE_FAILED_TEXT.includes("sk-ant"));
});
