import "dotenv/config";
import sodium from "libsodium-wrappers";
import { ZodError } from "zod";
import { loadAppConfig } from "./config/appConfig.js";
import { BotRegistry } from "./discord/botRegistry.js";
import { registerDiscordHandlers } from "./discord/registerHandlers.js";
import { OpenRouterClient } from "./openrouter/client.js";
import { ManagerStatusScheduler } from "./orchestrator/managerStatusScheduler.js";
import { TaskPipeline } from "./orchestrator/taskPipeline.js";
import { LabSessionStore } from "./state/labSessionStore.js";
import { TaskRunStore } from "./state/taskRunStore.js";
import { ThreadStateStore } from "./state/threadState.js";
import { ToolRunner } from "./tools/toolRunner.js";
import { destroyAllQaVoiceConnections } from "./discord/voice/qaVoiceSession.js";

async function main(): Promise<void> {
  try {
    await sodium.ready;
    const config = loadAppConfig(process.env);
    const registry = BotRegistry.fromManifest(config.manifest, process.env);
    const threadState = await ThreadStateStore.open();
    const labSessions = await LabSessionStore.open();
    const taskRuns = await TaskRunStore.open();
    const openRouter = new OpenRouterClient(config.env.OPENROUTER_API_KEY);
    const toolRunner = new ToolRunner(config.env.CODE_WORK_ROOT, config.env.TOOLRUNNER_EXEC_MODE);
    const pipeline = new TaskPipeline();

    registerDiscordHandlers(
      registry,
      config,
      { threadState, taskRuns, openRouter, toolRunner, pipeline },
      labSessions,
    );
    const statusScheduler = new ManagerStatusScheduler(registry, config, labSessions, openRouter, taskRuns);

    console.log("[devcord] resolved env", {
      cwd: process.cwd(),
      taskChannelId: config.env.TASK_CHANNEL_ID,
      questionAnswerChannelId: config.env.QUESTION_ANSWER_CHANNEL_ID ?? "(unset)",
      questionAnswerBotId: config.env.QUESTION_ANSWER_BOT_ID ?? "qa",
      labManagerBotId: config.env.LAB_MANAGER_BOT_ID ?? "manager",
      labManagerTriggerMode: config.env.LAB_MANAGER_TRIGGER_MODE ?? "all",
      toolRunnerMode: toolRunner.getMode(),
      codeWorkRoot: toolRunner.getRoot(),
      taskMaxWallMs: config.env.TASK_MAX_WALL_MS,
      taskMaxSteps: config.env.TASK_MAX_STEPS,
      qaTrace: process.env.QA_TRACE?.trim() === "1",
    });

    if (!openRouter.isConfigured()) {
      console.warn("[openrouter] OPENROUTER_API_KEY is not set — LLM calls will fail until configured.");
    }

    await registry.loginAll();
    statusScheduler.start();
    console.log(`[devcord] All bots logged in (pid=${process.pid}). Listening for !task ...`);

    const shutdown = (signal: string): void => {
      console.log(`[devcord] shutdown signal received: ${signal}`);
      statusScheduler.stop();
      destroyAllQaVoiceConnections();
      for (const { client } of registry.listBots()) {
        client.destroy();
      }
    };
    process.once("SIGINT", () => shutdown("SIGINT"));
    process.once("SIGTERM", () => shutdown("SIGTERM"));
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
