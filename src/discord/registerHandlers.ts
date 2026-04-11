import { Events } from "discord.js";
import type { AppConfig } from "../config/appConfig.js";
import type { BotRegistry } from "./botRegistry.js";
import { createTaskMessageHandler, type DiscordHandlerServices } from "./handlers/messageCreate.js";

export function registerDiscordHandlers(
  registry: BotRegistry,
  config: AppConfig,
  services: DiscordHandlerServices,
): void {
  const command = registry.getCommandBot();
  command.client.on(Events.MessageCreate, createTaskMessageHandler(registry, config, services));

  for (const { client, definition } of registry.listBots()) {
    client.once(Events.ClientReady, (readyClient) => {
      console.log(`[discord] ${definition.id} ready as ${readyClient.user.tag}`);
    });
  }
}
