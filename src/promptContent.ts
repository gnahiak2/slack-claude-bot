/**
 * Build the Agent SDK prompt input for one Slack message plus its already-read
 * attachments.
 *
 * Supported inline types are detected by magic bytes, never by the claimed
 * mimetype:
 *
 *   PNG, JPEG, GIF, WebP -> image content blocks (base64)
 *   PDF                  -> document content block (base64)
 *
 * Anything else, or a file over an API limit, is not inlined; its workspace
 * path is mentioned in the text so the model can still Read it from the
 * workspace, and the caller receives a `skipped` entry with a safe reason.
 *
 * Limits (documented Claude API limits, current as of 2026-12):
 *   - Images: at most 10 MB base64-encoded per image (vision docs). This is
 *     enforced on the encoded length; MAX_IMAGE_BYTES is the corresponding raw
 *     byte ceiling (~7.86 MiB).
 *   - PDFs: capped conservatively at 32 MiB raw per PDF (the Claude API PDF
 *     request cap is 128 MB; partner platforms have lower request caps, and
 *     the bot keeps a conservative per-file/total cap).
 *   - Total: 32 MiB raw across inlined attachments, well under the first-party
 *     128 MB request limit and the 32 MB partner request limits.
 *
 * Single-shot async iterable and bidirectional SDK callbacks
 * ----------------------------------------------------------
 * Evidence from @anthropic-ai/claude-agent-sdk 0.3.346 (`core.mjs`):
 *
 *   - `query()` sets `isSingleUserTurn` to `typeof prompt === "string"`. A
 *     string prompt is written with `writePrompt()`; an `AsyncIterable` goes
 *     through `streamPrompt()` / `sendStream()`.
 *   - At the end of `sendStream()`, after the iterable is exhausted, the SDK
 *     does:
 *         if (this.hasBidirectionalNeeds() && d > 0) await this.waitForRunEnd();
 *         this.transport.endInput();
 *     `hasBidirectionalNeeds()` is true when in-process SDK MCP servers,
 *     hooks, `canUseTool`, `onElicitation`, OAuth/refresh callbacks or similar
 *     control-channel callbacks are present.
 *   - `readMessages()` keeps dispatching `mcp_message`, `hook_callback` and
 *     `can_use_tool` control requests until the result ends the run.
 *
 * Therefore the returned async iterable does NOT need to stay open while the
 * result arrives: when the SDK has in-process MCP tools, hooks or canUseTool
 * it waits for the run to end before closing stdin, even though our generator
 * yields one message and immediately finishes. Without those callbacks,
 * closing stdin immediately after the last message is the normal single-turn
 * behavior.
 */

import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

const MIB = 1024 * 1024;

/** Maximum base64-encoded size of one image (Claude API vision docs). */
export const MAX_IMAGE_BASE64_BYTES = 10 * MIB;
/** Raw byte ceiling corresponding to MAX_IMAGE_BASE64_BYTES. */
export const MAX_IMAGE_BYTES = Math.floor(MAX_IMAGE_BASE64_BYTES / 4) * 3;
/** Conservative per-file ceiling for PDFs. */
export const MAX_PDF_BYTES = 32 * MIB;
/** Total raw bytes across all inlined attachments. */
export const MAX_TOTAL_ATTACHMENT_BYTES = 32 * MIB;

export type PromptMediaType =
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp"
  | "application/pdf";

export interface PromptAttachment {
  /** Workspace path, e.g. `uploads/1700000000.000100/photo.png`. */
  name: string;
  /** Claimed mimetype from Slack; untrusted, never used to choose the block. */
  mimetype: string;
  data: Buffer | Uint8Array;
}

export interface SkippedAttachment {
  name: string;
  reason: string;
}

export interface PromptContentResult {
  /**
   * A plain string when no attachments were inlined, otherwise a one-shot
   * async iterable yielding one SDKUserMessage (compatible with options.resume).
   */
  prompt: string | AsyncIterable<SDKUserMessage>;
  /** Files that were not inlined, with human-readable reasons. */
  skipped: SkippedAttachment[];
  /** Workspace names that became image/document blocks, in order. */
  inlined: string[];
}

type PromptContentBlock = Exclude<SDKUserMessage["message"]["content"], string>[number];

function startsWithBytes(data: Uint8Array, bytes: readonly number[], offset = 0): boolean {
  if (data.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) {
    if (data[offset + i] !== bytes[i]) return false;
  }
  return true;
}

