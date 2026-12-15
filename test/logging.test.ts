import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import {
  formatUnhandledRejection,
  installUnhandledRejectionHandler,
} from "../src/logging.ts";
import { registerSecret, unregisterSecret } from "../src/redact.ts";

test("unhandled rejections are logged through redact()", () => {
  const secret = "sk-ant-api03-unhandled-rejection-secret";
  registerSecret(secret);
  try {
    const text = formatUnhandledRejection(
      new Error(`boom ${secret} xoxb-fake-token-for-logging-test`),
    );
    assert.ok(text.startsWith("unhandledRejection:"));
    assert.ok(!text.includes(secret));
    assert.ok(!text.includes("xoxb-fake-token-for-logging-test"));
    assert.match(text, /\[redacted\]/);
  } finally {
    unregisterSecret(secret);
  }
});

test("the unhandled rejection handler can be installed and removed", () => {
  const lines: string[] = [];
  const remove = installUnhandledRejectionHandler((line) => lines.push(line));
  remove();
  assert.equal(typeof remove, "function");
  assert.deepEqual(lines, []);
});
