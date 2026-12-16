/**
 * Skills.
 *
 * Bundled skills ship in the image, root-owned and agent-readable
 * (`/app/plugins/slack-skills`, a local Claude Code plugin with
 * `skills/<name>/SKILL.md`). The bot loads it explicitly through
 * `Options.plugins` for every run.
 *
 * Users can add their own plain `skills/<name>/SKILL.md` folders inside their
 * workspace. The bot builds a root-owned, agent-readable plugin directory whose
 * `skills` entry is a symlink to that user's workspace `skills/` directory, and
 * passes it only for that user's runs. The manifest, `.claude-plugin/` and hook
 * surface are root-owned (the agent cannot write beside `skills/`), and
 * `settingSources: []` + `skipMcpDiscovery: true` mean workspace settings,
 * `.mcp.json` and plugin MCP config are never loaded. Hooks are not loaded
 * either because the root-owned plugin has no hooks directory or hooks.json and
 * the user cannot create one outside the symlink.
 */

import { spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";

import type { SdkPluginConfig } from "@anthropic-ai/claude-agent-sdk";

import { setprivCapabilityArgs } from "./agentCaps.js";
import {
  MODEL_DEFAULT_KEYWORD,
  matchAllowedModel,
  normalizeModel,
} from "./models.js";
import { agentSandboxAvailable, agentStateDir } from "./privileges.js";
import { SETPRIV_BINARY } from "./fileRead.js";

export const BUNDLED_PLUGIN_NAME = "slack-skills";
export const DEFAULT_BUNDLED_PLUGIN_DIR = "/app/plugins/slack-skills";
export const USER_SKILLS_DIRNAME = "skills";
export const MAX_USER_SKILLS = 50;
export const MAX_SKILL_FRONTMATTER_BYTES = 16 * 1024;

export interface SkillInfo {
  name: string;
  description: string;
  source: "bundled" | "user";
  /**
   * A `model:` frontmatter value, when the skill declares one. The CLI honours
   * it for that skill's execution, so it is checked against ALLOWED_MODELS
   * before the user's skills plugin is loaded.
   */
  model?: string;
}

export function bundledPluginDir(): string {
  const override = process.env.BUNDLED_SKILLS_DIR?.trim();
  if (override) return path.resolve(override);
  if (existsSync(DEFAULT_BUNDLED_PLUGIN_DIR)) return DEFAULT_BUNDLED_PLUGIN_DIR;
  return path.resolve("plugins", BUNDLED_PLUGIN_NAME);
}

export function bundledPluginConfig(): SdkPluginConfig | null {
  const dir = bundledPluginDir();
  if (!existsSync(path.join(dir, ".claude-plugin", "plugin.json"))) return null;
  return { type: "local", path: dir, skipMcpDiscovery: true };
}

function parseSkillMarkdown(markdown: string, fallbackName: string): SkillInfo {
  let name = fallbackName;
  let description = "";
  let model = "";
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (match) {
    for (const line of (match[1] ?? "").split(/\r?\n/)) {
      const field = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)\s*$/.exec(line);
      if (!field) continue;
      const key = (field[1] ?? "").toLowerCase();
      let value = (field[2] ?? "").trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (key === "name" && value.length > 0) name = value.slice(0, 80);
      if (key === "description" && value.length > 0) description = value.slice(0, 300);
      if (key === "model" && value.length > 0) model = value.slice(0, 100);
    }
  }
  return {
    name: name.replace(/[\u0000-\u001f\u007f]/g, "").trim() || fallbackName,
    description: description.replace(/[\u0000-\u001f\u007f]/g, "").trim(),
    source: "bundled",
    ...(model.length > 0
      ? { model: model.replace(/[\u0000-\u001f\u007f]/g, "").trim() }
      : {}),
  };
}

/** Read the bundled plugin's skills (root-owned files the bot can read). */
export async function listBundledSkills(): Promise<SkillInfo[]> {
  const root = path.join(bundledPluginDir(), "skills");
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills: SkillInfo[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    try {
      const markdown = await fs.readFile(path.join(root, entry.name, "SKILL.md"), "utf8");
      skills.push({
        ...parseSkillMarkdown(markdown.slice(0, MAX_SKILL_FRONTMATTER_BYTES), entry.name),
        source: "bundled",
      });
    } catch {
      /* skip malformed skill */
    }
  }
  return skills;
}

/**
 * Per-uid serialisation for plugin setup. Two concurrent runs of the same user
 * must not race on the same directory (that is what made this throw EEXIST);
 * different users still build in parallel.
 */
