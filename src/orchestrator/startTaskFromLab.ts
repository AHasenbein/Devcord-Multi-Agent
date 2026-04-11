import {
  Colors,
  EmbedBuilder,
  ThreadAutoArchiveDuration,
  type Message,
  type TextChannel,
  type ThreadChannel,
} from "discord.js";
import type { AgentRunContext } from "../agents/types.js";
import type { AppConfig } from "../config/appConfig.js";
import type { BotRegistry } from "../discord/botRegistry.js";
import type { OpenRouterClient } from "../openrouter/client.js";
import { TaskPipeline } from "./taskPipeline.js";
import type { TaskRunStore } from "../state/taskRunStore.js";
import type { ThreadStateStore } from "../state/threadState.js";
import type { ToolRunner } from "../tools/toolRunner.js";

export type StartTaskServices = {
  threadState: ThreadStateStore;
  taskRuns: TaskRunStore;
  openRouter: OpenRouterClient;
  toolRunner: ToolRunner;
  pipeline: TaskPipeline;
};

export type StartTaskInput = {
  registry: BotRegistry;
  config: AppConfig;
  services: StartTaskServices;
  parentChannel: TextChannel;
  guildId: string;
  ownerUserId: string;
  taskDescription: string;
  replyToMessage?: Message;
  reason?: string;
};

export type StartTaskResult = {
  threadId: string;
  taskThreadMention: string;
};

function truncateTitle(text: string, max = 90): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= max) {
    return cleaned || "task";
  }
  return `${cleaned.slice(0, max - 1)}...`;
}

async function postFirstThreadMessage(registry: BotRegistry, thread: ThreadChannel): Promise<void> {
  const managerId = process.env.LAB_MANAGER_BOT_ID ?? "manager";
  const poster = registry.getBot(managerId) ?? registry.getCommandBot();
  const ch = await poster.client.channels.fetch(thread.id);
  if (!ch?.isTextBased() || !ch.isSendable()) {
    return;
  }
  await ch.send({
    content: "Let's get started on building the app!",
  });
}

export async function startTaskFromLab(input: StartTaskInput): Promise<StartTaskResult> {
  const { registry, services, parentChannel, guildId, ownerUserId, taskDescription } = input;
  const thread = await parentChannel.threads.create({
    name: truncateTitle(taskDescription),
    autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
    reason: input.reason ?? "Devcord task thread",
  });

  services.threadState.upsertThread({
    threadId: thread.id,
    guildId,
    parentChannelId: parentChannel.id,
    ownerId: ownerUserId,
    createdAt: new Date().toISOString(),
    taskPreview: truncateTitle(taskDescription, 500),
    participatingBotIds: input.config.manifest.bots.map((b) => b.id),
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

  if (input.replyToMessage) {
    await input.replyToMessage.reply({ embeds: [ack] });
  } else {
    await parentChannel.send({ embeds: [ack] });
  }

  await postFirstThreadMessage(registry, thread);

  const ctx: AgentRunContext = {
    registry,
    threadState: services.threadState,
    taskRuns: services.taskRuns,
    openRouter: services.openRouter,
    toolRunner: services.toolRunner,
    parentChannel,
    taskThread: thread,
    taskDescription,
  };

  await services.pipeline.onTaskCreated(ctx);

  return {
    threadId: thread.id,
    taskThreadMention: `${thread}`,
  };
}
