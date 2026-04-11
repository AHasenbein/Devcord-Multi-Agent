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
import { manifestAuthorName, sendInTaskThread } from "../discord/taskThreadMessaging.js";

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
  try {
    await sendInTaskThread(registry, thread.id, managerId, {
      embeds: [
        new EmbedBuilder()
          .setColor(Colors.Green)
          .setAuthor({ name: manifestAuthorName(registry, managerId) })
          .setTitle("Kickoff")
          .setDescription("Let's get started on building the app!"),
      ],
    });
  } catch (err) {
    console.error("[startTaskFromLab] first thread message failed", err);
  }
}

export async function startTaskFromLab(input: StartTaskInput): Promise<StartTaskResult> {
  const { registry, services, parentChannel, guildId, ownerUserId, taskDescription } = input;
  // #region agent log
  fetch("http://127.0.0.1:7462/ingest/33e61020-da19-4d46-87cb-22153dc65e67", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Debug-Session-Id": "aa1cf6" },
    body: JSON.stringify({
      sessionId: "aa1cf6",
      hypothesisId: "D",
      location: "startTaskFromLab.ts:entry",
      message: "thread name source",
      data: {
        reason: input.reason ?? "",
        titleForThread: truncateTitle(taskDescription),
        taskDescriptionHead: taskDescription.slice(0, 280),
      },
      timestamp: Date.now(),
    }),
  }).catch(() => {});
  // #endregion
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

  // Run pipeline in the background so lab-channel kickoff messages (manager handler) stay before / parallel to thread work.
  void services.pipeline.onTaskCreated(ctx).catch((err: unknown) => {
    console.error("[task-pipeline] onTaskCreated failed", err);
  });

  return {
    threadId: thread.id,
    taskThreadMention: `${thread}`,
  };
}
