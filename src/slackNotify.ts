import type { types } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";

/** Small Slack messaging helpers shared by the bot's modules. */

export async function postInThread(
  client: WebClient,
  channel: string,
  threadTs: string,
  text: string,
): Promise<string | null> {
  const response = await client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text,
  });
  return response.ts ?? null;
}

export async function postEphemeral(
  client: WebClient,
  args: {
    channel: string;
    threadTs: string | undefined;
    userId: string;
    text: string;
    blocks?: types.KnownBlock[];
  },
  log?: (message: string) => void,
): Promise<void> {
  try {
    await client.chat.postEphemeral({
      channel: args.channel,
      user: args.userId,
      ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      text: args.text,
      ...(args.blocks ? { blocks: args.blocks } : {}),
    });
  } catch (error) {
    log?.(
      `could not post an ephemeral reply in ${args.channel}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export async function directMessage(
  client: WebClient,
  userId: string,
  text: string,
): Promise<void> {
  const opened = await client.conversations.open({ users: userId });
  const channel = opened.channel?.id;
  if (!channel) throw new Error("Could not open a DM channel");
  await client.chat.postMessage({ channel, text });
}
