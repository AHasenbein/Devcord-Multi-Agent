import {
  ChannelType,
  Colors,
  EmbedBuilder,
  type Message,
} from "discord.js";
import type { AppConfig } from "../../config/appConfig.js";
import type { BotRegistry } from "../botRegistry.js";
import type { TaskRunStore } from "../../state/taskRunStore.js";
import type { ThreadStateStore } from "../../state/threadState.js";
import type { OpenRouterClient } from "../../openrouter/client.js";
import { TaskPipeline } from "../../orchestrator/taskPipeline.js";
import { startTaskFromLab } from "../../orchestrator/startTaskFromLab.js";
import type { ToolRunner } from "../../tools/toolRunner.js";

export type DiscordHandlerServices = {
  threadState: ThreadStateStore;
  taskRuns: TaskRunStore;
  openRouter: OpenRouterClient;
  toolRunner: ToolRunner;
  pipeline: TaskPipeline;
};

const TASK_PATTERN = /^!task\s+(.+)/is;

export function createTaskMessageHandler(
  registry: BotRegistry,
  config: AppConfig,
  services: DiscordHandlerServices,
): (message: Message) => Promise<void> {
  return async (message: Message) => {
    if (message.author.bot) {
      return;
    }
    if (!message.inGuild()) {
      return;
    }
    if (message.channelId !== config.env.TASK_CHANNEL_ID) {
      return;
    }

    const match = message.content.match(TASK_PATTERN);
    if (!match?.[1]) {
      return;
    }

    const taskDescription = match[1].trim();
    if (!taskDescription) {
      return;
    }

    const channel = message.channel;
    if (channel.type !== ChannelType.GuildText) {
      await message.reply({
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Red)
            .setTitle("Unsupported channel")
            .setDescription("Run `!task` in a server text channel."),
        ],
      });
      return;
    }

    try {
      await startTaskFromLab({
        registry,
        config,
        services,
        parentChannel: channel,
        guildId: message.guild.id,
        ownerUserId: message.author.id,
        taskDescription,
        replyToMessage: message,
        reason: "Dev command (!task)",
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await message.reply({
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Red)
            .setTitle("Failed to create task thread")
            .setDescription(detail),
        ],
      });
    }
  };
}
