import { resolve } from "node:path";
import type { BotsManifest } from "./botsManifest.js";
import { loadBotsManifest, parseAppEnv } from "./botsManifest.js";

const DEFAULT_MANIFEST_RELATIVE = "./config/bots.example.json";

export type AppConfig = {
  env: ReturnType<typeof parseAppEnv>;
  paths: {
    /** Absolute path to the bot manifest JSON */
    botsManifestPath: string;
  };
  manifest: BotsManifest;
};

export function loadAppConfig(processEnv: NodeJS.ProcessEnv = process.env): AppConfig {
  const env = parseAppEnv(processEnv);
  const relative = env.BOTS_MANIFEST_PATH ?? DEFAULT_MANIFEST_RELATIVE;
  const botsManifestPath = resolve(relative);
  const manifest = loadBotsManifest(botsManifestPath);

  return {
    env,
    paths: { botsManifestPath },
    manifest,
  };
}
