import "./keepAlive.js";
/**
 * The app manifest and the code must agree.
 *
 * Slack's manifest is the source of truth for scopes, the agent view and the
 * events, but the code has its own copy of the user scopes (it builds the
 * authorization URL from them). These tests read the YAML and compare, so the
 * two cannot drift; they also pin the choices this feature depends on:
 * `agent_view` (the documented experience for new apps), no static suggested
 * prompts (they would block dynamic ones), and `is_mcp_enabled`.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import { SLACK_USER_SCOPES } from "../src/slackOAuth.ts";

type Yaml = string | number | boolean | null | Yaml[] | { [key: string]: Yaml };

interface Line {
  indent: number;
  text: string;
}

function linesOf(source: string): Line[] {
  const lines: Line[] = [];
  for (const raw of source.split(/\r?\n/)) {
    if (raw.trim().length === 0) continue;
    if (/^\s*#/.test(raw)) continue;
    const indent = raw.length - raw.trimStart().length;
    lines.push({ indent, text: raw.trim() });
  }
  return lines;
}

function scalar(text: string): Yaml {
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null" || text === "~") return null;
  if (/^-?\d+$/.test(text)) return Number.parseInt(text, 10);
  return text.replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
}

/** Enough YAML for this manifest: nested maps, `- ` lists and scalars. */
function parseBlock(lines: Line[], start: number, indent: number): [Yaml, number] {
  const isList = lines[start]!.text.startsWith("- ");
  const container: Yaml[] | { [key: string]: Yaml } = isList ? [] : {};
  let index = start;

  while (index < lines.length) {
    const line = lines[index]!;
    if (line.indent < indent) break;
    if (line.indent > indent) {
      index += 1;
      continue;
    }
    if (isList) {
      if (!line.text.startsWith("- ")) break;
      const rest = line.text.slice(2).trim();
      if (rest.includes(": ") || rest.endsWith(":")) {
        // Inline map inside a list item (`- command: /x`) plus following keys.
        const item: { [key: string]: Yaml } = {};
        const [key, ...tail] = rest.split(":");
        item[key!.trim()] = scalar(tail.join(":").trim());
        index += 1;
        while (
          index < lines.length &&
          lines[index]!.indent > indent &&
          !lines[index]!.text.startsWith("- ")
        ) {
          const child = lines[index]!;
          const split = child.text.indexOf(":");
          const childKey = child.text.slice(0, split).trim();
          const childValue = child.text.slice(split + 1).trim();
          if (childValue.length > 0) {
            item[childKey] = scalar(childValue);
            index += 1;
          } else {
            const [parsed, next] = parseBlock(lines, index + 1, child.indent);
            item[childKey] = parsed;
            index = next;
          }
        }
        (container as Array<{ [key: string]: Yaml }>).push(item);
      } else {
        (container as Yaml[]).push(scalar(rest));
        index += 1;
      }
      continue;
    }

    const split = line.text.indexOf(":");
    assert.ok(split > 0, `expected a key:value line, got "${line.text}"`);
    const key = line.text.slice(0, split).trim();
    const value = line.text.slice(split + 1).trim();
    if (value.length > 0) {
      (container as { [key: string]: Yaml })[key] = scalar(value);
      index += 1;
    } else {
      const [parsed, next] = parseBlock(lines, index + 1, indent + 2);
      (container as { [key: string]: Yaml })[key] = parsed;
      index = next;
    }
  }

  return [container as Yaml, index];
}

function manifest(): { [key: string]: Yaml } {
  const file = path.join(import.meta.dirname, "..", "slack-manifest.yaml");
  const lines = linesOf(readFileSync(file, "utf8"));
  const [parsed] = parseBlock(lines, 0, 0);
  return parsed as { [key: string]: Yaml };
}

function section(root: { [key: string]: Yaml }, key: string): { [key: string]: Yaml } {
  const value = root[key];
  assert.equal(typeof value, "object", `manifest has a ${key} object`);
  assert.equal(Array.isArray(value), false, `${key} is a map`);
  return value as { [key: string]: Yaml };
}

test("manifest: it parses and keeps the existing app surface", () => {
  const root = manifest();
  const display = section(root, "display_information");
  assert.equal(display.name, "Claude");

  const features = section(root, "features");
  const home = section(features, "app_home");
  assert.equal(home.home_tab_enabled, true);
  assert.equal(home.messages_tab_enabled, true);
  assert.equal(home.messages_tab_read_only_enabled, false);
  const botUser = section(features, "bot_user");
  assert.equal(botUser.display_name, "Claude");

  const commands = features.slash_commands;
  assert.ok(Array.isArray(commands));
  const names = (commands as Array<{ command: string }>).map((entry) => entry.command);
  assert.deepEqual(names, [
    "/claude-login",
    "/claude-logout",
    "/claude-reset",
    "/claude-model",
  ]);

  const settings = section(root, "settings");
  assert.equal(settings.socket_mode_enabled, false);
  assert.equal(settings.org_deploy_enabled, false);
});