const pluginLocks = new Map<number, Promise<unknown>>();

function withUidLock<T>(uid: number, fn: () => Promise<T>): Promise<T> {
  const previous = pluginLocks.get(uid) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.catch(() => undefined);
  pluginLocks.set(uid, settled);
  void settled.then(() => {
    if (pluginLocks.get(uid) === settled) pluginLocks.delete(uid);
  });
  return run;
}

async function pluginRootIsCurrent(root: string, userSkills: string): Promise<boolean> {
  try {
    const link = await fs.lstat(path.join(root, "skills"));
    if (!link.isSymbolicLink()) return false;
    const target = await fs.readlink(path.join(root, "skills"));
    if (path.resolve(root, target) !== path.resolve(userSkills)) return false;
    const manifest = await fs.readFile(
      path.join(root, ".claude-plugin", "plugin.json"),
      "utf8",
    );
    const parsed = JSON.parse(manifest) as { name?: unknown };
    return typeof parsed.name === "string" && parsed.name.startsWith("user-skills-");
  } catch {
    return false;
  }
}

/**
 * Build/refresh this user's plugin directory. Returns null when the user has no
 * `skills/` directory (the previous plugin root, if any, is removed so stale
 * skills are not loaded).
 *
 * Concurrency and atomicity:
 *
 *  - setup for one uid is serialised through `withUidLock`, so two runs of the
 *    same user can never interleave their file operations (the EEXIST bug);
 *  - when the existing root already points at this user's `skills/` directory
 *    it is reused as-is, so a run that is already starting up keeps the plugin
 *    it resolved;
 *  - otherwise a complete plugin is built in a temporary sibling directory and
 *    swapped in with two renames. A concurrent reader sees either the old root
 *    or the new one, never a half-written tree.
 *
 * Root-owned plugin directory. `agent-state` and `agent-state/plugins` are
 * root-owned 0755 parents that no agent uid can write to, so everything the bot
 * creates here is root-controlled; the only agent-writable path is the `skills`
 * symlink target inside the user's own workspace, which root never writes
 * through. `fs.rm` removes that symlink, never follows it.
 */
