import { constants, promises as fs } from "node:fs";
import path from "node:path";

/**
 * Slack file uploads.
 *
 * The bot is root and the workspace belongs to the user's agent uid, so this
 * module is written (and unit-tested) with an attacker in mind:
 *
 *   - names are sanitized: no separators, no "..", no control characters
 *   - the per-message directory is created with mkdir() (fails if it exists)
 *   - files are opened O_CREAT|O_EXCL|O_NOFOLLOW, so a pre-planted symlink or
 *     hardlink at the destination makes the write fail instead of following it
 *   - the bot never follows a symlink while writing or chowning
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

/**
 * Create `<uploadsRoot>/<ts>` exactly once. Returns the directory. Throws when
 * it already exists, is not a directory, or is not owned by this process.
 */
export async function createUploadDir(
  uploadsRoot: string,
  ts: string,
): Promise<string> {
  if (!isSafeSlackTs(ts)) throw new Error("Invalid message timestamp");

  const dir = path.join(uploadsRoot, ts);

  // Non-recursive: fails with EEXIST, never reuses (or follows) an existing path.
  await fs.mkdir(dir, { mode: 0o700 });

  const info = await fs.lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("Upload path is not a real directory");
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid !== null && info.uid !== uid) {
    throw new Error("Upload directory is not owned by this process");
  }

  return dir;
}

/**
 * Write `data` to `dir/name` without ever following an existing symlink.
 * Returns the absolute path.
 */
export async function safeWriteFile(
  dir: string,
  name: string,
  data: Buffer,
  mode = 0o600,
): Promise<string> {
  const safeName = sanitizeFilename(name);
  const target = path.join(dir, safeName);

  if (path.dirname(target) !== dir) {
    throw new Error("Refusing to write outside the upload directory");
  }

  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);

  // O_EXCL|O_NOFOLLOW: a symlink or pre-existing file makes this fail.
  const handle = await fs.open(target, flags, mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }

  await fs.chmod(target, mode).catch(() => undefined);
  return target;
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
}

export interface CollectUploadsOptions {
  /** Per-user workspace (absolute). */
  workspaceDir: string;
  /** Timestamp of the triggering Slack message. */
  ts: string;
  files: SlackFileLike[];
  token: string;
  /** uid/gid the downloaded files are handed to. */
  uid: number;
  maxFiles?: number;
  maxBytes?: number;
}

export interface CollectUploadsResult {
  saved: SavedUpload[];
  /** Human-readable notes about skipped files, safe to show to the user. */
  notes: string[];
}

/**
 * Download the files of one Slack message into `<workspace>/uploads/<ts>/`.
 *
 * `ensureAgentDirs()` created the bot-owned `<workspace>/uploads` directory;
 * this adds a fresh per-message child and hands both it and the files to the
 * agent uid (files 0600, directory `<uid>:0` 0710 so only that uid can enter).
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

  const uploadsRoot = path.join(options.workspaceDir, "uploads");

  // The agent owns the workspace and could have renamed uploads/ between
  // ensureAgentDirs() and now; never follow whatever is there.
  const uploadsInfo = await fs.lstat(uploadsRoot);
  const selfUid = typeof process.getuid === "function" ? process.getuid() : null;
  if (
    !uploadsInfo.isDirectory() ||
    uploadsInfo.isSymbolicLink() ||
    (selfUid !== null && uploadsInfo.uid !== selfUid)
  ) {
    throw new Error("Refusing to use an unexpected uploads directory");
  }

  const dir = await createUploadDir(uploadsRoot, options.ts);
  const taken = new Set<string>();

  try {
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
        data = await downloadSlackFile(url, options.token, maxBytes);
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
      let target: string;
      try {
        target = await safeWriteFile(dir, name, data, 0o600);
      } catch {
        notes.push(`Skipped "${name}": the upload directory was not writable.`);
        continue;
      }

      if (typeof process.getuid === "function" && process.getuid() === 0) {
        await fs.lchown(target, options.uid, options.uid).catch(() => undefined);
      }

      saved.push({
        relPath: `uploads/${options.ts}/${name}`,
        mimetype: file.mimetype ?? "application/octet-stream",
        size: data.byteLength,
      });
    }
  } finally {
    // Hand only the finished directory to the user; the bot cannot write into
    // it afterwards (that is intentional). chmod comes before chown: afterwards
    // the bot no longer owns it (and has no CAP_FOWNER).
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      await fs.chmod(dir, 0o710).catch(() => undefined);
      await fs.lchown(dir, options.uid, 0).catch(() => undefined);
    }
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
