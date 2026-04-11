import { ChannelType, Colors, EmbedBuilder, type Message } from "discord.js";
import type { AppConfig } from "../../config/appConfig.js";
import type { BotRegistry } from "../botRegistry.js";
import type { ThreadStateStore } from "../../state/threadState.js";
import { sendInTaskThread } from "../taskThreadMessaging.js";

const COOLDOWN_MS = 45_000;
const lastAckAtByThread = new Map<string, number>();

const PHRASES = [
  "Good point.",
  "Looks good to me.",
  "Noted — thanks.",
  "Got it.",
  "Makes sense.",
  "Sounds good.",
];

/**
 * Short manager (Lead-Bot) acknowledgments when users chat in a tracked task thread.
 * Cooldown per thread to avoid spamming.
 */
export function createManagerThreadAckHandler(
  registry: BotRegistry,
  config: AppConfig,
  threadState: ThreadStateStore,
): (message: Message) => Promise<void> {
  const managerBotId = config.env.LAB_MANAGER_BOT_ID ?? "manager";

  return async (message: Message) => {
    if (message.author.bot || !message.inGuild()) {
      return;
    }
    if (!message.channel) {
      return;
    }
    if (!message.channel.isThread()) {
      return;
    }
    if (message.channel.parent?.type !== ChannelType.GuildText) {
      return;
    }
    if (message.channel.parentId !== config.env.TASK_CHANNEL_ID) {
      return;
    }
    if (!threadState.getThread(message.channel.id)) {
      return;
    }

    const text = message.content.trim();
    if (text.startsWith("!")) {
      return;
    }
    if (text.length < 3) {
      return;
    }

    const commandUserId = registry.getCommandBot().client.user?.id;
    if (commandUserId && message.mentions.users.has(commandUserId)) {
      return;
    }
    const devUserId = registry.getBot("dev")?.client.user?.id;
    if (devUserId && message.mentions.users.has(devUserId)) {
      return;
    }

    const now = Date.now();
    const prev = lastAckAtByThread.get(message.channel.id) ?? 0;
    if (now - prev < COOLDOWN_MS) {
      return;
    }
    lastAckAtByThread.set(message.channel.id, now);

    const line = PHRASES[Math.floor(Math.random() * PHRASES.length)]!;
    try {
      await sendInTaskThread(registry, message.channel.id, managerBotId, {
        reply: { messageReference: message },
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Gold)
            .setDescription(line),
        ],
      });
    } catch {
      // ignore (missing permissions, thread gone, etc.)
    }
  };
}
