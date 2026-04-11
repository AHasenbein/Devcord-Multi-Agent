import type { Client } from "discord.js";
import type { BotDefinition, BotsManifest } from "../config/botsManifest.js";
import { resolveBotToken } from "../config/botsManifest.js";
import { createDiscordClient } from "./createClient.js";

export type RegisteredBot = {
  definition: BotDefinition;
  client: Client;
};

/**
 * Runtime registry: one Discord.js client per manifest entry.
 * Add bots by extending the JSON manifest + env vars — no code changes required
 * unless you introduce new behaviors (see `src/agents/`).
 */
export class BotRegistry {
  private readonly byId = new Map<string, RegisteredBot>();
  private readonly commandBotId: string;

  private constructor(
    private readonly manifest: BotsManifest,
    private readonly env: NodeJS.ProcessEnv,
  ) {
    const commandBot = manifest.bots.find((b) => b.handlesCommands);
    if (!commandBot) {
      throw new Error("Manifest is missing a command bot (handlesCommands: true).");
    }
    this.commandBotId = commandBot.id;

    for (const definition of manifest.bots) {
      resolveBotToken(definition, this.env); // validate early
      const client = createDiscordClient();
      this.byId.set(definition.id, { definition, client });
    }
  }

  static fromManifest(manifest: BotsManifest, env: NodeJS.ProcessEnv): BotRegistry {
    return new BotRegistry(manifest, env);
  }

  getManifest(): BotsManifest {
    return this.manifest;
  }

  getCommandBot(): RegisteredBot {
    const bot = this.byId.get(this.commandBotId);
    if (!bot) {
      throw new Error(`Command bot "${this.commandBotId}" is not registered.`);
    }
    return bot;
  }

  getBot(botId: string): RegisteredBot | undefined {
    return this.byId.get(botId);
  }

  getBotOrThrow(botId: string): RegisteredBot {
    const bot = this.getBot(botId);
    if (!bot) {
      throw new Error(`Unknown bot id: "${botId}"`);
    }
    return bot;
  }

  /** Stable manifest order — use for pipelines that should respect config ordering. */
  listBots(): RegisteredBot[] {
    return this.manifest.bots
      .map((def) => this.byId.get(def.id))
      .filter((b): b is RegisteredBot => Boolean(b));
  }

  getBotsByRole(role: string): RegisteredBot[] {
    const r = role.toLowerCase();
    return this.listBots().filter((b) =>
      b.definition.roles.some((x) => x.toLowerCase() === r),
    );
  }

  async loginAll(): Promise<void> {
    await Promise.all(
      this.listBots().map(({ client, definition }) =>
        client.login(resolveBotToken(definition, this.env)),
      ),
    );
  }
}
