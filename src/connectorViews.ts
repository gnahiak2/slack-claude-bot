/** Connector management UI: `!connectors` card and Add-connector modal. */

import type { types } from "@slack/bolt";

import type { ConnectorSummary } from "./connectors.js";

export const CONNECTOR_ADD_BUTTON_ACTION_ID = "claude_connector_add_button";
export const CONNECTOR_TOGGLE_ACTION_ID = "claude_connector_toggle";
export const CONNECTOR_REMOVE_ACTION_ID = "claude_connector_remove";
export const CONNECTOR_ADD_SUBMIT_CALLBACK = "claude_connector_add_submit";

export const CONNECTOR_NAME_BLOCK = "claude_connector_name";
export const CONNECTOR_NAME_ACTION = "claude_connector_name_input";
export const CONNECTOR_URL_BLOCK = "claude_connector_url";
export const CONNECTOR_URL_ACTION = "claude_connector_url_input";
export const CONNECTOR_TRANSPORT_BLOCK = "claude_connector_transport";
export const CONNECTOR_TRANSPORT_ACTION = "claude_connector_transport_select";
export const CONNECTOR_HEADER_NAME_BLOCK = "claude_connector_header_name";
export const CONNECTOR_HEADER_NAME_ACTION = "claude_connector_header_name_input";
export const CONNECTOR_HEADER_VALUE_BLOCK = "claude_connector_header_value";
export const CONNECTOR_HEADER_VALUE_ACTION = "claude_connector_header_value_input";

