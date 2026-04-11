import type { GuildTextBasedChannel, ThreadChannel } from "discord.js";
import type { BotRegistry } from "../discord/botRegistry.js";
import type { ThreadStateStore } from "../state/threadState.js";
import type { OpenRouterClient } from "../openrouter/client.js";
import type { TaskRunStore } from "../state/taskRunStore.js";
import type { ToolRunner } from "../tools/toolRunner.js";

/**
 * Context passed to agent pipeline steps. Extend this type as you add features
 * (e.g. tracing ids, budget caps, feature flags) without rewriting Discord handlers.
 */
export type AgentRunContext = {
  registry: BotRegistry;
  threadState: ThreadStateStore;
  taskRuns: TaskRunStore;
  openRouter: OpenRouterClient;
  toolRunner: ToolRunner;
  /** Where the user ran `!task` */
  parentChannel: GuildTextBasedChannel;
  /** Newly created task thread */
  taskThread: ThreadChannel;
  taskDescription: string;
};

/**
 * Optional hook implementations keyed by bot `id` from the manifest.
 * Return `true` if you handled the step entirely; `false` to fall back to defaults.
 */
export type AgentBehavior = {
  botId: string;
  /** Short system prompt or persona notes for future LLM calls */
  persona?: string;
};
