import "./keepAlive.js";
import test from "node:test";
import assert from "node:assert/strict";

import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

import {
  MAX_IMAGE_BYTES,
  MAX_PDF_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  buildPromptContent,
  detectAttachmentType,
  type PromptAttachment,
} from "../src/promptContent.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const GIF87 = Buffer.from("GIF87a....", "ascii");
const GIF89 = Buffer.from("GIF89a....", "ascii");
const WEBP = Buffer.concat([
  Buffer.from("RIFF", "ascii"),
  Buffer.from([1, 2, 3, 4]),
  Buffer.from("WEBP", "ascii"),
  Buffer.from([5, 6]),
]);
const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "ascii");

function attachment(
  name: string,
  mimetype: string,
  data: Buffer,
): PromptAttachment {
  return { name, mimetype, data };
}

async function collect(
  prompt: string | AsyncIterable<SDKUserMessage>,
): Promise<SDKUserMessage[]> {
  assert.notEqual(typeof prompt, "string", "expected an async iterable");
  const messages: SDKUserMessage[] = [];
  for await (const message of prompt as AsyncIterable<SDKUserMessage>) {
    messages.push(message);
  }
  return messages;
}

test("detectAttachmentType: magic bytes for every supported type", () => {
  assert.equal(detectAttachmentType(PNG), "image/png");
  assert.equal(detectAttachmentType(JPEG), "image/jpeg");
  assert.equal(detectAttachmentType(GIF87), "image/gif");
  assert.equal(detectAttachmentType(GIF89), "image/gif");
  assert.equal(detectAttachmentType(WEBP), "image/webp");
  assert.equal(detectAttachmentType(PDF), "application/pdf");

  assert.equal(detectAttachmentType(Buffer.from("hello", "ascii")), null);
  assert.equal(detectAttachmentType(Buffer.alloc(0)), null);
  assert.equal(detectAttachmentType(PNG.subarray(0, 7)), null);
  assert.equal(detectAttachmentType(PNG.subarray(0, 7)), null);
  assert.equal(
    detectAttachmentType(Buffer.from("RIFFxxxxAVI ", "ascii")),
    null,
    "RIFF alone is not WebP",
  );
  assert.equal(detectAttachmentType(Buffer.from("%PDF", "ascii")), null);
});

test("buildPromptContent: no attachments returns the plain string", () => {
  const result = buildPromptContent("hello there", []);
  assert.equal(result.prompt, "hello there");
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.inlined, []);
});

test("buildPromptContent: unsupported files stay workspace paths in a string prompt", () => {
  const result = buildPromptContent("read these", [
    attachment("uploads/1/notes.txt", "text/plain", Buffer.from("just text")),
    attachment("uploads/1/fake.png", "image/png", Buffer.from("still not a png")),
    attachment("uploads/1/empty.bin", "application/octet-stream", Buffer.alloc(0)),
  ]);
  assert.equal(typeof result.prompt, "string");
  assert.deepEqual(result.inlined, []);
  assert.equal(result.skipped.length, 3);
  assert.match(result.skipped[0]!.reason, /not a supported image or PDF/);
  assert.match(result.skipped[1]!.reason, /claimed mimetype: image\/png/);
  const text = result.prompt as string;
  assert.ok(text.includes("read these"));
  assert.ok(text.includes("uploads/1/notes.txt"));
  assert.ok(text.includes("uploads/1/fake.png"));
  assert.ok(text.includes("uploads/1/empty.bin"));
});

test("buildPromptContent: each image type becomes an image block using magic bytes, not mimetype", async () => {
  const result = buildPromptContent("describe", [
    attachment("uploads/a.png", "application/octet-stream", PNG),
    attachment("uploads/b.jpg", "image/png", JPEG), // wrong claimed mimetype
    attachment("uploads/c.gif", "text/plain", GIF89),
    attachment("uploads/d.webp", "", WEBP),
    attachment("uploads/e.pdf", "image/png", PDF), // claimed image, actually PDF
  ]);
  assert.deepEqual(result.skipped, []);
  assert.deepEqual(result.inlined, [
    "uploads/a.png",
    "uploads/b.jpg",
    "uploads/c.gif",
    "uploads/d.webp",
    "uploads/e.pdf",
  ]);

  const messages = await collect(result.prompt);
  assert.equal(messages.length, 1);
  const message = messages[0]!;
  assert.equal(message.type, "user");
  assert.equal(message.parent_tool_use_id, null);
  assert.equal(message.session_id, "");
  assert.equal(message.message.role, "user");
  assert.ok(Array.isArray(message.message.content));
  const content = message.message.content as Array<Record<string, unknown>>;
  assert.equal(content.length, 6);
  assert.deepEqual(content.slice(0, 5), [
    {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") },
    },
    {
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: JPEG.toString("base64") },
    },
    {
      type: "image",
      source: { type: "base64", media_type: "image/gif", data: GIF89.toString("base64") },
    },
    {
      type: "image",
      source: { type: "base64", media_type: "image/webp", data: WEBP.toString("base64") },
    },
    {
      type: "document",
      source: {
        type: "base64",
        media_type: "application/pdf",
        data: PDF.toString("base64"),
      },
    },
  ]);
  assert.deepEqual(content[5], { type: "text", text: "describe" });
});

