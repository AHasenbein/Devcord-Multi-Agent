import {
  ChannelType,
  Colors,
  EmbedBuilder,
  ThreadAutoArchiveDuration,
  type Message,
} from "discord.js";
import type { AppConfig } from "../../config/appConfig.js";
import type { BotRegistry } from "../botRegistry.js";
import type { ThreadStateStore } from "../../state/threadState.js";
import type { OpenRouterClient } from "../../openrouter/client.js";
import { TaskPipeline } from "../../orchestrator/taskPipeline.js";
import type { AgentRunContext } from "../../agents/types.js";

export type DiscordHandlerServices = {
  threadState: ThreadStateStore;
  openRouter: OpenRouterClient;
  pipeline: TaskPipeline;
};

const TASK_PATTERN = /^!task\s+(.+)/is;

function truncateTitle(text: string, max = 90): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= max) {
    return cleaned || "task";
  }
  return `${cleaned.slice(0, max - 1)}…`;
}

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
      const threadName = truncateTitle(taskDescription);
      const thread = await channel.threads.create({
        name: threadName,
        autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
        reason: "Devcord task thread",
      });

      const participatingBotIds = config.manifest.bots.map((b) => b.id);

      services.threadState.upsertThread({
        threadId: thread.id,
        guildId: message.guild.id,
        parentChannelId: channel.id,
        ownerId: message.author.id,
        createdAt: new Date().toISOString(),
        taskPreview: truncateTitle(taskDescription, 500),
        participatingBotIds,
      });
      await services.threadState.persist();

      const ack = new EmbedBuilder()
        .setColor(Colors.Green)
        .setTitle("Task thread created")
        .setDescription(`Discuss in ${thread}`)
        .addFields(
          { name: "Task", value: truncateTitle(taskDescription, 900) },
          { name: "Thread id", value: thread.id },
        );

      await message.reply({ embeds: [ack] });

      const ctx: AgentRunContext = {
        registry,
        threadState: services.threadState,
        openRouter: services.openRouter,
        parentChannel: channel,
        taskThread: thread,
        taskDescription,
      };

      await services.pipeline.onTaskCreated(ctx);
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