function startsWithAscii(data: Uint8Array, text: string, offset = 0): boolean {
  if (data.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (data[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/** Detect a supported type from file bytes. The claimed mimetype is ignored. */
export function detectAttachmentType(data: Buffer | Uint8Array): PromptMediaType | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length === 0) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  // GIF: GIF87a or GIF89a
  if (startsWithAscii(bytes, "GIF87a") || startsWithAscii(bytes, "GIF89a")) return "image/gif";
  // WebP: RIFF....WEBP
  if (
    startsWithAscii(bytes, "RIFF") &&
    bytes.length >= 12 &&
    startsWithAscii(bytes, "WEBP", 8)
  ) {
    return "image/webp";
  }
  // PDF: %PDF-
  if (startsWithAscii(bytes, "%PDF-")) return "application/pdf";

  return null;
}

function sanitizeName(raw: unknown): string {
  if (typeof raw !== "string") return "attachment";
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) return "attachment";
  return cleaned.length > 200 ? `${cleaned.slice(0, 199)}…` : cleaned;
}

function sanitizeClaimedMime(raw: unknown): string {
  if (typeof raw !== "string") return "unknown";
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (cleaned.length === 0) return "unknown";
  return cleaned.length > 100 ? `${cleaned.slice(0, 99)}…` : cleaned;
}

function formatSize(bytes: number): string {
  if (bytes >= MIB) return `${(bytes / MIB).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function toBuffer(data: unknown): Buffer | null {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data);
  return null;
}

/**
 * Turn a text prompt and its attachments into SDK input. Returns a string when
 * there are no content blocks, otherwise a one-shot async iterable yielding a
 * single SDKUserMessage. Skipped/non-inline attachments are mentioned by their
 * workspace path in the text.
 */
export function buildPromptContent(
  text: string,
  attachments: readonly PromptAttachment[] = [],
): PromptContentResult {
  const baseText = typeof text === "string" ? text : "";
  const blocks: PromptContentBlock[] = [];
  const skipped: SkippedAttachment[] = [];
  const inlined: string[] = [];
  let totalBytes = 0;

  for (const attachment of attachments) {
    const name = sanitizeName(attachment?.name);
    const claimed = sanitizeClaimedMime(attachment?.mimetype);
    const data = toBuffer(attachment?.data);
    if (data === null) {
      skipped.push({ name, reason: "attachment data was not readable" });
      continue;
    }

    const type = detectAttachmentType(data);
    if (type === null) {
      skipped.push({
        name,
        reason: `file contents are not a supported image or PDF (claimed mimetype: ${claimed})`,
      });
      continue;
    }

    const isPdf = type === "application/pdf";
    const perFileLimit = isPdf ? MAX_PDF_BYTES : MAX_IMAGE_BYTES;
    if (data.byteLength > perFileLimit) {
      const what = isPdf ? "PDF" : "Image";
      skipped.push({
        name,
        reason: `${what} is ${formatSize(data.byteLength)}, over the ${formatSize(perFileLimit)} per-file limit`,
      });
      continue;
    }

    if (totalBytes + data.byteLength > MAX_TOTAL_ATTACHMENT_BYTES) {
      skipped.push({
        name,
        reason: `attachments would exceed the ${formatSize(MAX_TOTAL_ATTACHMENT_BYTES)} total size limit`,
      });
      continue;
    }

    const base64 = data.toString("base64");
    if (!isPdf && base64.length > MAX_IMAGE_BASE64_BYTES) {
      skipped.push({
        name,
        reason: `image is over the ${formatSize(MAX_IMAGE_BASE64_BYTES)} base64 per-image limit`,
      });
      continue;
    }

    totalBytes += data.byteLength;
    inlined.push(name);

    if (isPdf) {
      blocks.push({
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: base64,
        },
      });
    } else {
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: type,
          data: base64,
        },
      });
    }
  }

  const notices = skipped.map(
    (entry) => `- ${entry.name} (not attached inline; stays in your workspace: ${entry.reason})`,
  );
  const finalText = [
    baseText.trimEnd(),
    notices.length > 0
      ? [
          "Some attachments were not attached inline. Their workspace paths are still available (use Read if needed):",
          ...notices,
        ].join("\n")
      : "",
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");

  if (blocks.length === 0) {
    return { prompt: finalText, skipped, inlined };
  }

  const content: PromptContentBlock[] = [...blocks];
  if (finalText.length > 0) content.push({ type: "text", text: finalText });

  const message: SDKUserMessage = {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    session_id: "",
  };

  // A fresh one-shot iterable per call: safe for a single query()/resume run
  // (see the header comment for why it does not need to stay open).
  async function* oneShot(): AsyncGenerator<SDKUserMessage> {
    yield message;
  }

  return { prompt: oneShot(), skipped, inlined };
}
