import { putUploadAsAgent } from "./privileges.js";

/**
 * Slack file uploads.
 *
 * The bot is root and the workspace belongs to the user's agent uid, which can
 * rename and replace anything inside it at any moment. So the bot never writes
 * there itself:
 *
 *   - names are sanitized: no separators, no "..", no control characters
 *   - each file is downloaded into memory (size-capped) and handed to a short
 *     helper that runs as the user's own uid (privileges.runAsAgent), with the
 *     bytes on stdin; the helper creates uploads/<ts>/ as ordinary user-owned
 *     directories and opens the file O_CREAT|O_EXCL|O_NOFOLLOW
 *   - root performs no path-based mkdir, write, chown or chmod beneath the
 *     workspace, so there is no window to redirect it with a symlink
 */

export const MAX_FILES_PER_MESSAGE = 10;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;

const MAX_NAME_BYTES = 80;
const FALLBACK_NAME = "file";
const MAX_REDIRECTS = 5;

export interface SlackFileLike {
  id?: string;
  name?: string;
  title?: string;
  mimetype?: string;
  filetype?: string;
  size?: number;
  url_private?: string;
  url_private_download?: string;
}

/** Sanitize an untrusted Slack filename into one safe path component. */
export function sanitizeFilename(raw: string, fallback = FALLBACK_NAME): string {
  let name = (raw ?? "").normalize("NFC");

  // Control characters, bidi overrides and zero-width formatting characters.
  name = name.replace(/\p{Cc}/gu, "");
  name = name.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, "");

  // Path separators and Windows drive tricks.
  name = name.replace(/[/\\]/g, "_");

  // No parent-directory hops anywhere in the name.
  name = name.replace(/\.{2,}/g, "_");

  // Collapse whitespace so the name stays one line.
  name = name.replace(/\s+/g, " ").trim();

  // A leading dot would make it hidden (and "." / ".." must never survive).
  name = name.replace(/^[.]+/, "");
  name = name.replace(/[. ]+$/, "");

  // A name that is only punctuation/separators ("/", "...", "_") is useless.
  if (name.length === 0 || !/[\p{L}\p{N}]/u.test(name)) name = fallback;

  if (Buffer.byteLength(name, "utf8") > MAX_NAME_BYTES) {
    const dot = name.lastIndexOf(".");
    const extension =
      dot > 0 && name.length - dot <= 11 ? name.slice(dot) : "";
    const base = extension ? name.slice(0, dot) : name;
    const budget = MAX_NAME_BYTES - Buffer.byteLength(extension, "utf8");
    // Truncate by code point so a surrogate pair is never split.
    const points = Array.from(base);
    let truncated = points.join("");
    while (points.length > 0 && Buffer.byteLength(truncated, "utf8") > budget) {
      points.pop();
      truncated = points.join("");
    }
    name = `${truncated || fallback}${extension}`;
  }

  return name;
}

/** Append -2, -3, ... until the name is not in `taken` (and record it). */
export function uniqueFilename(name: string, taken: Set<string>): string {
  let candidate = name;
  let counter = 2;
  while (taken.has(candidate)) {
    const dot = name.lastIndexOf(".");
    const extension = dot > 0 ? name.slice(dot) : "";
    const base = dot > 0 ? name.slice(0, dot) : name;
    candidate = `${base}-${counter}${extension}`;
    counter += 1;
  }
  taken.add(candidate);
  return candidate;
}

/** Slack message ts values: "<seconds>.<microseconds>". */
export function isSafeSlackTs(ts: string): boolean {
  return /^[0-9]{1,20}\.[0-9]{1,10}$/.test(ts);
}

function isSlackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "slack.com" || host.endsWith(".slack.com");
}

/**
 * Fetch a Slack-hosted file, sending the bot token only to slack.com hosts.
 * Redirects are followed manually so the Authorization header is never
 * forwarded to a third-party host.
 */
export async function downloadSlackFile(
  url: string,
  token: string,
  maxBytes: number = MAX_FILE_BYTES,
): Promise<Buffer> {
  let current = url;
  let parsed: URL;
  try {
    parsed = new URL(current);
  } catch {
    throw new Error("Invalid file URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Unsupported file URL protocol");
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const target = new URL(current);
    const headers: Record<string, string> = {};
    if (isSlackHost(target.hostname)) headers.Authorization = `Bearer ${token}`;

    const response = await fetch(current, {
      headers,
      redirect: "manual",
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Redirect without a Location header");
      current = new URL(location, current).toString();
      continue;
    }

    if (!response.ok) {
      throw new Error(`Slack returned HTTP ${response.status} for the file`);
    }

    const declared = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error("File is larger than the limit");
    }

    const chunks: Buffer[] = [];
    let total = 0;

    if (!response.body) throw new Error("Empty response body");
    for await (const chunk of response.body) {
      const buffer = Buffer.from(chunk as Uint8Array);
      total += buffer.byteLength;
      if (total > maxBytes) throw new Error("File is larger than the limit");
      chunks.push(buffer);
    }

    return Buffer.concat(chunks);
  }

  throw new Error("Too many redirects while downloading the file");
}

