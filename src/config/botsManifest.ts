import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

const snowflake = z
  .string()
  .regex(/^\d{17,20}$/, "Expected a Discord snowflake (numeric id)");

export const botDefinitionSchema = z.object({
  id: z
    .string()
    .min(1)
    .regex(/^[a-z0-9_-]+$/i, "Bot id should be alphanumeric, dash, or underscore"),
  displayName: z.string().min(1),
  tokenEnvKey: z.string().min(1),
  clientIdEnvKey: z.string().min(1).optional(),
  roles: z.array(z.string().min(1)).default([]),
  defaultOpenRouterModel: z.string().min(1),
  modelEnvKey: z.string().min(1).optional(),
  handlesCommands: z.boolean().default(false),
  postThreadStub: z.boolean().default(true),
});

export const botsManifestSchema = z.object({
  bots: z.array(botDefinitionSchema).min(1),
});

export type BotDefinition = z.infer<typeof botDefinitionSchema>;
export type BotsManifest = z.infer<typeof botsManifestSchema>;

export function loadBotsManifest(manifestPath: string): BotsManifest {
  const absolute = resolve(manifestPath);
  const raw = readFileSync(absolute, "utf8");
  const json: unknown = JSON.parse(raw);
  const manifest = botsManifestSchema.parse(json);

  const commandBots = manifest.bots.filter((b) => b.handlesCommands);
  if (commandBots.length !== 1) {
    throw new Error(
      `Manifest must have exactly one bot with "handlesCommands": true; found ${commandBots.length}.`,
    );
  }

  const ids = new Set<string>();
  for (const bot of manifest.bots) {
    if (ids.has(bot.id)) {
      throw new Error(`Duplicate bot id in manifest: "${bot.id}"`);
    }
    ids.add(bot.id);
  }

  return manifest;
}

export function resolveBotToken(bot: BotDefinition, env: NodeJS.ProcessEnv): string {
  const token = env[bot.tokenEnvKey];
  if (!token?.trim()) {
    throw new Error(
      `Missing Discord token: set "${bot.tokenEnvKey}" in your environment for bot "${bot.id}".`,
    );
  }
  return token.trim();
}

export function resolveModelForBot(bot: BotDefinition, env: NodeJS.ProcessEnv): string {
  if (bot.modelEnvKey) {
    const override = env[bot.modelEnvKey]?.trim();
    if (override) {
      return override;
    }
  }
  return bot.defaultOpenRouterModel;
}

/**
 * Dev model for task pipeline / codegen. When `highCompute`, prefers OPENROUTER_MODEL_DEV_HIGH_COMPUTE when set.
 */
export function resolveDevModelForPipeline(
  dev: BotDefinition | undefined,
  env: NodeJS.ProcessEnv,
  highCompute: boolean,
): string {
  if (highCompute) {
    const hc = env.OPENROUTER_MODEL_DEV_HIGH_COMPUTE?.trim();
    if (hc) {
      return hc;
    }
  }
  return dev ? resolveModelForBot(dev, env) : "openai/gpt-4o-mini";
}

export const appEnvSchema = z.object({
  TASK_CHANNEL_ID: snowflake,
  UPDATES_CHANNEL_ID: snowflake.optional(),
  /** When set, `QUESTION_ANSWER_BOT_ID` (default `qa`) replies to every user message here. */
  QUESTION_ANSWER_CHANNEL_ID: snowflake.optional(),
  /** Manifest bot `id` that handles Q&A (defaults to `qa`). */
  QUESTION_ANSWER_BOT_ID: z.string().min(1).optional(),
  /** Manifest bot `id` that handles planning in lab (defaults to `manager`). */
  LAB_MANAGER_BOT_ID: z.string().min(1).optional(),
  LAB_MANAGER_TRIGGER_MODE: z
    .enum(["mention", "phrase", "mention_or_phrase", "all"])
    .optional(),
  LAB_MANAGER_PHRASE_PREFIX: z.string().min(1).optional(),
  MANAGER_STATUS_INTERVAL_MS: z.coerce.number().int().positive().optional().default(60_000),
  MANAGER_STATUS_TARGET: z.enum(["updates", "lab"]).optional(),
  OPENROUTER_MODEL_MANAGER_STATUS: z.string().min(1).optional(),
  LAB_SESSION_FILE_PATH: z.string().min(1).optional(),
  CODE_WORK_ROOT: z.string().min(1).optional(),
  TOOLRUNNER_EXEC_MODE: z.enum(["noop", "allowlist"]).optional(),
  TASK_MAX_WALL_MS: z.coerce.number().int().positive().optional().default(300_000),
  TASK_MAX_STEPS: z.coerce.number().int().positive().optional().default(40),
  BOTS_MANIFEST_PATH: z.string().min(1).optional(),
  OPENROUTER_API_KEY: z
    .string()
    .optional()
    .transform((v) => (v?.trim() ? v.trim() : undefined)),
});

export type AppEnv = z.infer<typeof appEnvSchema>;

export function parseAppEnv(env: NodeJS.ProcessEnv): AppEnv {
  return appEnvSchema.parse({
    TASK_CHANNEL_ID: env.TASK_CHANNEL_ID,
    UPDATES_CHANNEL_ID: env.UPDATES_CHANNEL_ID,
    QUESTION_ANSWER_CHANNEL_ID: env.QUESTION_ANSWER_CHANNEL_ID,
    QUESTION_ANSWER_BOT_ID: env.QUESTION_ANSWER_BOT_ID,
    LAB_MANAGER_BOT_ID: env.LAB_MANAGER_BOT_ID,
    LAB_MANAGER_TRIGGER_MODE: env.LAB_MANAGER_TRIGGER_MODE,
    LAB_MANAGER_PHRASE_PREFIX: env.LAB_MANAGER_PHRASE_PREFIX,
    MANAGER_STATUS_INTERVAL_MS: env.MANAGER_STATUS_INTERVAL_MS,
    MANAGER_STATUS_TARGET: env.MANAGER_STATUS_TARGET,
    OPENROUTER_MODEL_MANAGER_STATUS: env.OPENROUTER_MODEL_MANAGER_STATUS,
    LAB_SESSION_FILE_PATH: env.LAB_SESSION_FILE_PATH,
    CODE_WORK_ROOT: env.CODE_WORK_ROOT,
    TOOLRUNNER_EXEC_MODE: env.TOOLRUNNER_EXEC_MODE,
    TASK_MAX_WALL_MS: env.TASK_MAX_WALL_MS,
    TASK_MAX_STEPS: env.TASK_MAX_STEPS,
    BOTS_MANIFEST_PATH: env.BOTS_MANIFEST_PATH,
    OPENROUTER_API_KEY: env.OPENROUTER_API_KEY,
  });
}
