import { Events } from "discord.js";
import type { AppConfig } from "../config/appConfig.js";
import type { BotRegistry } from "./botRegistry.js";
import { createQuestionAnswerHandler } from "./handlers/questionAnswer.js";
import { createTaskMessageHandler, type DiscordHandlerServices } from "./handlers/messageCreate.js";

export function registerDiscordHandlers(
  registry: BotRegistry,
  config: AppConfig,
  services: DiscordHandlerServices,
): void {
  const command = registry.getCommandBot();
  command.client.on(Events.MessageCreate, createTaskMessageHandler(registry, config, services));

  const qaChannelId = config.env.QUESTION_ANSWER_CHANNEL_ID;
  if (qaChannelId) {
    const qaBotId = config.env.QUESTION_ANSWER_BOT_ID ?? "qa";
    const qaBot = registry.getBotOrThrow(qaBotId);
    qaBot.client.on(
      Events.MessageCreate,
      createQuestionAnswerHandler(config, { openRouter: services.openRouter }, qaBot),
    );
    console.log(`[discord] Q&A enabled: bot="${qaBotId}" channel=${qaChannelId}`);
  }

  for (const { client, definition } of registry.listBots()) {
    client.once(Events.ClientReady, (readyClient) => {
      console.log(`[discord] ${definition.id} ready as ${readyClient.user.tag}`);
    });
  }
}