async function ensureUserSkillsPluginLocked(args: {
  uid: number;
  workspaceDir: string;
  log?: (message: string) => void;
  /** Models the bot's policy allows (a skill's `model:` must be one of them). */
  allowedModels?: readonly string[];
}): Promise<SdkPluginConfig | null> {
  const root = path.join(agentStateDir(), "plugins", String(args.uid));
  const userSkills = path.join(args.workspaceDir, USER_SKILLS_DIRNAME);

  let usable = false;
  try {
    const info = await fs.lstat(userSkills);
    usable = info.isDirectory() && !info.isSymbolicLink();
  } catch {
    usable = false;
  }

  if (!usable) {
    await removePluginRoot(root);
    return null;
  }

  // A skill's `model:` frontmatter is honoured by the CLI, which could select a
  // model outside ALLOWED_MODELS. User skills are only loaded when every model
  // they declare is allowed (see skillsModelCheck).
  if (args.allowedModels !== undefined) {
    const check = await userSkillModelsAllowed({
      uid: args.uid,
      workspaceDir: args.workspaceDir,
      allowedModels: args.allowedModels,
    });
    if (!check.ok) {
      args.log?.(`personal skills not loaded for uid ${args.uid}: ${check.reason}`);
      await removePluginRoot(root);
      return null;
    }
  }

  if (await pluginRootIsCurrent(root, userSkills)) {
    return { type: "local", path: root, skipMcpDiscovery: true };
  }

  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const staging = `${root}.new-${suffix}`;
  const manifest = {
    name: `user-skills-${args.uid}`,
    version: "1.0.0",
    description: "Personal skills from this user's workspace",
  };
  try {
    await fs.mkdir(path.join(staging, ".claude-plugin"), { recursive: true, mode: 0o755 });
    await fs.symlink(userSkills, path.join(staging, "skills"));
    await fs.writeFile(
      path.join(staging, ".claude-plugin", "plugin.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { mode: 0o644 },
    );
    await chmodTreeReadOnly(staging);
    await fs.chmod(path.join(staging, ".claude-plugin", "plugin.json"), 0o644).catch(
      () => undefined,
    );

    // Swap the completed tree into place. An old root is moved aside first so
    // the rename into a non-empty destination never has to merge directories.
    const previous = `${root}.old-${suffix}`;
    let hadPrevious = false;
    try {
      await fs.rename(root, previous);
      hadPrevious = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    try {
      await fs.rename(staging, root);
    } catch (err) {
      if (hadPrevious) await fs.rename(previous, root).catch(() => undefined);
      throw err;
    }
    if (hadPrevious) await removePluginRoot(previous);
  } finally {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }

  args.log?.(`loaded personal skills plugin for uid ${args.uid}`);
  return { type: "local", path: root, skipMcpDiscovery: true };
}

/** Build/refresh this user's plugin directory (serialised per uid). */
export async function ensureUserSkillsPlugin(args: {
  uid: number;
  workspaceDir: string;
  log?: (message: string) => void;
  allowedModels?: readonly string[];
}): Promise<SdkPluginConfig | null> {
  if (!Number.isInteger(args.uid) || args.uid < 20000 || args.uid > 59999) return null;
  return withUidLock(args.uid, () => ensureUserSkillsPluginLocked(args));
}

async function removePluginRoot(root: string): Promise<void> {
  try {
    await fs.chmod(root, 0o700).catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

async function chmodTreeReadOnly(root: string): Promise<void> {
  await fs.chmod(root, 0o755).catch(() => undefined);
  for (const sub of [".claude-plugin", "skills"]) {
    const target = path.join(root, sub);
    try {
      const info = await fs.lstat(target);
      if (info.isSymbolicLink()) continue;
      await fs.chmod(target, sub === "skills" ? 0o755 : 0o755).catch(() => undefined);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Plugins for one run: bundled (always) plus this user's own plugin (if any).
 *
 * A failure while preparing the user's own skills never drops the bundled
 * plugin: the run keeps the shipped skills and loses only the personal ones.
 */
export async function pluginsForRun(args: {
  uid: number;
  workspaceDir: string;
  log?: (message: string) => void;
  allowedModels?: readonly string[];
}): Promise<SdkPluginConfig[]> {
  const plugins: SdkPluginConfig[] = [];
  const bundled = bundledPluginConfig();
  if (bundled) plugins.push(bundled);
  try {
    const user = await ensureUserSkillsPlugin(args);
    if (user) plugins.push(user);
  } catch (err) {
    args.log?.(
      `could not prepare personal skills for uid ${args.uid} (bundled skills still load): ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  return plugins;
}

export const USER_SKILLS_READER = [
  'const fs=require("node:fs"),path=require("node:path");',
  "const root=process.argv[1];",
  "let entries=[];",
  "try{entries=fs.readdirSync(root,{withFileTypes:true})}catch{process.exit(0)}",
  "const out=[];",
  "for(const e of entries.sort((a,b)=>a.name.localeCompare(b.name))){",
  " if(!e.isDirectory()||out.length>=50)continue;",
  " try{const buf=fs.readFileSync(path.join(root,e.name,'SKILL.md'));",
  " const md=buf.subarray(0,16384).toString('utf8');",
  " let name=e.name,desc='',model='';",
  " const m=/^---\\s*\\r?\\n([\\s\\S]*?)\\r?\\n---/.exec(md);",
  " if(m){for(const line of m[1].split(/\\r?\\n/)){",
  "  const f=/^\\s*([A-Za-z0-9_-]+)\\s*:\\s*(.*)\\s*$/.exec(line); if(!f)continue;",
  "  const k=f[1].toLowerCase();let v=f[2].trim();",
  "  if((v.startsWith('\"')&&v.endsWith('\"'))||(v.startsWith(\"'\")&&v.endsWith(\"'\")))v=v.slice(1,-1);",
  "  if(k==='name'&&v.length>0)name=v.slice(0,80);",
  "  if(k==='description'&&v.length>0)desc=v.slice(0,300);",
  "  if(k==='model'&&v.length>0)model=v.slice(0,100);",
  " }}",
  " out.push({name:name.replace(/[\\u0000-\\u001f\\u007f]/g,'').trim()||e.name,description:desc.replace(/[\\u0000-\\u001f\\u007f]/g,'').trim(),model:model.replace(/[\\u0000-\\u001f\\u007f]/g,'').trim(),source:'user'});",
  " }catch{}",
  "}",
  "process.stdout.write(JSON.stringify(out));",
].join("");

/** List a user's workspace skills as that user's uid (the bot cannot read the workspace). */
export async function listUserSkills(args: {
  workspaceDir: string;
  uid: number;
}): Promise<SkillInfo[] | null> {
  const root = path.join(args.workspaceDir, USER_SKILLS_DIRNAME);
  if (!agentSandboxAvailable()) {
    // Local development: the bot runs as the same uid, with the same checks.
    let entries;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      return [];
    }
    const skills: SkillInfo[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || skills.length >= MAX_USER_SKILLS) continue;
      try {
        const markdown = await fs.readFile(path.join(root, entry.name, "SKILL.md"), "utf8");
        const parsed = parseSkillMarkdown(
          markdown.slice(0, MAX_SKILL_FRONTMATTER_BYTES),
          entry.name,
        );
        skills.push({ ...parsed, source: "user" });
      } catch {
        /* skip */
      }
    }
    return skills;
  }
  if (!existsSync(SETPRIV_BINARY)) return null;

  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const done = (value: SkillInfo[] | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const child = spawn(
      SETPRIV_BINARY,
      [
        `--reuid=${args.uid}`,
        `--regid=${args.uid}`,
        "--clear-groups",
        ...setprivCapabilityArgs(),
        "--no-new-privs",
        "--",
        process.execPath,
        "-e",
        USER_SKILLS_READER,
        root,
      ],
      {
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 15_000,
        killSignal: "SIGKILL",
      },
    );
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 64_000) stdout += chunk.toString("utf8");
    });
    child.on("error", () => done(null));
    child.on("close", (code) => {
      if (code !== 0) return done(null);
      try {
        const parsed = JSON.parse(stdout) as unknown;
        if (!Array.isArray(parsed)) return done(null);
        done(
          parsed.slice(0, MAX_USER_SKILLS).map((item) => {
            const model = String((item as { model?: unknown }).model ?? "").slice(0, 100);
            return {
              name: String((item as { name?: unknown }).name ?? "skill").slice(0, 80),
              description: String(
                (item as { description?: unknown }).description ?? "",
              ).slice(0, 300),
              source: "user" as const,
              ...(model.length > 0 ? { model } : {}),
            };
          }),
        );
      } catch {
        done(null);
      }
    });
  });
}

export type SkillModelCheck = { ok: true } | { ok: false; reason: string };

/**
 * Enforce ALLOWED_MODELS for user skills.
 *
 * Claude Code honours a skill's `model:` frontmatter for that skill's run, so a
 * personal `skills/<name>/SKILL.md` could otherwise pick a model the operator
 * did not allow. Every declared model must resolve inside the policy (an alias
 * such as `opus` is resolved first); if one does not, the user's skills plugin
 * is not loaded for that run and the reason is logged. `default` means "inherit
 * the session model" and is allowed.
 *
 * The bundled plugin is root-owned and part of the image, so it is not subject
 * to this check.
 */
export async function userSkillModelsAllowed(args: {
  uid: number;
  workspaceDir: string;
  allowedModels: readonly string[];
}): Promise<SkillModelCheck> {
  const skills = await listUserSkills({
    workspaceDir: args.workspaceDir,
    uid: args.uid,
  });
  // Unreadable skills fail closed: without the frontmatter we cannot prove the
  // policy holds.
  if (skills === null) {
    return { ok: false, reason: "the skills directory could not be read" };
  }
  for (const skill of skills) {
    const declared = skill.model?.trim();
    if (!declared) continue;
    const normalized = normalizeModel(declared);
    if (normalized === MODEL_DEFAULT_KEYWORD) continue;
    const allowed =
      normalized === null ? null : matchAllowedModel(normalized, args.allowedModels);
    if (allowed === null) {
      return {
        ok: false,
        reason: `skill "${skill.name}" declares model "${declared}", which is not in ALLOWED_MODELS`,
      };
    }
  }
  return { ok: true };
}

function safeSkillLabel(value: string, max = 140): string {
  return value
    .replace(/[<>&*|`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function skillsListText(args: {
  bundled: readonly SkillInfo[];
  user: readonly SkillInfo[] | null;
}): string {
  const lines: string[] = ["*Skills*", "", "*Bundled*"];
  const describe = (skill: SkillInfo): string => {
    const name = safeSkillLabel(skill.name, 60);
    const description = safeSkillLabel(skill.description, 200);
    return `• \`${name}\`${description ? ` — ${description}` : ""}`;
  };
  if (args.bundled.length === 0) {
    lines.push("• none found");
  } else {
    for (const skill of args.bundled) {
      lines.push(describe(skill));
    }
  }
  lines.push("", "*Your workspace skills* (`skills/<name>/SKILL.md`)");
  if (args.user === null) {
    lines.push("• couldn't read your workspace skills this time");
  } else if (args.user.length === 0) {
    lines.push("• none yet — add `skills/<name>/SKILL.md` to your workspace and it loads on your runs");
  } else {
    for (const skill of args.user) {
      lines.push(describe(skill));
    }
  }
  return lines.join("\n");
}