export function connectorsCard(args: {
  connectors: readonly ConnectorSummary[];
}): { text: string; blocks: types.KnownBlock[] } {
  const blocks: types.KnownBlock[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text:
          `*Your connectors* (${args.connectors.length})\n` +
          "HTTPS MCP servers used only in your runs. Tools ask for your approval before each call unless read-only or always allowed.",
      },
    },
  ];
  if (args.connectors.length === 0) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: "No connectors yet." }],
    });
  }
  for (const connector of args.connectors) {
    const name = escapeMrkdwn(connector.name);
    const line = connector.readable
      ? `• *${name}* · ${connector.transport} · ${connector.enabled ? "enabled" : "disabled"}\n  ${escapeMrkdwn(connector.url)}${
          connector.authHeader
            ? ` · header \`${escapeMrkdwn(connector.authHeader.name)}: ${escapeMrkdwn(connector.authHeader.maskedValue)}\``
            : ""
        }`
      : `• *${name}* · unreadable (remove and add again)`;
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: line.slice(0, 2900) },
    });
    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: CONNECTOR_TOGGLE_ACTION_ID,
          text: { type: "plain_text", text: connector.enabled ? "Disable" : "Enable" },
          value: connector.id,
        },
        {
          type: "button",
          action_id: CONNECTOR_REMOVE_ACTION_ID,
          style: "danger",
          text: { type: "plain_text", text: "Remove" },
          value: connector.id,
          confirm: {
            title: { type: "plain_text", text: "Remove connector?" },
            text: {
              type: "plain_text",
              text: "This removes the connector and its saved secret from your account.",
            },
            confirm: { type: "plain_text", text: "Remove" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
      ],
    });
  }
  blocks.push({
    type: "actions",
    elements: [
      {
        type: "button",
        action_id: CONNECTOR_ADD_BUTTON_ACTION_ID,
        style: "primary",
        text: { type: "plain_text", text: "Add connector" },
        value: "add",
      },
    ],
  });
  return { text: `Your connectors (${args.connectors.length})`, blocks: blocks.slice(0, 50) };
}

export function addConnectorModal(args: {
  /** Prefill after a failed submission (the DNS check happens after ack). */
  values?: ConnectorFormValues;
  /** Errors to show at the top of the form. */
  errors?: Record<string, string>;
} = {}): types.ModalView {
  const values = args.values;
  const errorText =
    args.errors && Object.keys(args.errors).length > 0
      ? Object.values(args.errors).join("\n")
      : "";
  return {
    type: "modal",
    callback_id: CONNECTOR_ADD_SUBMIT_CALLBACK,
    title: { type: "plain_text", text: "Add connector" },
    submit: { type: "plain_text", text: "Add" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      ...(errorText.length > 0
        ? [
            {
              type: "section" as const,
              text: {
                type: "mrkdwn" as const,
                text: `:warning: ${escapeMrkdwn(errorText).slice(0, 2500)}`,
              },
            },
          ]
        : []),
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: "Only HTTPS remote MCP servers (no stdio commands). The URL host is checked with DNS before saving; the URL path and auth header are masked in Slack.",
        },
      },
      {
        type: "input",
        block_id: CONNECTOR_NAME_BLOCK,
        label: { type: "plain_text", text: "Name (lowercase slug, e.g. linear)" },
        element: {
          type: "plain_text_input",
          action_id: CONNECTOR_NAME_ACTION,
          max_length: 32,
          ...(values && values.name.length > 0 ? { initial_value: values.name } : {}),
        },
      },
      {
        type: "input",
        block_id: CONNECTOR_URL_BLOCK,
        label: { type: "plain_text", text: "HTTPS MCP server URL" },
        element: {
          type: "plain_text_input",
          action_id: CONNECTOR_URL_ACTION,
          max_length: 3000,
          placeholder: { type: "plain_text", text: "https://mcp.example.com/mcp" },
          ...(values && values.url.length > 0 ? { initial_value: values.url.slice(0, 3000) } : {}),
        },
      },
      {
        type: "input",
        block_id: CONNECTOR_TRANSPORT_BLOCK,
        optional: true,
        label: { type: "plain_text", text: "Transport" },
        element: {
          type: "static_select",
          action_id: CONNECTOR_TRANSPORT_ACTION,
          options: [
            { text: { type: "plain_text", text: "HTTP (streamable)" }, value: "http" },
            { text: { type: "plain_text", text: "SSE" }, value: "sse" },
          ],
          initial_option: {
            text: { type: "plain_text", text: "HTTP (streamable)" },
            value: "http",
          },
        },
      },
      {
        type: "input",
        block_id: CONNECTOR_HEADER_NAME_BLOCK,
        optional: true,
        label: { type: "plain_text", text: "Auth header name (optional)" },
        element: {
          type: "plain_text_input",
          action_id: CONNECTOR_HEADER_NAME_ACTION,
          placeholder: { type: "plain_text", text: "Authorization" },
          max_length: 128,
          ...(values && values.headerName.length > 0
            ? { initial_value: values.headerName }
            : {}),
        },
      },
      {
        type: "input",
        block_id: CONNECTOR_HEADER_VALUE_BLOCK,
        optional: true,
        label: { type: "plain_text", text: "Auth header value (optional)" },
        element: {
          type: "plain_text_input",
          action_id: CONNECTOR_HEADER_VALUE_ACTION,
          max_length: 3000,
          ...(values && values.headerValue.length > 0
            ? { initial_value: values.headerValue.slice(0, 3000) }
            : {}),
        },
      },
    ],
  };
}

/** Escape mrkdwn so an error message can never ping or link. */
function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Shown immediately after submission, while the URL's DNS is checked (that
 * check can take longer than Slack's 3 second acknowledgement window).
 */
export function connectorPendingView(): types.ModalView {
  return {
    type: "modal",
    callback_id: "claude_connector_pending",
    title: { type: "plain_text", text: "Adding connector" },
    close: { type: "plain_text", text: "Close" },
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: ":hourglass_flowing_sand: Checking the server URL and saving the connector…",
        },
      },
    ],
  };
}

/** The view shown after the pending check finishes (success or errors). */
export function connectorResultView(
  result:
    | { ok: true; name: string }
    | { ok: false; errors: Record<string, string>; values: ConnectorFormValues },
): types.ModalView {
  if (result.ok) {
    return {
      type: "modal",
      callback_id: "claude_connector_added",
      title: { type: "plain_text", text: "Connector added" },
      close: { type: "plain_text", text: "Close" },
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `:white_check_mark: Added connector \`${escapeMrkdwn(result.name).slice(0, 64)}\`. Its tools ask for your approval before each call unless they are read-only or you chose Always allow.`,
          },
        },
      ],
    };
  }
  return addConnectorModal({ values: result.values, errors: result.errors });
}

export interface ConnectorFormValues {
  name: string;
  url: string;
  transport: "http" | "sse";
  headerName: string;
  headerValue: string;
}

export function parseConnectorModal(
  values: Record<
    string,
    Record<
      string,
      { value?: string | null; selected_option?: { value?: string } | null }
    >
  >,
): ConnectorFormValues {
  const transport = values[CONNECTOR_TRANSPORT_BLOCK]?.[CONNECTOR_TRANSPORT_ACTION]?.selected_option?.value;
  return {
    name: values[CONNECTOR_NAME_BLOCK]?.[CONNECTOR_NAME_ACTION]?.value?.trim() ?? "",
    url: values[CONNECTOR_URL_BLOCK]?.[CONNECTOR_URL_ACTION]?.value?.trim() ?? "",
    transport: transport === "sse" ? "sse" : "http",
    headerName:
      values[CONNECTOR_HEADER_NAME_BLOCK]?.[CONNECTOR_HEADER_NAME_ACTION]?.value?.trim() ?? "",
    headerValue:
      values[CONNECTOR_HEADER_VALUE_BLOCK]?.[CONNECTOR_HEADER_VALUE_ACTION]?.value?.trim() ?? "",
  };
}
