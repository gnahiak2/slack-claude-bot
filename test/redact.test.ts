import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  redact,
  registeredSecretCount,
  registerSecret,
  unregisterSecret,
} from "../src/redact.ts";

test("redact: Slack bot/user/app tokens keep a prefix and lose the value", () => {
  assert.equal(
    redact("bot token xoxb-1234-5678-abcdefghi"),
    "bot token xoxb-…[redacted]",
  );
  assert.equal(redact("user xoxp-999-888-abc"), "user xoxp-…[redacted]");
  assert.equal(redact("app xapp-1-A123-4567-abcdef"), "app xapp-…[redacted]");
});

test("redact: Anthropic tokens are masked", () => {
  for (const token of [
    "sk-ant-oat01-abcdefghijklmnop",
    "sk-ant-api03-ZZZZ_yyyy-1111",
  ]) {
    const out = redact(`stored ${token} ok`);
    assert.equal(out, "stored sk-ant-…[redacted] ok");
    assert.ok(!out.includes(token));
  }
});

test("redact: Bearer and Authorization headers are masked", () => {
  assert.equal(
    redact("Authorization: Bearer abc.def.ghi"),
    "Authorization: [redacted]",
  );
  assert.equal(redact("Authorization: Basic dXNlcjpwYXNz"), "Authorization: [redacted]");
  assert.equal(redact("header was Bearer abc123"), "header was Bearer [redacted]");
});

test("redact: a registered exact value is masked until it is unregistered", () => {
  const secret = "user-token-value-0123456789abcdef";
  const before = registeredSecretCount();
  registerSecret(secret);
  assert.equal(registeredSecretCount(), before + 1);

  const out = redact(`prompt=${secret} done`);
  assert.equal(out, "prompt=[redacted] done");

  unregisterSecret(secret);
  assert.equal(registeredSecretCount(), before);
  assert.equal(redact(`prompt=${secret} done`), `prompt=${secret} done`);
});

test("redact: master-key material is masked once registered", () => {
  const hex = "0123456789abcdef".repeat(4);
  registerSecret(hex);
  try {
    assert.ok(!redact(`key=${hex}`).includes(hex));
  } finally {
    unregisterSecret(hex);
  }
});

test("redact: unregistered values of unknown shape are left alone", () => {
  assert.equal(redact("nothing secret here"), "nothing secret here");
});

test("redact: errors are redacted and never throw", () => {
  const err = new Error("request failed with xoxb-1111-2222-secret and Bearer abc");
  const out = redact(err);
  assert.ok(!out.includes("xoxb-1111-2222-secret"));
  assert.ok(!out.includes("Bearer abc"));
  assert.match(out, /\[redacted\]/);
});

test("redact: output is stable when applied twice", () => {
  const once = redact("xoxb-1-2-3 sk-ant-api03-abc Bearer zz");
  assert.equal(redact(once), once);
});
