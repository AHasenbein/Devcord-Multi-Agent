import "dotenv/config";
import { ZodError } from "zod";
import { loadAppConfig } from "./config/appConfig.js";
import { BotRegistry } from "./discord/botRegistry.js";
import { registerDiscordHandlers } from "./discord/registerHandlers.js";
import { OpenRouterClient } from "./openrouter/client.js";
import { TaskPipeline } from "./orchestrator/taskPipeline.js";
import { ThreadStateStore } from "./state/threadState.js";

async function main(): Promise<void> {
  try {
    const config = loadAppConfig(process.env);
    const registry = BotRegistry.fromManifest(config.manifest, process.env);
    const threadState = await ThreadStateStore.open();
    const openRouter = new OpenRouterClient(config.env.OPENROUTER_API_KEY);
    const pipeline = new TaskPipeline();

    registerDiscordHandlers(registry, config, { threadState, openRouter, pipeline });

    if (!openRouter.isConfigured()) {
      console.warn("[openrouter] OPENROUTER_API_KEY is not set — LLM calls will fail until configured.");
    }

    await registry.loginAll();
    console.log("[devcord] All bots logged in. Listening for !task ...");
  } catch (err) {
    if (err instanceof ZodError) {
      console.error("[config] Invalid environment or manifest-related input:");
      console.error(err.issues);
    } else {
      console.error("[devcord] Startup failed:", err);
    }
    process.exitCode = 1;
  }
}

void main();
