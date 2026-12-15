/**
 * Suggested prompts for Slack's agent view.
 *
 * With `features.agent_view` (the documented experience for new apps; see the
 * manifest reference) the suggested prompts live at the top of the Messages tab
 * and are set per user with `assistant.threads.setSuggestedPrompts`. For an
 * agent app that call must **not** include `thread_ts` (Slack silently fails it)
 * and it conflicts with static `suggested_prompts` in the manifest
 * (`static_prompts_configured`), so the manifest declares none and everything
 * here is dynamic.
 *
 * Choosing them costs nothing: no model call, no API call beyond the one
 * `setSuggestedPrompts` itself. The facts come from stores the bot already has.
 *
 * Hard rule: a prompt never contains a private name or memory content. The only
 * name that can appear is a channel the bot has verified is public and that the
 * user is a member of, and only because the user is looking at it right now.
 */

import type { WebClient } from "@slack/web-api";

import { publicErrorText } from "./agent.js";

/** Slack's documented maximum for `assistant.threads.setSuggestedPrompts`. */
export const MAX_SUGGESTED_PROMPTS = 4;
/** Slack's prompt title is a short label; keep ours comfortably inside it. */
export const MAX_PROMPT_TITLE_CHARS = 40;

export interface SuggestedPrompt {
  title: string;
  message: string;
}

export interface PromptFacts {
  /** False when the operator did not configure Slack's MCP feature. */
  slackEnabled: boolean;
  slackConnected: boolean;
  /** Connected but missing some scopes: a reconnect is the useful prompt. */
  slackScopesComplete: boolean;
  schedules: number;
  connectors: number;
  memoryNotes: number;
  /** A channel the requester is viewing, only when verified public + a member. */
  contextChannel: { id: string; name: string } | null;
}

function clean(title: string): string {
  return title.replace(/[\n\r\t]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_PROMPT_TITLE_CHARS);
}

/** Build up to four prompts from local state. Pure; unit-tested. */
export function suggestedPrompts(facts: PromptFacts): SuggestedPrompt[] {
  const prompts: SuggestedPrompt[] = [];
  const add = (title: string, message: string): void => {
    if (prompts.length >= MAX_SUGGESTED_PROMPTS) return;
    const cleanTitle = clean(title);
    const cleanMessage = message.replace(/\s+/g, " ").trim();
    if (cleanTitle.length === 0 || cleanMessage.length === 0) return;
    if (prompts.some((prompt) => prompt.title === cleanTitle)) return;
    prompts.push({ title: cleanTitle, message: cleanMessage });
  };

  if (facts.slackEnabled && !facts.slackConnected) {
    add("Connect Slack", "!slack connect");
  }
  if (facts.slackEnabled && facts.slackConnected && !facts.slackScopesComplete) {
    add("Reconnect Slack", "!slack connect");
  }

  if (facts.contextChannel !== null) {
    const name = facts.contextChannel.name.replace(/^#/, "");
    add(`Summarise #${name}`, `Summarise the last day of #${name}.`);
  }

  if (facts.slackConnected) {
    add("Search recent Slack", "Search Slack for recent messages mentioning me, then summarise them.");
  }

  if (facts.schedules > 0) add("My scheduled tasks", "!tasks");
  if (facts.connectors > 0) add("My connectors", "!connectors");
  if (facts.memoryNotes > 0) add("My saved notes", "!memory");

  add("What can you do?", "What can you do here, briefly?");
  add("My status", "!status");

  return prompts.slice(0, MAX_SUGGESTED_PROMPTS);
}

/**
 * The channel the user is looking at, from an `app_home_opened` `context` or an
 * `app_context_changed` event. Only `channel_id` entities are used; anything
 * else (message links, canvases, lists) is ignored.
 */
export function contextChannelId(context: unknown): string | null {
  if (typeof context !== "object" || context === null) return null;
  const entities = (context as { entities?: unknown }).entities;
  if (!Array.isArray(entities)) return null;
  for (const entry of entities) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as { type?: unknown; value?: unknown };
    if (record.type !== "slack#/types/channel_id") continue;
    if (typeof record.value === "string" && /^[CG][A-Z0-9]{1,31}$/.test(record.value)) {
      return record.value;
    }
  }
  return null;
}

