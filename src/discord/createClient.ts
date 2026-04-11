import { Client, Options } from "discord.js";
import { getGatewayIntents, getPartials } from "./intents.js";

export function createDiscordClient(): Client {
  return new Client({
    intents: getGatewayIntents(),
    partials: getPartials(),
    // Sensible defaults; adjust if you shard or need different caching.
    makeCache: Options.cacheWithLimits({
      MessageManager: { maxSize: 50 },
    }),
  });
}
