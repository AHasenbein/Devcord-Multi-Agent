import type { Message } from "discord.js";
import type { BotRegistry } from "../botRegistry.js";

/** Discord user ids for Lead SWE: dev bot and command bot (often the same manifest entry). */
export function getLeadSweUserIds(registry: BotRegistry): Set<string> {
  const ids = new Set<string>();
  const cmd = registry.getCommandBot().client.user?.id;
  if (cmd) {
    ids.add(cmd);
  }
  const dev = registry.getBot("dev")?.client.user?.id;
  if (dev) {
    ids.add(dev);
  }
  return ids;
}

/** True if the user @mentioned Lead SWE or replied to a Lead SWE message. */
export function messageAddressesLeadSwe(registry: BotRegistry, message: Message): boolean {
  const ids = getLeadSweUserIds(registry);
  for (const id of ids) {
    if (message.mentions.users.has(id)) {
      return true;
    }
  }
  const replied = message.mentions.repliedUser;
  if (replied && ids.has(replied.id)) {
    return true;
  }
  return false;
}

/** True if any Lead SWE id appears in explicit @mentions (not reply-only). */
export function hasExplicitLeadSweMention(registry: BotRegistry, message: Message): boolean {
  const ids = getLeadSweUserIds(registry);
  for (const id of ids) {
    if (message.mentions.users.has(id)) {
      return true;
    }
  }
  return false;
}