/**
 * The gate behind an `app_home_opened` with `tab: "messages"`.
 *
 * Slack sends that event every time the Messages tab is opened, including
 * re-opens and every tab switch, and the context channel behind a suggested
 * prompt costs `conversations.info` / `conversations.*` calls. So:
 *
 *  - one **cooldown** per user: a second open within it does no work at all;
 *  - one **cached verification** per (user, channel) with a TTL, so a
 *    re-opened tab reuses the answer instead of asking Slack again.
 *
 * A cached `null` is a real answer ("Slack says this is not a public channel
 * the user is a member of") and is cached like any other.
 */
export const MESSAGES_TAB_COOLDOWN_MS = 30_000;
export const CONTEXT_CHANNEL_TTL_MS = 5 * 60 * 1000;

export interface ContextChannel {
  id: string;
  name: string;
}

export class MessagesTabGate {
  private readonly lastRun = new Map<string, number>();
  private readonly channels = new Map<string, { channel: ContextChannel | null; at: number }>();
  private readonly cooldownMs: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(
    options: { cooldownMs?: number; ttlMs?: number; now?: () => number } = {},
  ) {
    this.cooldownMs = Math.max(0, options.cooldownMs ?? MESSAGES_TAB_COOLDOWN_MS);
    this.ttlMs = Math.max(0, options.ttlMs ?? CONTEXT_CHANNEL_TTL_MS);
    this.now = options.now ?? Date.now;
  }

  /** False when this user opened the tab too recently: skip the work. */
  allow(userId: string): boolean {
    const now = this.now();
    const last = this.lastRun.get(userId);
    if (last !== undefined && now - last < this.cooldownMs) return false;
    this.lastRun.set(userId, now);
    if (this.lastRun.size > 10_000) {
      // Bound memory: forget users whose cooldown has long expired.
      for (const [key, stamp] of this.lastRun) {
        if (now - stamp >= this.cooldownMs) this.lastRun.delete(key);
      }
    }
    return true;
  }

  /** A cached verification, or undefined when it must be asked again. */
  lookup(userId: string, channelId: string): { channel: ContextChannel | null } | undefined {
    const key = `${userId}:${channelId}`;
    const entry = this.channels.get(key);
    if (entry === undefined) return undefined;
    if (this.now() - entry.at > this.ttlMs) {
      this.channels.delete(key);
      return undefined;
    }
    return { channel: entry.channel };
  }

  remember(userId: string, channelId: string, channel: ContextChannel | null): void {
    if (this.channels.size > 5_000) {
      const now = this.now();
      for (const [key, entry] of this.channels) {
        if (now - entry.at > this.ttlMs) this.channels.delete(key);
      }
    }
    this.channels.set(`${userId}:${channelId}`, { channel, at: this.now() });
  }
}

/**
 * Set this user's prompts. Any error (missing scope, the app not being an agent
 * app, static prompts configured, a plan without the feature) is swallowed: the
 * Messages tab must look normal either way.
 */
/** Logged failures, so a missing scope does not spam one line per open. */
const WARNED = new Set<string>();

export async function publishSuggestedPrompts(args: {
  client: WebClient;
  channelId: string;
  prompts: readonly SuggestedPrompt[];
  title?: string;
  log: (message: string) => void;
}): Promise<boolean> {
  if (args.prompts.length === 0) return false;
  try {
    await args.client.assistant.threads.setSuggestedPrompts({
      channel_id: args.channelId,
      prompts: args.prompts.slice(0, MAX_SUGGESTED_PROMPTS).map((prompt) => ({
        title: prompt.title,
        message: prompt.message,
      })),
      ...(args.title ? { title: args.title } : {}),
    });
    return true;
  } catch (error) {
    // Never surfaces to the user, and at most a handful of lines in total.
    const message = publicErrorText(error);
    const key = message.slice(0, 120);
    if (!WARNED.has(key) && WARNED.size < 5) {
      WARNED.add(key);
      args.log(`suggested prompts not set for ${args.channelId}: ${message}`);
    }
    return false;
  }
}
