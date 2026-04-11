import { GatewayIntentBits, Partials } from "discord.js";

/**
 * Central place to tune gateway intents when you add features (e.g. DMs, reactions).
 */
export function getGatewayIntents(): GatewayIntentBits[] {
  return [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.MessageContent,
  ];
}

export function getPartials(): Partials[] {
  return [];
}
