import type { MessageCreateOptions } from "discord.js";
import type { BotRegistry } from "./botRegistry.js";

const warnedMissingBotIds = new Set<string>();

function posterFor(registry: BotRegistry, botId: string) {
  const bot = registry.getBot(botId);
  if (!bot) {
    if (!warnedMissingBotIds.has(botId)) {
      warnedMissingBotIds.add(botId);
      console.warn(
        `[discord] No manifest bot "${botId}" — messages use the command bot instead. Add "${botId}" to your bots manifest.`,
      );
    }
    return registry.getCommandBot();
  }
  return bot;
}

/**
 * Send in any text-based channel (including threads) as the given manifest bot so Discord shows the correct bot name.
 * Falls back to the command bot if the id is missing from the manifest.
 */
export async function sendAsBot(
  registry: BotRegistry,
  channelId: string,
  botId: string,
  options: MessageCreateOptions,
): Promise<void> {
  const poster = posterFor(registry, botId);
  const ch = await poster.client.channels.fetch(channelId);
  if (!ch?.isTextBased() || !ch.isSendable()) {
    throw new Error(`Cannot send to channel ${channelId} as bot "${botId}"`);
  }
  await ch.send(options);
}

/** Same as {@link sendAsBot} — alias for task-thread call sites. */
export async function sendInTaskThread(
  registry: BotRegistry,
  threadId: string,
  botId: string,
  options: MessageCreateOptions,
): Promise<void> {
  await sendAsBot(registry, threadId, botId, options);
}

export async function sendTypingInTaskThread(
  registry: BotRegistry,
  threadId: string,
  botId: string,
): Promise<void> {
  const poster = posterFor(registry, botId);
  const ch = await poster.client.channels.fetch(threadId);
  if (ch?.isTextBased() && ch.isSendable()) {
    await ch.sendTyping();
  }
}

/** Embed author line — use manifest `displayName` so it matches each bot’s persona. */
export function manifestAuthorName(registry: BotRegistry, botId: string): string {
  return registry.getBot(botId)?.definition.displayName ?? botId;
}
