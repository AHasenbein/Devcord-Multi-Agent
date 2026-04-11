import type { BotsManifest } from "../config/botsManifest.js";
import type { AgentBehavior } from "./types.js";

function defaultPersona(bot: BotsManifest["bots"][number]): string | undefined {
  if (bot.roles.some((r) => r.toLowerCase() === "developer")) {
    return "Implementation engineer";
  }
  if (bot.roles.some((r) => r.toLowerCase() === "qa" || r.toLowerCase() === "researcher")) {
    return "QA / researcher";
  }
  if (bot.roles.some((r) => r.toLowerCase() === "manager")) {
    return "Engineering manager";
  }
  return undefined;
}

/**
 * Central registry for per-bot “brains”. Extend mapping logic or load plugins here.
 */
export function buildBehaviorsForManifest(manifest: BotsManifest): Map<string, AgentBehavior> {
  const map = new Map<string, AgentBehavior>();
  for (const bot of manifest.bots) {
    map.set(bot.id, { botId: bot.id, persona: defaultPersona(bot) });
  }
  return map;
}