export interface SavedUpload {
  /** Path relative to the workspace, e.g. `uploads/1700000000.000100/a.png`. */
  relPath: string;
  mimetype: string;
  size: number;
  /** The downloaded bytes, kept only in memory for promptContent inline blocks. */
  data?: Buffer;
}

export interface CollectUploadsOptions {
  /** Per-user workspace (absolute). */
  workspaceDir: string;
  /** Timestamp of the triggering Slack message. */
  ts: string;
  files: SlackFileLike[];
  token: string;
  /** Agent uid the files are written as (via the helper, never by root). */
  uid: number;
  maxFiles?: number;
  maxBytes?: number;
  /** Test seam: replaces the network download. */
  download?: (url: string, token: string, maxBytes: number) => Promise<Buffer>;
  /** Called with the underlying error when a file could not be written. */
  onWriteError?: (err: unknown) => void;
}

export interface CollectUploadsResult {
  saved: SavedUpload[];
  /** Human-readable notes about skipped files, safe to show to the user. */
  notes: string[];
}

/**
 * Download the files of one Slack message into `<workspace>/uploads/<ts>/`.
 *
 * Each file is fetched into memory (capped), then written by the per-user
 * helper as the agent uid. The resulting directories and files belong to that
 * uid (directories 0700, files 0600), so the agent can read and manage them.
 */
export async function collectUploads(
  options: CollectUploadsOptions,
): Promise<CollectUploadsResult> {
  const maxFiles = options.maxFiles ?? MAX_FILES_PER_MESSAGE;
  const maxBytes = options.maxBytes ?? MAX_FILE_BYTES;
  const notes: string[] = [];
  const saved: SavedUpload[] = [];

  if (!isSafeSlackTs(options.ts)) throw new Error("Invalid message timestamp");

  const selected = options.files.slice(0, maxFiles);
  if (options.files.length > maxFiles) {
    notes.push(
      `Only the first ${maxFiles} attachments were saved; ${options.files.length - maxFiles} were ignored.`,
    );
  }

  const taken = new Set<string>();

  for (const file of selected) {
    const label = file.name ?? file.title ?? file.id ?? "file";
    const size = typeof file.size === "number" ? file.size : 0;

    if (size > maxBytes) {
      notes.push(
        `Skipped "${sanitizeFilename(label)}": ${formatBytes(size)} is over the ${formatBytes(maxBytes)} limit.`,
      );
      continue;
    }

    const url = file.url_private_download ?? file.url_private;
    if (!url) {
      notes.push(`Skipped "${sanitizeFilename(label)}": Slack sent no download URL.`);
      continue;
    }

    let data: Buffer;
    try {
      data = await (options.download ?? downloadSlackFile)(url, options.token, maxBytes);
    } catch (err) {
      notes.push(
        `Skipped "${sanitizeFilename(label)}": ${describeDownloadError(err)}.`,
      );
      continue;
    }

    if (data.byteLength > maxBytes) {
      notes.push(
        `Skipped "${sanitizeFilename(label)}": over the ${formatBytes(maxBytes)} limit.`,
      );
      continue;
    }

    const name = uniqueFilename(sanitizeFilename(label), taken);
    try {
      await putUploadAsAgent({
        uid: options.uid,
        workspaceDir: options.workspaceDir,
        ts: options.ts,
        name,
        data,
      });
    } catch (err) {
      options.onWriteError?.(err);
      notes.push(`Skipped "${name}": it could not be saved to your workspace.`);
      continue;
    }

    saved.push({
      relPath: `uploads/${options.ts}/${name}`,
      mimetype: file.mimetype ?? "application/octet-stream",
      size: data.byteLength,
      data,
    });
  }

  return { saved, notes };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function describeDownloadError(err: unknown): string {
  const message = err instanceof Error ? err.message : "download failed";
  // Never echo a URL (it contains a signed token).
  return message.replace(/https?:\/\/\S+/g, "[url]");
}
