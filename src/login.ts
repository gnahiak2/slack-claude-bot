import type { types } from "@slack/bolt";

import {
  SUBSCRIPTION_TERMS_WARNING,
  classifyToken,
  describeAllowedCredentialTypes,
  describeCredentialKind,
  disallowedCredentialMessage,
  isCredentialTypeAllowed,
  isValidToken,
  type CredentialKind,
  type CredentialType,
} from "./credentials.js";
import { POLICY_AGREEMENT_TEXT } from "./policy.js";

/**
 * The `/claude-login` modal.
 *
 * This is the only place a user's Claude credential is typed. The submitted
 * value is validated, encrypted, and stored; it is never echoed back in the
 * modal acknowledgement, a DM, a log line, or an error message. Slack message
 * retention therefore does not matter for the credential: it only ever transits
 * the modal's private view submission.
 */

export const LOGIN_SUBMIT_CALLBACK = "claude_login_submit";
export const TOKEN_BLOCK_ID = "credential_block";
export const TOKEN_ACTION_ID = "credential";

export function loginView(
  userId: string,
  allowed: Set<CredentialType>,
): types.View {
  const acceptsOauth = allowed.has("oauth");
  const acceptsApi = allowed.has("api");

  const lines = ["*Connect your own Claude credential.*", ""];
  let step = 1;
  if (acceptsOauth) {
    lines.push(
      `${step}. Run \`claude setup-token\` on your machine and paste the resulting token (\`sk-ant-oat…\`).`,
    );
    step += 1;
  }
  if (acceptsApi) {
    lines.push(`${step}. Or paste a Claude Console API key (\`sk-ant-api…\`).`);
  }
  lines.push("");
  if (acceptsOauth) {
    lines.push(SUBSCRIPTION_TERMS_WARNING);
    if (!acceptsApi) {
      lines.push(
        "This bot is configured to accept OAuth tokens only, so ask the operator before using a subscription token.",
      );
    }
    lines.push("");
  }
  lines.push(
    acceptsOauth && acceptsApi
      ? "The token is encrypted with AES-256-GCM before it is stored, is only used for your own requests, and is never shown again."
      : `This bot only accepts ${describeAllowedCredentialTypes(allowed)}. The token is encrypted with AES-256-GCM before it is stored and is never shown again.`,
  );
  lines.push("", POLICY_AGREEMENT_TEXT);

  return {
    type: "modal",
    callback_id: LOGIN_SUBMIT_CALLBACK,
    private_metadata: JSON.stringify({ userId }),
    title: { type: "plain_text", text: "Claude login" },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: lines.join("\n") },
      },
      {
        type: "input",
        block_id: TOKEN_BLOCK_ID,
        label: { type: "plain_text", text: "Token" },
        element: {
          type: "plain_text_input",
          action_id: TOKEN_ACTION_ID,
          placeholder: {
            type: "plain_text",
            text:
              acceptsOauth && acceptsApi
                ? "sk-ant-oat… or sk-ant-api…"
                : acceptsApi
                  ? "sk-ant-api…"
                  : "sk-ant-oat…",
          },
        },
      },
    ],
  };
}

/**
 * Validation for a submitted token. Returns the message to show under the
 * input, or null when the token is acceptable. The message is built from fixed
 * text only: the submitted token is never interpolated into it.
 */
export function loginTokenError(
  token: string,
  allowed: Set<CredentialType>,
): string | null {
  if (!isValidToken(token)) {
    if (allowed.has("api") && !allowed.has("oauth")) {
      return "Expected a Claude Console API key starting with sk-ant-api.";
    }
    if (allowed.has("oauth") && !allowed.has("api")) {
      return "Expected an OAuth token starting with sk-ant-oat (from `claude setup-token`).";
    }
    return (
      "Expected a token starting with sk-ant-oat (from `claude setup-token`) " +
      "or sk-ant-api (a Console API key)."
    );
  }

  const kind = classifyToken(token);
  if (kind === null || !isCredentialTypeAllowed(kind, allowed)) {
    return disallowedCredentialMessage(kind ?? "oauth_token", allowed);
  }

  return null;
}

/** Reply after a credential was stored. Contains no token material. */
export function loginSavedText(kind: CredentialKind): string {
  return `:white_check_mark: Saved ${describeCredentialKind(kind)}. I'll use it for your requests from now on.`;
}

/** Reply when storing failed. Contains no token material. */
export const LOGIN_STORE_FAILED_TEXT =
  ":warning: Something went wrong while storing your credential. Nothing was saved — please try `/claude-login` again.";
