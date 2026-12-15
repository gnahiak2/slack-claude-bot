import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import { SLACK_SAFE_LIMIT, replyChunks } from "../src/slackFormat.ts";
import {
  AnswerBuffer,
  STREAM_HOLDBACK,
  appendedSince,
  holdbackText,
  planStreamChunks,
} from "../src/stream.ts";

test("stream: short text stays one chunk", () => {
  assert.deepEqual(planStreamChunks("hello"), ["hello"]);
  assert.deepEqual(planStreamChunks(""), []);
});

test("stream: a long message is split at safe boundaries", () => {
  const text = Array.from({ length: 80 }, (_, i) => `line ${i} with some words`).join("\n");
  const chunks = planStreamChunks(text, 300);

  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 300, `chunk is ${chunk.length} chars`);
  }
});

test("stream: a code fence crossing the limit is closed and reopened", () => {
  const body = Array.from({ length: 60 }, (_, i) => `const value${i} = ${i};`).join("\n");
  const text = `\`\`\`ts\n${body}\n\`\`\``;
  const chunks = planStreamChunks(text, 240);

  assert.ok(chunks.length >= 2);
  for (let i = 0; i < chunks.length - 1; i += 1) {
    assert.ok(chunks[i]?.endsWith("```"), `chunk ${i} does not close the fence`);
  }
  for (let i = 1; i < chunks.length; i += 1) {
    assert.ok(chunks[i]?.startsWith("```ts"), `chunk ${i} does not reopen the fence`);
  }
  // The language tag survives the split.
  assert.ok(chunks.join("\n").includes("const value0 = 0;"));
});

test("stream: a fence that never closes is still closed at the boundary", () => {
  const text = "```sh\n" + Array.from({ length: 50 }, (_, i) => `echo ${i}`).join("\n");
  const chunks = planStreamChunks(text, 220);

  assert.ok(chunks.length > 1);
  assert.ok(chunks[0]?.endsWith("```"));
});

test("stream: holdback keeps a tail out of the live view", () => {
  assert.equal(holdbackText("short", 10), "");
  assert.equal(holdbackText("0123456789abcdef", 4), "0123456789ab");
  assert.equal(holdbackText("0123456789", 0), "0123456789");
});

test("stream: the answer buffer redacts the full text, including across a holdback", () => {
  const answer = new AnswerBuffer();
  answer.push("the token is xoxb-");
  answer.push("abcdefghijklmnop and more text after it");

  assert.equal(answer.text, "the token is xoxb-abcdefghijklmnop and more text after it");
  assert.ok(!answer.final().includes("xoxb-abcdefghijklmnop"));
  assert.ok(answer.final().includes("[redacted]"));
  assert.ok(answer.partial().length < answer.final().length);
});

test("stream: appendedSince reports null when redaction rewrote earlier text", () => {
  assert.equal(appendedSince("abc", "abcdef"), "def");
  assert.equal(appendedSince("abc", "abc"), "");
  assert.equal(appendedSince("abc", "abXdef"), null);
});

test("stream: the live view holds back exactly STREAM_HOLDBACK characters", () => {
  const answer = new AnswerBuffer();
  answer.push("x".repeat(STREAM_HOLDBACK + 20));
  assert.equal(answer.partial().length, 20);
  assert.equal(answer.final().length, STREAM_HOLDBACK + 20);
});

test("stream: replyChunks is the single final output used by every path", () => {
  const chunks = replyChunks("**bold** and `code`", "_done in 42s · claude-opus-5-5_");

  assert.equal(chunks.length, 1);
  assert.ok(chunks[0]?.includes("*bold*"));
  assert.ok(chunks[0]?.includes("`code`"));
  assert.ok(chunks[0]?.endsWith("\n\n_done in 42s · claude-opus-5-5_"));
});

test("stream: a long reply keeps the footer on the last chunk", () => {
  const text = Array.from({ length: 800 }, (_, i) => `word ${i}`).join(" ");
  const footer = "_done in 1m 3s · m_";
  const chunks = replyChunks(text, footer);

  assert.ok(chunks.length > 1);
  assert.ok(chunks.at(-1)?.endsWith(footer));
  assert.ok(!chunks[0]?.endsWith(footer));
  // The footer is reserved up front, so no chunk exceeds the message budget.
  for (const chunk of chunks) {
    assert.ok(chunk.length <= SLACK_SAFE_LIMIT, `chunk is ${chunk.length} chars`);
  }
});

test("stream: the final reply is redacted before it is chunked", () => {
  const chunks = replyChunks("leaked sk-ant-api03-abcdefghijklmnopqrstuvwxyz", "");
  assert.ok(!chunks.join("\n").includes("sk-ant-api03-abcdefghijklmnopqrstuvwxyz"));
  assert.ok(chunks.join("\n").includes("sk-ant-…[redacted]"));
});

test("stream: splitting never emits an empty code block", () => {
  // Nothing but fences carries no content and is dropped entirely.
  assert.deepEqual(planStreamChunks("```\n```", 200), []);
  assert.deepEqual(planStreamChunks("```\n```\n\n```\n```", 200), []);

  const body = Array.from({ length: 60 }, (_, i) => `const value${i} = ${i};`).join("\n");
  for (const chunk of planStreamChunks(`\`\`\`ts\n${body}\n\`\`\``, 240)) {
    const meaningful = chunk
      .split("\n")
      .filter((line) => line.trim().length > 0 && !/^\s*```/.test(line));
    assert.ok(meaningful.length > 0, `empty code block in ${JSON.stringify(chunk)}`);
  }
});