test("buildPromptContent: magic-byte mismatch claimed image becomes a skipped path", () => {
  const result = buildPromptContent("look", [
    attachment("uploads/evil.png", "image/png", Buffer.from("plain text pretending to be png")),
  ]);
  assert.equal(typeof result.prompt, "string");
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0]!.name, "uploads/evil.png");
  assert.match(result.skipped[0]!.reason, /not a supported image or PDF/);
  assert.ok((result.prompt as string).includes("uploads/evil.png"));
});

test("buildPromptContent: mixed attachments inline blocks and mention skipped paths", async () => {
  const result = buildPromptContent("check all", [
    attachment("uploads/pic.png", "image/png", PNG),
    attachment("uploads/notes.md", "text/markdown", Buffer.from("# notes")),
  ]);
  const messages = await collect(result.prompt);
  assert.equal(messages.length, 1);
  const content = messages[0]!.message.content as Array<Record<string, unknown>>;
  assert.equal(content.length, 2);
  assert.equal(content[0]!.type, "image");
  assert.equal(content[1]!.type, "text");
  const text = String(content[1]!.text);
  assert.ok(text.includes("check all"));
  assert.ok(text.includes("uploads/notes.md"));
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0]!.name, "uploads/notes.md");
});

test("buildPromptContent: per-file image and PDF limits are enforced", () => {
  const bigImage = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES + 1 - PNG.length)]);
  const resultImage = buildPromptContent("big", [
    attachment("uploads/big.png", "image/png", bigImage),
  ]);
  assert.equal(typeof resultImage.prompt, "string");
  assert.equal(resultImage.skipped.length, 1);
  assert.match(resultImage.skipped[0]!.reason, /per-file limit/);
  assert.ok((resultImage.prompt as string).includes("uploads/big.png"));

  const bigPdf = Buffer.concat([PDF, Buffer.alloc(MAX_PDF_BYTES + 1 - PDF.length)]);
  const resultPdf = buildPromptContent("big", [
    attachment("uploads/big.pdf", "application/pdf", bigPdf),
  ]);
  assert.equal(typeof resultPdf.prompt, "string");
  assert.equal(resultPdf.skipped.length, 1);
  assert.match(resultPdf.skipped[0]!.reason, /per-file limit/);

  // A file at the limit is accepted (using a small image-like buffer above).
  const atLimitImage = Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES - PNG.length)]);
  const accepted = buildPromptContent("ok", [
    attachment("uploads/limit.png", "image/png", atLimitImage),
  ]);
  assert.equal(typeof accepted.prompt, "object");
  assert.equal(accepted.skipped.length, 0);
});

test("buildPromptContent: total size cap skips later attachments with a reason", async () => {
  // Two PDFs at 16 MiB each fill the 32 MiB total cap.
  const half = MAX_TOTAL_ATTACHMENT_BYTES / 2;
  const part = Buffer.concat([PDF, Buffer.alloc(half - PDF.length)]);
  const result = buildPromptContent("big total", [
    attachment("uploads/one.pdf", "application/pdf", part),
    attachment("uploads/two.pdf", "application/pdf", part),
    attachment("uploads/three.pdf", "application/pdf", PDF),
  ]);
  assert.deepEqual(result.inlined, ["uploads/one.pdf", "uploads/two.pdf"]);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0]!.name, "uploads/three.pdf");
  assert.match(result.skipped[0]!.reason, /total size limit/);

  const messages = await collect(result.prompt);
  const content = messages[0]!.message.content as Array<Record<string, unknown>>;
  assert.equal(content.length, 3); // two documents + text
  const text = String(content[2]!.text);
  assert.ok(text.includes("uploads/three.pdf"));
});

test("buildPromptContent: the one-shot iterable yields one message and finishes", async () => {
  const result = buildPromptContent("resume-safe", [
    attachment("uploads/pic.png", "image/png", PNG),
  ]);
  assert.notEqual(typeof result.prompt, "string");
  const iterable = result.prompt as AsyncIterable<SDKUserMessage>;
  const iterator = iterable[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.done, false);
  assert.equal(first.value?.type, "user");
  assert.equal(first.value?.message.role, "user");
  const second = await iterator.next();
  assert.equal(second.done, true, "iterable closes after yielding its single turn");
});

test("buildPromptContent: names with control characters are neutralized in text and reports", () => {
  const result = buildPromptContent("hi", [
    attachment("uploads/evil\n- fake.txt", "text/plain", Buffer.from("x")),
  ]);
  assert.equal(typeof result.prompt, "string");
  assert.equal(result.skipped[0]!.name, "uploads/evil - fake.txt");
  assert.ok(!(result.prompt as string).includes("uploads/evil\n- fake.txt"));
});
