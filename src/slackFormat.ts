import { redact } from "./redact.js";

/**
 * Minimal Markdown -> Slack mrkdwn conversion plus chunking.
 *
 * Only the constructs that actually show up in Claude's answers are handled:
 * fenced code, inline code, headings, links, bold, strikethrough. Code is
 * stashed before any rewriting so its contents are never mangled.
 */

/**
 * Slack hard-limits a message's plain `text` at 40k characters, but a wall of
 * mrkdwn that size is unreadable and Slack's clients start folding it long
 * before that. We post plain `text` (never a section block), so ~3900 is the
 * comfortable, safe per-message budget: under the 4000-character section limit
 * that applies if this ever moves into blocks, and short enough to stay one
 * glance.
 *
 * (@slack/types does offer a `markdown` block with a 12k limit, but it targets
 * AI-app message surfaces; switching every answer to blocks would only pay off
 * if Slack accepts that block in every DM and channel thread, which is exactly
 * what we cannot verify from here.)
 */
export const SLACK_SAFE_LIMIT = 3900;

const PLACEHOLDER_OPEN = "\uE000";
const PLACEHOLDER_CLOSE = "\uE001";

interface Stash {
  parts: string[];
}

function stashPart(stash: Stash, text: string): string {
  stash.parts.push(text);
  return `${PLACEHOLDER_OPEN}${stash.parts.length - 1}${PLACEHOLDER_CLOSE}`;
}

function restore(stash: Stash, text: string): string {
  return text.replace(
    new RegExp(`${PLACEHOLDER_OPEN}(\\d+)${PLACEHOLDER_CLOSE}`, "g"),
    (_match, index: string) => stash.parts[Number(index)] ?? "",
  );
}

/**
 * Convert basic Markdown to Slack mrkdwn.
 *
 * - `**bold**` / `__bold__`  -> `*bold*`
 * - `[text](url)`           -> `<url|text>`
 * - `# heading`             -> `*heading*`
 * - `~~strike~~`            -> `~strike~`
 * - fenced and inline code are left byte-for-byte intact
 */
export function markdownToMrkdwn(markdown: string): string {
  const stash: Stash = { parts: [] };
  let out = markdown.replace(/\r\n/g, "\n");

  // 1. Fenced code blocks first (they may contain backticks, #, *, links...).
  out = out.replace(/```[\s\S]*?(?:```|$)/g, (block) => stashPart(stash, block));

  // 2. Inline code spans.
  out = out.replace(/`[^`\n]+`/g, (span) => stashPart(stash, span));

  // 3. Links. Do this before bold so link text containing ** stays intact.
  out = out.replace(
    /\[([^\]\n]+)\]\(\s*(<[^>\n]+>|[^)\s]+)\s*\)/g,
    (_match, label: string, url: string) => {
      const cleanUrl = url.startsWith("<") && url.endsWith(">") ? url.slice(1, -1) : url;
      return `<${cleanUrl}|${label}>`;
    },
  );

  // 4. Headings (ATX style only).
  out = out.replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, (_m, title: string) => `*${title.trim()}*`);

  // 5. Bold.
  out = out.replace(/\*\*([^*\n]+?)\*\*/g, "*$1*");
  out = out.replace(/__([^_\n]+?)__/g, "*$1*");

  // 6. Strikethrough.
  out = out.replace(/~~([^~\n]+?)~~/g, "~$1~");

  return restore(stash, out);
}

interface FenceState {
  inside: boolean;
  lang: string;
}

/** Inspect a chunk and report whether it ends inside an open code fence. */
function fenceState(text: string): FenceState {
  let inside = false;
  let lang = "";

  for (const line of text.split("\n")) {
    const match = /^\s*```(.*)$/.exec(line);
    if (!match) continue;
    if (!inside) {
      inside = true;
      lang = (match[1] ?? "").trim();
    } else {
      inside = false;
      lang = "";
    }
  }

  return { inside, lang };
}

const MIN_BREAK_RATIO = 0.4;

/** True when a chunk is only fence markers, i.e. an empty code block. */
function onlyFences(text: string): boolean {
  return !text
    .split("\n")
    .some((line) => line.trim().length > 0 && !/^\s*```/.test(line));
}

/** Pick a split index at or before `limit`, preferring paragraph breaks. */
function findCut(text: string, limit: number): number {
  const window = text.slice(0, limit);
  const floor = Math.floor(limit * MIN_BREAK_RATIO);

  const candidates = ["\n\n", "\n", " "];
  for (const separator of candidates) {
    const index = window.lastIndexOf(separator);
    if (index >= floor) {
      return index + separator.length;
    }
  }

  return limit;
}

/**
 * Split text into Slack-sized chunks, closing and reopening code fences at
 * chunk boundaries where possible.
 */
export function splitForSlack(
  text: string,
  limit: number = SLACK_SAFE_LIMIT,
): string[] {
  if (limit < 200) throw new Error("limit too small");

  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized.length <= limit) {
    // An answer that is nothing but an empty code fence has no content.
    return normalized.trim().length > 0 && !onlyFences(normalized) ? [normalized] : [];
  }

  const chunks: string[] = [];
  let rest = normalized;

  while (rest.length > limit) {
    const cut = findCut(rest, limit);
    let head = rest.slice(0, cut);
    let tail = rest.slice(cut);

    const state = fenceState(head);
    if (state.inside) {
      head = `${head.replace(/\s+$/, "")}\n\`\`\``;
      tail = `\`\`\`${state.lang}\n${tail.replace(/^\n+/, "")}`;
    }

    const cleaned = head.replace(/^\n+/, "").replace(/\s+$/, "");
    // Never emit a code block with nothing in it: fold a bare fence opener
    // into the next chunk instead.
    if (cleaned.length > 0 && !onlyFences(cleaned)) chunks.push(cleaned);

    rest = tail;

    // Safety valve: never loop forever on pathological input.
    if (chunks.length > 200) break;
  }

  const tailCleaned = rest.replace(/^\n+/, "").replace(/\s+$/, "");
  if (tailCleaned.length > 0 && !onlyFences(tailCleaned)) chunks.push(tailCleaned);

  return chunks;
}

/**
 * Build the exact chunks of a successful reply.
 *
 * Both the streaming path and the plain post path end here, so an answer looks
 * identical whether or not it streamed: redact, Markdown -> mrkdwn, split, and
 * one footer on the last message.
 */
export function replyChunks(
  text: string,
  footer: string,
  fallback = "(Claude returned an empty response.)",
): string[] {
  const mrkdwn = markdownToMrkdwn(redact(text));
  const trailer = footer.length > 0 ? `\n\n${footer}` : "";
  // Reserve the footer's room up front so the last chunk never exceeds the
  // per-message budget after it is appended.
  const limit = Math.max(200, SLACK_SAFE_LIMIT - trailer.length);
  const chunks = splitForSlack(mrkdwn, limit);
  const last = chunks.pop() ?? fallback;
  chunks.push(`${last}${trailer}`);
  return chunks;
}
