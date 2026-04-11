import { ChannelType, Colors, EmbedBuilder, PermissionsBitField, type Message } from "discord.js";
import type { AppConfig } from "../../config/appConfig.js";
import type { BotRegistry } from "../botRegistry.js";
import { sendAsBot } from "../taskThreadMessaging.js";
import type { DiscordHandlerServices } from "./messageCreate.js";
import type { AgentRunContext } from "../../agents/types.js";

const LAB_TASK_THREAD_REPLY_BOT_ID = "dev";

function buildContext(message: Message, registry: BotRegistry, services: DiscordHandlerServices): AgentRunContext | undefined {
  if (!message.channel.isThread() || !message.inGuild()) {
    return undefined;
  }
  const parent = message.channel.parent;
  if (!parent || parent.type !== ChannelType.GuildText) {
    return undefined;
  }
  return {
    registry,
    threadState: services.threadState,
    taskRuns: services.taskRuns,
    openRouter: services.openRouter,
    toolRunner: services.toolRunner,
    parentChannel: parent,
    taskThread: message.channel,
    taskDescription: services.threadState.getThread(message.channel.id)?.taskPreview ?? "",
  };
}

function canControl(message: Message): boolean {
  const isOwner = message.channel.isThread() && message.channel.ownerId === message.author.id;
  const canManage = message.member?.permissions.has(PermissionsBitField.Flags.ManageMessages) ?? false;
  return isOwner || canManage;
}

function isLabTaskThread(message: Message, taskChannelId: string): boolean {
  return message.channel.isThread() && message.channel.parentId === taskChannelId;
}

async function sendControlReply(
  registry: BotRegistry,
  config: AppConfig,
  message: Message,
  title: string,
  color: number,
  description: string,
): Promise<void> {
  const embed = new EmbedBuilder().setColor(color).setTitle(title).setDescription(description);
  if (isLabTaskThread(message, config.env.TASK_CHANNEL_ID)) {
    try {
      await sendAsBot(registry, message.channel.id, LAB_TASK_THREAD_REPLY_BOT_ID, {
        embeds: [embed],
        reply: { messageReference: message },
      });
    } catch {
      try {
        await sendAsBot(registry, message.channel.id, LAB_TASK_THREAD_REPLY_BOT_ID, {
          embeds: [embed],
        });
      } catch {
        // ignore
      }
    }
    return;
  }
  await message.reply({ embeds: [embed] });
}

export function createTaskControlHandler(
  registry: BotRegistry,
  config: AppConfig,
  services: DiscordHandlerServices,
): (message: Message) => Promise<void> {
  return async (message: Message) => {
    if (message.author.bot || !message.inGuild()) {
      return;
    }

    const text = message.content.trim().toLowerCase();
    if (!["!pause-task", "!resume-task", "!cancel-task"].includes(text)) {
      return;
    }

    if (!message.channel.isThread()) {
      await sendControlReply(
        registry,
        config,
        message,
        "Thread-only command",
        Colors.Red,
        "Run this command inside a task thread.",
      );
      return;
    }

    if (!canControl(message)) {
      await sendControlReply(
        registry,
        config,
        message,
        "Permission required",
        Colors.Red,
        "Only the thread owner or a moderator (Manage Messages) can control this task.",
      );
      return;
    }

    const ctx = buildContext(message, registry, services);
    if (!ctx) {
      return;
    }

    if (text === "!pause-task") {
      const ok = await services.pipeline.pause(message.channel.id, message.author.id, ctx);
      await sendControlReply(
        registry,
        config,
        message,
        ok ? "Task paused" : "Pause failed",
        ok ? Colors.Orange : Colors.Red,
        ok ? "Pipeline is paused. Use `!resume-task` to continue." : "Could not pause this task.",
      );
      return;
    }

    if (text === "!resume-task") {
      const ok = await services.pipeline.resume(message.channel.id, message.author.id, ctx);
      await sendControlReply(
        registry,
        config,
        message,
        ok ? "Task resumed" : "Resume failed",
        ok ? Colors.Green : Colors.Red,
        ok ? "Pipeline resumed." : "Could not resume this task.",
      );
      return;
    }

    const ok = await services.pipeline.cancel(message.channel.id, message.author.id, "Manual cancel", ctx);
    await sendControlReply(
      registry,
      config,
      message,
      ok ? "Task cancelled" : "Cancel failed",
      ok ? Colors.Red : Colors.Orange,
      ok ? "Pipeline cancelled." : "Could not cancel this task.",
    );
  };
}
