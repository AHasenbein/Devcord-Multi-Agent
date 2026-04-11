import { Events } from "discord.js";
import type { AppConfig } from "../config/appConfig.js";
import type { BotRegistry } from "./botRegistry.js";
import type { LabSessionStore } from "../state/labSessionStore.js";
import { createLabManagerHandler } from "./handlers/labManager.js";
import { createQuestionAnswerHandler } from "./handlers/questionAnswer.js";
import { createTaskControlHandler } from "./handlers/taskControl.js";
import { createDevMentionFeatureHandler } from "./handlers/devFeaturePing.js";
import { createManagerThreadAckHandler } from "./handlers/managerThreadAck.js";
import { createTaskMessageHandler, type DiscordHandlerServices } from "./handlers/messageCreate.js";

export function registerDiscordHandlers(
  registry: BotRegistry,
  config: AppConfig,
  services: DiscordHandlerServices,
  sessions: LabSessionStore,
): void {
  const command = registry.getCommandBot();
  const taskHandler = createTaskMessageHandler(registry, config, services);
  const devMentionHandler = createDevMentionFeatureHandler(registry, config, services);
  // Avoid duplicate handlers when `tsx watch` reloads this module without tearing down the old client.
  command.client.removeAllListeners(Events.MessageCreate);
  command.client.on(Events.MessageCreate, async (message) => {
    await taskHandler(message);
    await devMentionHandler(message);
  });

  const qaChannelId = config.env.QUESTION_ANSWER_CHANNEL_ID;
  if (qaChannelId) {
    const qaBotId = config.env.QUESTION_ANSWER_BOT_ID ?? "qa";
    const qaBot = registry.getBotOrThrow(qaBotId);
    qaBot.client.once(Events.ClientReady, (ready) => {
      console.log(`[discord] Q&A bot ready: id=${qaBotId} userId=${ready.user.id} tag=${ready.user.tag}`);
    });
    qaBot.client.removeAllListeners(Events.MessageCreate);
    qaBot.client.on(
      Events.MessageCreate,
      createQuestionAnswerHandler(config, {
        openRouter: services.openRouter,
        registry,
        taskRuns: services.taskRuns,
        threadState: services.threadState,
      }, qaBot),
    );
    console.log(`[discord] Q&A enabled: bot="${qaBotId}" channel=${qaChannelId}`);
  } else {
    console.log("[discord] Q&A disabled: QUESTION_ANSWER_CHANNEL_ID is unset");
  }

  const managerBotId = config.env.LAB_MANAGER_BOT_ID ?? "manager";
  const managerBot = registry.getBot(managerBotId);
  if (managerBot) {
    const managerLabHandler = createLabManagerHandler(registry, managerBot, config, {
      ...services,
      sessions,
    });
    const taskControlHandler = createTaskControlHandler(registry, config, services);
    const managerThreadAck = createManagerThreadAckHandler(registry, config, services.threadState);

    managerBot.client.removeAllListeners(Events.MessageCreate);
    managerBot.client.on(
      Events.MessageCreate,
      async (message) => {
        await taskControlHandler(message);
        await managerLabHandler(message);
        await managerThreadAck(message);
      },
    );
    console.log(`[discord] Manager lab handler enabled: bot="${managerBotId}"`);
  } else {
    console.warn(`[discord] Manager lab handler skipped: bot "${managerBotId}" not found`);
  }

  for (const { client, definition } of registry.listBots()) {
    client.once(Events.ClientReady, (readyClient) => {
      console.log(`[discord] ${definition.id} ready as ${readyClient.user.tag}`);
    });
  }
}