test("manifest: agent_view (not the legacy assistant_view) with a description", () => {
  const features = section(manifest(), "features");
  const agent = section(features, "agent_view");
  assert.equal(features.assistant_view, undefined, "new apps must use agent_view");
  const description = agent.agent_description;
  assert.equal(typeof description, "string");
  assert.ok((description as string).length > 0);
  assert.ok((description as string).length <= 300, "agent_description is at most 300 chars");
  // Static prompts would make dynamic ones fail with static_prompts_configured.
  assert.equal(agent.suggested_prompts, undefined);
});

test("manifest: MCP is enabled and the user scopes match the code exactly", () => {
  const root = manifest();
  const settings = section(root, "settings");
  assert.equal(settings.is_mcp_enabled, true);

  const oauth = section(root, "oauth_config");
  const urls = oauth.redirect_urls;
  assert.ok(Array.isArray(urls));
  assert.ok((urls as string[]).length >= 1);
  for (const url of urls as string[]) {
    assert.match(url, /^https:\/\//, "redirect URLs must be https");
  }

  const scopes = section(oauth, "scopes");
  const user = scopes.user;
  assert.ok(Array.isArray(user));
  const manifestScopes = user as string[];
  assert.deepEqual([...manifestScopes].sort(), [...SLACK_USER_SCOPES].sort());
  assert.equal(new Set(manifestScopes).size, manifestScopes.length, "no duplicate user scopes");

  // Read and write features both have their scopes.
  for (const scope of [
    "search:read.public",
    "search:read.private",
    "search:read.mpim",
    "search:read.im",
    "search:read.files",
    "search:read.users",
    "files:read",
    "chat:write",
    "reactions:write",
    "canvases:read",
    "canvases:write",
    "lists:read",
    "lists:write",
    "todos:read",
    "todos:write",
  ]) {
    assert.ok(manifestScopes.includes(scope), `user scope ${scope}`);
  }
  assert.equal(
    JSON.stringify(root).includes("users:read.email"),
    false,
    "the bot never needs email addresses",
  );
});

test("manifest: the bot scopes keep every existing grant plus assistant:write", () => {
  const scopes = section(section(manifest(), "oauth_config"), "scopes");
  const bot = scopes.bot;
  assert.ok(Array.isArray(bot));
  const botScopes = bot as string[];
  for (const scope of [
    "app_mentions:read",
    "channels:history",
    "groups:history",
    "im:history",
    "mpim:history",
    "chat:write",
    "commands",
    "im:read",
    "im:write",
    "files:read",
    "channels:read",
    "groups:read",
    "mpim:read",
    "users:read",
    "reactions:write",
    "reactions:read",
    "files:write",
    "assistant:write",
  ]) {
    assert.ok(botScopes.includes(scope), `bot scope ${scope}`);
  }
  assert.equal(botScopes.includes("users:read.email"), false);
  assert.equal(new Set(botScopes).size, botScopes.length, "no duplicate bot scopes");
});

test("manifest: events cover the agent view and the existing surfaces", () => {
  const settings = section(manifest(), "settings");
  const subscriptions = section(settings, "event_subscriptions");
  const events = subscriptions.bot_events;
  assert.ok(Array.isArray(events));
  for (const event of [
    "app_mention",
    "message.im",
    "app_home_opened",
    "app_context_changed",
    "message.channels",
    "message.groups",
    "reaction_added",
  ]) {
    assert.ok((events as string[]).includes(event), `bot event ${event}`);
  }
});

test("manifest: everything Slack sends goes to the one signed HTTP endpoint", () => {
  const root = manifest();
  const url = "https://example.com/claude/slack/events";
  const settings = section(root, "settings");
  assert.equal(settings.socket_mode_enabled, false);
  assert.equal(section(settings, "event_subscriptions").request_url, url);
  assert.equal(section(settings, "interactivity").request_url, url);
  const commands = section(root, "features").slash_commands as Array<{ [key: string]: Yaml }>;
  assert.ok(commands.length > 0);
  for (const command of commands) assert.equal(command.url, url, String(command.command));
});
