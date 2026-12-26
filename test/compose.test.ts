import "./keepAlive.js";
/**
 * Deployment configuration tests.
 *
 * The Coolify compose file must keep the same container hardening as the local
 * one, pass optional settings through without ever widening a default when the
 * value is empty, and never accept secrets through the environment.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { LogLevel } from "@slack/bolt";

import { parseDirectory, parseHttpPort, parseLogLevel, parseRuntimeConfig } from "../src/config.ts";
import { bundledPluginDir } from "../src/skills.ts";
import { agentStateDir } from "../src/privileges.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

type ComposeValue = string | string[];
type ComposeService = Map<string, ComposeValue>;

/** Minimal parser for the flat service maps used by these two compose files. */
function readService(file: string, name: string): ComposeService {
  const lines = readFileSync(path.join(ROOT, file), "utf8").split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `${file} has service ${name}`);

  const service: ComposeService = new Map();
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.length === 0 || /^\s*#/.test(line)) continue;
    // Next service or top-level key.
    if (/^  \S/.test(line) || /^\S/.test(line)) break;

    const scalar = /^    ([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (scalar === null) continue;
    const key = scalar[1]!;
    const inline = scalar[2]!.trim();
    if (inline.length > 0) {
      service.set(key, inline.replace(/^"(.*)"$/, "$1"));
      continue;
    }

    const items: string[] = [];
    for (index += 1; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (line.trim().length === 0 || /^\s*#/.test(line)) continue;
      const item = /^      - (.*)$/.exec(line);
      if (item === null) {
        index -= 1;
        break;
      }
      items.push(item[1]!.trim());
    }
    service.set(key, items);
  }
  return service;
}

/** Compose allows a quoted list item; compare the value it means. */
function unquoted(value: ComposeValue | undefined): string[] {
  const items = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return items.map((item) => item.replace(/^"(.*)"$/, "$1"));
}

const SECURITY_KEYS = [
  "read_only",
  "tmpfs",
  "user",
  "security_opt",
  "cap_drop",
  "cap_add",
  "init",
  "stop_grace_period",
  "mem_limit",
  "pids_limit",
  "restart",
] as const;

test("compose: Coolify keeps the exact security options of docker-compose.yml", () => {
  const local = readService("docker-compose.yml", "bot");
  const coolify = readService("docker-compose.coolify.yml", "bot");

  for (const key of SECURITY_KEYS) {
    assert.deepEqual(coolify.get(key), local.get(key), `${key} must match`);
  }

  // Check the important ones explicitly, so a matching-but-weakened pair fails.
  assert.equal(coolify.get("read_only"), "true");
  assert.equal(coolify.get("user"), "0:0");
  assert.deepEqual(coolify.get("security_opt"), ["no-new-privileges:true"]);
  assert.deepEqual(coolify.get("cap_drop"), ["ALL"]);
  assert.deepEqual(coolify.get("cap_add"), [
    "SETUID",
    "SETGID",
    "SETPCAP",
    "CHOWN",
  ]);
  assert.deepEqual(coolify.get("tmpfs"), ["/tmp:mode=1777,size=256m"]);
  assert.equal(coolify.get("stop_grace_period"), "30s");
});

test("compose: optional settings are empty-safe passthroughs and no secrets go in the environment", () => {
  const coolify = readService("docker-compose.coolify.yml", "bot");
  const environment = coolify.get("environment");
  assert.ok(Array.isArray(environment));

  const expected = new Set([
    "CLAUDE_MODEL",
    "ALLOWED_MODELS",
    "ALLOWED_SLACK_USER_IDS",
    "ADMIN_SLACK_USER_IDS",
    "ALLOWED_CREDENTIAL_TYPES",
    "MAX_CONCURRENT_RUNS",
    "MAX_CONCURRENT_RUNS_PER_USER",
    "INTERACTIVE_RUN_TIMEOUT_MINUTES",
    "SCHEDULED_RUN_TIMEOUT_MINUTES",
    "SHUTDOWN_WAIT_MS",
    "CHANNEL_INSTRUCTIONS_EDITORS",
    "SCHEDULES_ENABLED",
    "ACTIVITY_STEPS",
    "STREAM_RESPONSES",
    "STREAM_NATIVE",
    "STATS_FOOTER",
    "SHOW_COST",
    "AUTO_CLASSIFIER_MODEL",
    "BUNDLED_SKILLS_DIR",
    "LOG_LEVEL",
    // Slack's hosted MCP server (optional; a missing secret leaves it off).
    "SLACK_CLIENT_ID",
    "SLACK_OAUTH_REDIRECT_URL",
    "OAUTH_PORT",
    "PUBLIC_PATH_PREFIX",
  ]);

  const seen = new Set<string>();
  for (const entry of environment) {
    const match = /^([A-Z0-9_]+)=\$\{\1:-\}$/.exec(entry);
    assert.notEqual(match, null, `${entry} must be a \${VAR:-} passthrough`);
    seen.add(match![1]!);
  }
  assert.deepEqual([...seen].sort(), [...expected].sort());
  for (const name of seen) {
    assert.doesNotMatch(name, /TOKEN|SECRET|KEY|PASSWORD/i);
  }

  // The Slack client secret is a secret file, never an environment value: the
  // Coolify file mounts all of /srv/slack-claude-bot/secrets at /run/secrets, so
  // the default path works and a missing file only disables the feature.
  assert.equal(coolify.get("ports"), undefined, "Coolify publishes no host port");
  assert.deepEqual(unquoted(coolify.get("expose")), ["${OAUTH_PORT:-3000}"]);
  assert.deepEqual(coolify.get("secrets"), undefined);
});

test("compose: SOURCE_COMMIT arrives through Coolify's .env, never as an environment entry", () => {
  const coolify = readService("docker-compose.coolify.yml", "bot");
  const environment = coolify.get("environment");
  assert.ok(Array.isArray(environment));
  // A `${SOURCE_COMMIT...}` entry would make Coolify's compose parser create an
  // application variable of that name, and Coolify only injects its own
  // SOURCE_COMMIT while no such variable exists: the health route would then
  // never report the deployed commit.
  assert.deepEqual(
    environment.filter((entry) => entry.startsWith("SOURCE_COMMIT")),
    [],
    "SOURCE_COMMIT must not be listed under environment:",
  );
  // Coolify already passes its own .env to every compose service, so the file
  // must not declare an env_file of its own: that would only add a second
  // place to keep in step.
  assert.equal(coolify.get("env_file"), undefined);
});

test("compose: the local file publishes the HTTP port on loopback only", () => {
  const local = readService("docker-compose.yml", "bot");
  assert.deepEqual(unquoted(local.get("ports")), [
    "127.0.0.1:${OAUTH_PORT:-3000}:${OAUTH_PORT:-3000}",
  ]);
  assert.equal(local.get("expose"), undefined);
  // The optional client secret is a directory mount, so a missing file cannot
  // make `docker compose up` fail.
  const volumes = local.get("volumes");
  assert.ok(Array.isArray(volumes));
  assert.ok(
    (volumes as string[]).includes("./secrets:/app/secrets-optional:ro"),
    "optional Slack client secret directory",
  );
});

test("config: an empty string is the documented default for every compose setting", () => {
  const names = [
    "CLAUDE_MODEL",
    "ALLOWED_MODELS",
    "ALLOWED_SLACK_USER_IDS",
    "ADMIN_SLACK_USER_IDS",
    "ALLOWED_CREDENTIAL_TYPES",
    "MAX_CONCURRENT_RUNS",
    "MAX_CONCURRENT_RUNS_PER_USER",
    "INTERACTIVE_RUN_TIMEOUT_MINUTES",
    "SCHEDULED_RUN_TIMEOUT_MINUTES",
    "SHUTDOWN_WAIT_MS",
    "CHANNEL_INSTRUCTIONS_EDITORS",
    "SCHEDULES_ENABLED",
    "ACTIVITY_STEPS",
    "STREAM_RESPONSES",
    "STREAM_NATIVE",
    "STATS_FOOTER",
    "SHOW_COST",
    "AUTO_CLASSIFIER_MODEL",
    "LOG_LEVEL",
  ];

  // `null` = parse the environment alone: these tests are about defaults, not
  // about the /app/COMMIT file the image carries.
  const unset = parseRuntimeConfig({}, null);
  const empty = parseRuntimeConfig(
    Object.fromEntries(names.map((name) => [name, ""])),
    null,
  );
  assert.deepEqual(empty, unset);

  // Explicit expectations: empty never loosens a restriction.
  assert.equal(empty.allowedUsers.size, 0, "no allow list means no filter, as documented");
  assert.equal(empty.adminUsers.size, 0, "empty admins means nobody");
  assert.deepEqual([...empty.allowedCredentialTypes].sort(), ["api", "oauth"]);
  assert.equal(empty.channelInstructionsEditors, "admins");
  assert.equal(empty.schedulesEnabled, true);
  assert.equal(empty.statsFooterMode, "compact");
  assert.equal(empty.showCostMode, "api");
  assert.equal(empty.activitySteps, 8);
  assert.equal(empty.streamResponses, true);
  assert.equal(empty.nativeStreaming, true);
  assert.equal(empty.interactiveTimeoutMs, 60 * 60_000);
  assert.equal(empty.scheduledTimeoutMs, 30 * 60_000);
  assert.equal(empty.maxConcurrentRuns, 4);
  assert.equal(empty.maxConcurrentRunsPerUser, 2);
  assert.equal(empty.autoClassifierModel, undefined);
  assert.equal(empty.shutdownWaitMs, 10_000);
  assert.equal(empty.commit, null, "no SOURCE_COMMIT means no commit, never a blank one");
  assert.equal(empty.logLevel, LogLevel.INFO);
  assert.equal(empty.dataDir, path.resolve("data"));
  assert.equal(empty.workspacesDir, path.resolve("workspaces"));
});

test("config: SOURCE_COMMIT is the deployed commit only when it is a full SHA", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(parseRuntimeConfig({ SOURCE_COMMIT: sha }, null).commit, sha);
  assert.equal(parseRuntimeConfig({ SOURCE_COMMIT: sha.toUpperCase() }, null).commit, sha);
  for (const value of ["", "unknown", sha.slice(0, 7), `${sha}\n${sha}`]) {
    assert.equal(parseRuntimeConfig({ SOURCE_COMMIT: value }, null).commit, null, value);
  }
});

