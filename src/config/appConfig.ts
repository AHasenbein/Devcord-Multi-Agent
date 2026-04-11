import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { BotsManifest } from "./botsManifest.js";
import type { AppEnv } from "./botsManifest.js";
import { loadBotsManifest, parseAppEnv } from "./botsManifest.js";

const DEFAULT_MANIFEST_RELATIVE = "./config/bots.example.json";

/** Subfolder on the user Desktop when `CODE_WORK_ROOT` is unset. */
const DEFAULT_DESKTOP_WORK_REL = join("Desktop", "DevcordTasks");

function resolveCodeWorkRoot(env: AppEnv): string {
  const raw = env.CODE_WORK_ROOT?.trim();
  if (raw) {
    return resolve(raw);
  }
  return resolve(join(homedir(), DEFAULT_DESKTOP_WORK_REL));
}

export type AppConfig = {
  /** Parsed env with a concrete absolute `CODE_WORK_ROOT`. */
  env: AppEnv & { CODE_WORK_ROOT: string };
  paths: {
    /** Absolute path to the bot manifest JSON */
    botsManifestPath: string;
  };
  manifest: BotsManifest;
};

export function loadAppConfig(processEnv: NodeJS.ProcessEnv = process.env): AppConfig {
  const envRaw = parseAppEnv(processEnv);
  const env: AppEnv & { CODE_WORK_ROOT: string } = {
    ...envRaw,
    CODE_WORK_ROOT: resolveCodeWorkRoot(envRaw),
  };
  const relative = env.BOTS_MANIFEST_PATH ?? DEFAULT_MANIFEST_RELATIVE;
  const botsManifestPath = resolve(relative);
  const manifest = loadBotsManifest(botsManifestPath);

  return {
    env,
    paths: { botsManifestPath },
    manifest,
  };
}
