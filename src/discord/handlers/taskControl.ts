import { ChannelType, Colors, EmbedBuilder, PermissionsBitField, type Message } from "discord.js";
import type { AppConfig } from "../../config/appConfig.js";
import type { BotRegistry } from "../botRegistry.js";
import type { DiscordHandlerServices } from "./messageCreate.js";
import type { AgentRunContext } from "../../agents/types.js";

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

async function sendControlReply(message: Message, title: string, color: number, description: string): Promise<void> {
  await message.reply({
    embeds: [new EmbedBuilder().setColor(color).setTitle(title).setDescription(description)],
  });
}

export function createTaskControlHandler(
  registry: BotRegistry,
  _config: AppConfig,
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
      await sendControlReply(message, "Thread-only command", Colors.Red, "Run this command inside a task thread.");
      return;
    }

    if (!canControl(message)) {
      await sendControlReply(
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
        message,
        ok ? "Task resumed" : "Resume failed",
        ok ? Colors.Green : Colors.Red,
        ok ? "Pipeline resumed." : "Could not resume this task.",
      );
      return;
    }

    const ok = await services.pipeline.cancel(message.channel.id, message.author.id, "Manual cancel", ctx);
    await sendControlReply(
      message,
      ok ? "Task cancelled" : "Cancel failed",
      ok ? Colors.Red : Colors.Red,
      ok ? "Pipeline cancelled." : "Could not cancel this task.",
    );
  };
}