test("config: the commit falls back to the image's build-time file (Orchard)", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "scb-config-commit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "COMMIT");
  const sha = "0123456789abcdef0123456789abcdef01234567";
  writeFileSync(file, `${sha}\n`);

  // What Orchard's builder actually sends: no usable SOURCE_COMMIT at all.
  assert.equal(parseRuntimeConfig({ SOURCE_COMMIT: "unknown" }, file).commit, sha);
  assert.equal(parseRuntimeConfig({}, file).commit, sha);

  // A valid runtime value still wins, which is what Coolify delivers.
  const deployed = "fedcba9876543210fedcba9876543210fedcba98";
  assert.equal(parseRuntimeConfig({ SOURCE_COMMIT: deployed }, file).commit, deployed);

  // An empty file (no git metadata at build time) is still "no commit".
  writeFileSync(file, "");
  assert.equal(parseRuntimeConfig({ SOURCE_COMMIT: "unknown" }, file).commit, null);
});

test("config: empty path and directory overrides use the default", () => {
  assert.equal(parseDirectory("", "data"), path.resolve("data"));
  assert.equal(parseDirectory("   ", "data"), path.resolve("data"));
  assert.equal(parseDirectory("/srv/other", "data"), "/srv/other");

  const previousState = process.env.AGENT_STATE_DIR;
  const previousSkills = process.env.BUNDLED_SKILLS_DIR;
  try {
    delete process.env.AGENT_STATE_DIR;
    delete process.env.BUNDLED_SKILLS_DIR;
    const unsetState = agentStateDir();
    const unsetSkills = bundledPluginDir();

    process.env.AGENT_STATE_DIR = "";
    process.env.BUNDLED_SKILLS_DIR = "";
    assert.equal(agentStateDir(), unsetState);
    assert.equal(bundledPluginDir(), unsetSkills);
  } finally {
    if (previousState === undefined) delete process.env.AGENT_STATE_DIR;
    else process.env.AGENT_STATE_DIR = previousState;
    if (previousSkills === undefined) delete process.env.BUNDLED_SKILLS_DIR;
    else process.env.BUNDLED_SKILLS_DIR = previousSkills;
  }
});

test("config: LOG_LEVEL keeps a safe default for anything unrecognised", () => {
  assert.equal(parseLogLevel(undefined), LogLevel.INFO);
  assert.equal(parseLogLevel(""), LogLevel.INFO);
  assert.equal(parseLogLevel("nope"), LogLevel.INFO);
  assert.equal(parseLogLevel("debug"), LogLevel.DEBUG);
  assert.equal(parseLogLevel("WARN"), LogLevel.WARN);
});

test("config: OAUTH_PORT defaults to 3000 and a bad value stops startup", () => {
  assert.equal(parseHttpPort(undefined), 3000);
  assert.equal(parseHttpPort(""), 3000);
  assert.equal(parseHttpPort("8080"), 8080);
  for (const bad of ["0", "65536", "30x0", "-1"]) {
    assert.throws(() => parseHttpPort(bad), /OAUTH_PORT/, bad);
  }
});
