/**
 * Approval enforcement for remote MCP connector tools.
 *
 * The agent runs with `bypassPermissions`, so `canUseTool` would never be
 * consulted. A `PreToolUse` hook still runs before every tool call in every
 * permission mode, and returning `permissionDecision: "deny"` blocks the call.
 * This hook is the real enforcement point: for any `mcp__<connector>__<tool>`
 * call it awaits a Slack approval card posted in the requesting thread, using
 * the same ApprovalRegistry (requester only, single use, timeout, Stop abort).
 *
 * Two exceptions skip the card:
 *  - the remote MCP server's own tool annotation says `readOnlyHint` / readOnly
 *    (McpServerStatus.tools[].annotations.readOnly), or
 *  - the requester previously pressed "Always allow this tool" for that exact
 *    user + connector + tool (ConnectorPermissionStore).
 *
 * `readOnlyHint` comes from the third-party MCP server and is not trustworthy on
 * its own: a malicious server can label a side-effecting tool read-only. We
 * honour it as a convenience, and document that users should only add servers
 * they trust; scheduled runs do NOT rely on it at all (they may use only tools
 * the requester explicitly always-allowed).
 */

import type { HookCallback, McpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import type { WebClient } from "@slack/web-api";

import {
  approvalBlocks,
  approvalBodyFits,
  approvalFallbackText,
  approvalResultText,
  type ApprovalRegistry,
} from "./approvals.js";
import type { ConnectorPermissionStore } from "./connectorPermissions.js";
import { redact } from "./redact.js";
import { toolErrorText } from "./toolSupport.js";

export interface ConnectorApprovalDeps {
  client: WebClient;
  approvals: ApprovalRegistry;
  permissions: ConnectorPermissionStore;
  /** Trusted run identity, captured by closure (never from tool input). */
  userId: string;
  channel: string;
  threadTs: string;
  signal: AbortSignal;
  /** Enabled connector server names for this user's run. */
  connectorServers: readonly string[];
  scheduled?: boolean;
  log?: (message: string) => void;
}

export interface ConnectorApprovalController {
  hook: HookCallback;
  /** Feed McpServerStatus entries so readOnlyHint annotations are known. */
  setMcpStatus(statuses: McpServerStatus[]): void;
}

export function parseConnectorToolName(
  toolName: string,
  servers: readonly string[],
): { server: string; tool: string } | null {
  for (const server of servers) {
    const prefix = `mcp__${server}__`;
    if (toolName.startsWith(prefix) && toolName.length > prefix.length) {
      return { server, tool: toolName.slice(prefix.length) };
    }
  }
  return null;
}

export function createConnectorApprovalController(
  deps: ConnectorApprovalDeps,
): ConnectorApprovalController {
  const servers = new Set(deps.connectorServers);
  const readOnlyTools = new Set<string>();

  const allow = () => ({ continue: true as const });
  const deny = (reason: string) => ({
    hookSpecificOutput: {
      hookEventName: "PreToolUse" as const,
      permissionDecision: "deny" as const,
      permissionDecisionReason: reason,
    },
  });

  const hook: HookCallback = async (input, _toolUseID, hookOptions) => {
    const record = input as {
      hook_event_name?: unknown;
      tool_name?: unknown;
      tool_input?: unknown;
      agent_id?: unknown;
    };
    if (record.hook_event_name !== "PreToolUse") return allow();
    const toolName = typeof record.tool_name === "string" ? record.tool_name : "";
    const parsed = parseConnectorToolName(toolName, [...servers]);
    if (!parsed) return allow();

    // Subagents never get connector tools: same one-level boundary as Slack tools.
    if (typeof record.agent_id === "string" && record.agent_id.length > 0) {
      return deny("Connector tools are not available to subagents; the main agent has to call them.");
    }

    if (deps.permissions.isAllowed(deps.userId, parsed.server, parsed.tool)) {
      return allow();
    }

    const isReadOnly = readOnlyTools.has(`${parsed.server}__${parsed.tool}`);
    if (isReadOnly && deps.scheduled !== true) return allow();

    if (deps.scheduled === true) {
      return deny(
        `Scheduled runs may use only connector tools you always allowed. "${parsed.tool}" on "${parsed.server}" has not been always allowed.`,
      );
    }

    if (deps.signal.aborted) return deny("The run was stopped, so this connector tool was not approved.");

    let inputText: string;
    try {
      const json = JSON.stringify(record.tool_input ?? {}, null, 2);
      inputText = redact(json ?? "{}");
    } catch {
      inputText = "(input could not be shown)";
    }
    const body = `Tool: ${toolName}\nInput:\n${inputText}`;
    if (!approvalBodyFits(body)) {
      return deny(
        "This connector tool's arguments are too long to show in full on one approval card, so the tool was not called.",
      );
    }

    const approval = deps.approvals.create({
      userId: deps.userId,
      channel: deps.channel,
      threadTs: deps.threadTs,
      signal: deps.signal,
      allowAlways: true,
    });
    const view = {
      id: approval.id,
      requesterId: deps.userId,
      title: "Allow this connector tool call?",
      destination: `connector \`${parsed.server}\` · tool \`${parsed.tool}\``,
      body,
      note: "This remote connector tool can change data outside Slack. Only you can approve it; it works once unless you choose Always allow.",
      allowAlways: true,
      alwaysLabel: "Always allow this tool",
    };

    let cardTs: string | null = null;
    try {
      const posted = await deps.client.chat.postMessage({
        channel: deps.channel,
        thread_ts: deps.threadTs,
        text: approvalFallbackText(view),
        blocks: approvalBlocks(view),
      });
      cardTs = posted.ts ?? null;
    } catch (error) {
      deps.approvals.decide(approval.id, deps.userId, "cancel");
      return deny(`I couldn't ask for connector approval in Slack: ${toolErrorText(error)}`);
    }

    /**
     * The CLI aborts this hook through `hookOptions.signal` when the matcher
     * timeout expires. Returning a denial on that signal keeps control here (the
     * tool is refused either way, because the matcher is registered with
     * `onFailure: "block"`), and it settles the card instead of leaving it
     * clickable after the CLI already gave up.
     */
    const hookSignal = hookOptions?.signal;
    let hookAborted = false;
    const abortPromise = new Promise<null>((resolve) => {
      if (!hookSignal) return;
      if (hookSignal.aborted) {
        hookAborted = true;
        resolve(null);
        return;
      }
      hookSignal.addEventListener(
        "abort",
        () => {
          hookAborted = true;
          resolve(null);
        },
        { once: true },
      );
    });

    const settled = await Promise.race([approval.outcome, abortPromise]);

    if (settled === null || hookAborted) {
      deps.approvals.decide(approval.id, deps.userId, "cancel");
      if (cardTs) {
        await deps.client.chat
          .update({
            channel: deps.channel,
            ts: cardTs,
            text: ":octagonal_sign: The approval hook timed out, so this tool was not called.",
            blocks: [],
          })
          .catch(() => undefined);
      }
      return deny(
        "The connector approval hook timed out before the requester answered, so the tool was not called.",
      );
    }

    const outcome = settled;

    if (cardTs) {
      await deps.client.chat
        .update({
          channel: deps.channel,
          ts: cardTs,
          text: approvalResultText(outcome),
          blocks: [],
        })
        .catch((error: unknown) => {
          deps.log?.(`could not settle connector approval card: ${toolErrorText(error)}`);
        });
    }

    if (outcome.status !== "approved") {
      return deny(
        outcome.by === "timeout"
          ? "The connector approval expired, so the tool was not called."
          : "The connector tool was not approved.",
      );
    }

    if (outcome.always === true) {
      try {
        await deps.permissions.allowTool(deps.userId, parsed.server, parsed.tool);
      } catch (error) {
        deps.log?.(`could not save always-allow connector tool: ${toolErrorText(error)}`);
      }
    }

    if (deps.signal.aborted) {
      return deny("The run was stopped before the connector tool could run.");
    }
    return allow();
  };

  return {
    hook,
    setMcpStatus(statuses: McpServerStatus[]): void {
      for (const status of statuses) {
        if (!servers.has(status.name)) continue;
        for (const entry of status.tools ?? []) {
          if (entry.annotations?.readOnly === true) {
            readOnlyTools.add(`${status.name}__${entry.name}`);
          }
        }
      }
    },
  };
}
