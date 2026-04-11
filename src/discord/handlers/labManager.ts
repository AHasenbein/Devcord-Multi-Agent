import {
  ChannelType,
  Colors,
  EmbedBuilder,
  PermissionsBitField,
  type Message,
  type TextChannel,
  type ThreadChannel,
} from "discord.js";
import type { AgentRunContext } from "../../agents/types.js";
import type { AppConfig } from "../../config/appConfig.js";
import { resolveModelForBot } from "../../config/botsManifest.js";
import type { BotRegistry, RegisteredBot } from "../botRegistry.js";
import type { ChatMessage, OpenRouterClient } from "../../openrouter/client.js";
import type { LabSessionStore } from "../../state/labSessionStore.js";
import { buildLabSessionId } from "../../state/labSessionStore.js";
import type { StartTaskServices } from "../../orchestrator/startTaskFromLab.js";
import { startTaskFromLab } from "../../orchestrator/startTaskFromLab.js";
import { manifestAuthorName, sendAsBot, sendInTaskThread } from "../taskThreadMessaging.js";

const MANAGER_HISTORY_LIMIT = 10;
const MAX_CLEAR_MESSAGES = 500;
const DEV_HANDOFF_ACK_DELAY_MS = Number.parseInt(process.env.DEV_HANDOFF_ACK_DELAY_MS ?? "450", 10) || 450;
const DEV_THREAD_UPDATE_DELAY_MS = Number.parseInt(process.env.DEV_THREAD_UPDATE_DELAY_MS ?? "300", 10) || 300;

type ManagerDecision = {
  action: "plan_reply" | "start_task";
  userFacingAck: string;
  taskDescription?: string;
  updatedSpec?: string;
};

export type LabManagerServices = StartTaskServices & {
  openRouter: OpenRouterClient;
  sessions: LabSessionStore;
};

function clip(text: string, max = 1800): string {
  const t = text.trim();
  if (t.length <= max) {
    return t;
  }
  return `${t.slice(0, max - 1)}...`;
}

async function safeReply(message: Message, content: string): Promise<void> {
  const body = clip(content, 1800) || "I hit an unexpected reply issue. Please try again.";
  const embed = new EmbedBuilder().setColor(Colors.Gold).setDescription(body);
  try {
    await message.reply({ embeds: [embed] });
  } catch {
    if (message.channel.isTextBased() && message.channel.isSendable()) {
      await message.channel.send({ embeds: [embed] });
    }
  }
}

async function sendDevKickoffAck(
  registry: BotRegistry,
  channelId: string,
  threadMention: string,
): Promise<void> {
  try {
    await sendAsBot(registry, channelId, "dev", {
      embeds: [
        new EmbedBuilder()
          .setColor(Colors.Blurple)
          .setAuthor({ name: manifestAuthorName(registry, "dev") })
          .setTitle("Build started")
          .setDescription(
            `Got it — working on it now. I'll post progress in ${threadMention} as I build.`,
          ),
      ],
    });
  } catch {
    // ignore (channel gone / permissions)
  }
}

async function sendDevThreadStartUpdate(registry: BotRegistry, threadId: string): Promise<void> {
  try {
    await sendInTaskThread(registry, threadId, "dev", {
      embeds: [
        new EmbedBuilder()
          .setColor(Colors.Blurple)
          .setAuthor({ name: manifestAuthorName(registry, "dev") })
          .setTitle("Live updates")
          .setDescription(
            "Watch this thread for **Step 1/4–4/4** posts (Dev → QA → codegen → Manager) as the run progresses.",
          ),
      ],
    });
  } catch {
    // ignore
  }
}

function parseManagerDecision(raw: string): ManagerDecision | undefined {
  const trimmed = raw.trim();
  const normalized = trimmed
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    const json = JSON.parse(normalized) as Partial<ManagerDecision>;
    if (json.action !== "plan_reply" && json.action !== "start_task") {
      return undefined;
    }
    return {
      action: json.action,
      userFacingAck: typeof json.userFacingAck === "string" ? clip(json.userFacingAck, 1800) : "",
      taskDescription: typeof json.taskDescription === "string" ? clip(json.taskDescription, 1500) : undefined,
      updatedSpec: typeof json.updatedSpec === "string" ? clip(json.updatedSpec, 3000) : undefined,
    };
  } catch {
    return undefined;
  }
}

function shouldTrigger(
  message: Message,
  managerBotUserId: string,
  mode: "mention" | "phrase" | "mention_or_phrase" | "all",
  phrasePrefix: string,
): boolean {
  if (mode === "all") {
    return true;
  }

  const mention = message.mentions.users.has(managerBotUserId);
  const phrase = message.content.trim().toLowerCase().startsWith(phrasePrefix.toLowerCase());

  if (mode === "mention") {
    return mention;
  }
  if (mode === "phrase") {
    return phrase;
  }
  return mention || phrase;
}

function isClearChatIntent(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (/\bdon'?t\s+(clear|delete|remove)\b/.test(t) || /\bdo not\s+(clear|delete|remove)\b/.test(t)) {
    return false;
  }
  return (
    t.includes("clear all messages in this chat") ||
    t.includes("clear all messages in this channel") ||
    t.includes("delete all messages in this chat") ||
    t.includes("delete all messages in this channel") ||
    t.includes("remove all messages in this chat") ||
    t.includes("remove all messages in this channel") ||
    t.includes("clear this chat") ||
    t.includes("clear this channel") ||
    t.includes("delete this chat") ||
    t.includes("delete this channel") ||
    t.includes("remove this chat") ||
    t.includes("remove this channel") ||
    /\b(clear|delete|remove)\s+chat\b/.test(t) ||
    /\b(clear|delete|remove)\s+channel\b/.test(t)
  );
}

type ThreadDeleteScope = "current" | "all_active_lab" | undefined;

function getThreadDeleteScope(text: string): ThreadDeleteScope {
  const t = text.trim().toLowerCase();
  if (/\bdon'?t\s+(delete|remove|clear)\b/.test(t) || /\bdo not\s+(delete|remove|clear)\b/.test(t)) {
    return undefined;
  }
  if (
    t.includes("delete this thread") ||
    t.includes("delete current thread") ||
    t.includes("remove this thread") ||
    t.includes("clear this thread") ||
    t.includes("clear current thread") ||
    /\b(delete|remove|clear)\s+the\s+thread\b/.test(t) ||
    /\b(delete|remove|clear)\s+thread\b/.test(t)
  ) {
    return "current";
  }
  if (
    t.includes("delete all current discord threads") ||
    t.includes("delete all current threads") ||
    t.includes("delete all threads") ||
    t.includes("remove all threads") ||
    t.includes("clear all threads") ||
    t.includes("clear all current threads")
  ) {
    return "all_active_lab";
  }
  return undefined;
}

function isAddressedToManagerAlias(text: string): boolean {
  return /\b(lead\s*bot|manager\s*bot|manger\s*bot|hey\s*manager|leadbot|managerbot|mangerbot)\b/i.test(text);
}

function hasExplicitStartIntent(text: string): boolean {
  return /\b(start|go ahead|build now|begin now|ship it|execute)\b/i.test(text);
}

/**
 * True when the user is only confirming kickoff (no new product spec in this message).
 * In that case we must use the accumulated lab {@link LabSession.draftSpec}, not the LLM's
 * `taskDescription` (which can hallucinate unrelated app names).
 */
function isKickoffConfirmationOnly(text: string): boolean {
  const stripped = text
    .replace(/<@!?\d+>/g, "")
    .replace(/^(lead\s*bot|manager\s*bot|hey\s*manager)\s+/i, "")
    .trim();
  if (stripped.length > 160) {
    return false;
  }
  return (
    /^(start(\s+building)?|go\s+ahead|build\s+now|begin(\s+now)?|ship\s+it|execute|yes[.!,]?\s*(start|go)?)\b/i.test(
      stripped,
    ) ||
    /^just\s+start(ing)?\b/i.test(stripped) ||
    /^(start|build)\s+(it|now)\b/i.test(stripped) ||
    /^let'?s\s+(go|build|start)\b/i.test(stripped)
  );
}

/** Final task text for `start_task`: session draft + latest message, or draft-only on pure "go" messages. */
function buildKickoffTaskDescription(draftSpec: string, userPrompt: string): string {
  const draft = draftSpec.trim();
  const latest = userPrompt.trim();
  if (isKickoffConfirmationOnly(latest) && draft.length > 0) {
    return draft;
  }
  return [draft, latest].filter(Boolean).join("\n\n");
}

function isGenericBuildIntent(text: string): boolean {
  return /\b(let'?s make|make an app|build an app|create an app|make a website|build a website)\b/i.test(text);
}

/** Natural-language cancel (e.g. "lead bot cancel task", "clear task", "delete this task") */
function isCancelTaskIntent(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (
    /\bdon'?t\s+(cancel|clear|delete|remove|stop)\b/.test(t) ||
    /\bdo not\s+(cancel|clear|delete|remove|stop)\b/.test(t)
  ) {
    return false;
  }
  return (
    /\bcancel\s+task\b/.test(t) ||
    /\bcancel\s+this\s+task\b/.test(t) ||
    /\bcancel\s+the\s+task\b/.test(t) ||
    /\b(clear|delete|remove)\s+task\b/.test(t) ||
    /\b(clear|delete|remove)\s+this\s+task\b/.test(t) ||
    /\b(clear|delete|remove)\s+the\s+task\b/.test(t) ||
    /\b(stop|abort)\s+(this\s+|the\s+)?task\b/.test(t) ||
    /\b(?:let'?s|lets)\s+cancel\b/.test(t) ||
    /\bcancel\s+(it|now)\b/.test(t)
  );
}

function canControlTaskInThread(message: Message, thread: ThreadChannel): boolean {
  const isOwner = thread.ownerId === message.author.id;
  const canManage = message.member?.permissions.has(PermissionsBitField.Flags.ManageMessages) ?? false;
  return isOwner || canManage;
}

function buildAgentContextForThread(
  registry: BotRegistry,
  services: LabManagerServices,
  thread: ThreadChannel,
): AgentRunContext | undefined {
  const parent = thread.parent;
  if (!parent || parent.type !== ChannelType.GuildText) {
    return undefined;
  }
  return {
    registry,
    threadState: services.threadState,
    taskRuns: services.taskRuns,
    openRouter: services.openRouter,
    toolRunner: services.toolRunner,
    parentChannel: parent,
    taskThread: thread,
    taskDescription: services.threadState.getThread(thread.id)?.taskPreview ?? "",
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function clearRecentMessages(
  channel: TextChannel,
  keepMessageId: string,
  maxToDelete: number,
): Promise<{ deleted: number; scanned: number }> {
  let deleted = 0;
  let scanned = 0;
  let before: string | undefined;

  while (deleted < maxToDelete) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (batch.size === 0) {
      break;
    }
    scanned += batch.size;
    before = batch.lastKey();

    const candidates = batch.filter((m) => m.id !== keepMessageId);
    if (candidates.size === 0) {
      if (batch.size < 100) {
        break;
      }
      continue;
    }

    const roomLeft = maxToDelete - deleted;
    const limited = [...candidates.values()].slice(0, roomLeft);
    const deletedBatch = await channel.bulkDelete(limited, true);
    deleted += deletedBatch.size;

    if (batch.size < 100 || deleted >= maxToDelete) {
      break;
    }
  }

  return { deleted, scanned };
}

function getDecisionPrompt(
  userPrompt: string,
  draftSpec: string,
  transcript: string,
): ChatMessage[] {
  return [
    {
      role: "system",
      content: [
        "You are the Manager bot in a Discord engineering pod.",
        "Decide whether to keep planning or start implementation.",
        "Return ONLY valid JSON with keys: action, userFacingAck, taskDescription, updatedSpec.",
        'action must be "plan_reply" or "start_task".',
        "If the user clearly asks to begin coding/building now, choose start_task.",
        "userFacingAck should be short and friendly.",
        "For start_task, taskDescription is optional metadata only — the host will build the real task string from the saved draft spec + the user's messages (do not invent a different product or reuse unrelated examples).",
      ].join(" "),
    },
    {
      role: "user",
      content: [
        `Current draft spec: ${draftSpec || "(empty)"}`,
        `Recent chat: ${transcript || "(none)"}`,
        `Latest message: ${userPrompt}`,
      ].join("\n"),
    },
  ];
}

async function fetchTranscript(message: Message): Promise<string> {
  const recent = await message.channel.messages.fetch({ limit: MANAGER_HISTORY_LIMIT });
  const ordered = [...recent.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  return ordered
    .filter((m) => !m.author.bot)
    .map((m) => `${m.author.username}: ${clip(m.content, 250)}`)
    .join(" | ");
}

export function createLabManagerHandler(
  registry: BotRegistry,
  managerBot: RegisteredBot,
  config: AppConfig,
  services: LabManagerServices,
): (message: Message) => Promise<void> {
  const triggerMode = config.env.LAB_MANAGER_TRIGGER_MODE ?? "mention_or_phrase";
  const phrasePrefix = (config.env.LAB_MANAGER_PHRASE_PREFIX ?? "hey manager").trim();

  return async (message: Message) => {
    const managerUserId = managerBot.client.user?.id;
    if (!managerUserId) {
      return;
    }
    if (message.author.bot) {
      return;
    }
    if (!message.inGuild()) {
      return;
    }
    const inLabChannel = message.channelId === config.env.TASK_CHANNEL_ID;
    const inLabTaskThread =
      message.channel.isThread() && message.channel.parentId === config.env.TASK_CHANNEL_ID;
    if (!inLabChannel && !inLabTaskThread) {
      return;
    }
    const userPrompt = message.content.trim();
    if (!userPrompt) {
      return;
    }

    const clearIntent = isClearChatIntent(userPrompt);
    const addressedAlias = message.mentions.users.has(managerUserId) || isAddressedToManagerAlias(userPrompt);
    /** In a lab task thread, allow cancel/delete-current without saying “lead bot”. */
    const threadPriorityIntent =
      inLabTaskThread &&
      (isCancelTaskIntent(userPrompt) || getThreadDeleteScope(userPrompt) === "current");

    const sessionForFollowUp = services.sessions.getByOwner(
      message.guildId,
      message.channelId,
      message.author.id,
    );
    const labPlanningFollowUp =
      inLabChannel &&
      !inLabTaskThread &&
      sessionForFollowUp?.phase === "planning" &&
      sessionForFollowUp.awaitingPlanningReply === true;

    // #region agent log
    fetch("http://127.0.0.1:7462/ingest/33e61020-da19-4d46-87cb-22153dc65e67", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Debug-Session-Id": "aa1cf6" },
      body: JSON.stringify({
        sessionId: "aa1cf6",
        hypothesisId: "E",
        location: "labManager.ts:followUpGate",
        message: "manager routing",
        data: {
          labPlanningFollowUp,
          phase: sessionForFollowUp?.phase,
          awaitingPlanningReply: sessionForFollowUp?.awaitingPlanningReply,
          draftSpecLen: sessionForFollowUp?.draftSpec?.length ?? 0,
          draftSpecHead: sessionForFollowUp?.draftSpec?.slice(0, 120) ?? "",
          userPromptHead: userPrompt.slice(0, 120),
        },
        timestamp: Date.now(),
      }),
    }).catch(() => {});
    // #endregion

    if (
      !shouldTrigger(message, managerUserId, triggerMode, phrasePrefix) &&
      !addressedAlias &&
      !threadPriorityIntent &&
      !labPlanningFollowUp
    ) {
      return;
    }

    if (clearIntent) {
      if (message.channel.type !== ChannelType.GuildText) {
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Red)
              .setTitle("Lab-channel action")
              .setDescription("Run chat cleanup from the lab text channel."),
          ],
        });
        return;
      }

      const canRequesterManage =
        message.member?.permissions.has(PermissionsBitField.Flags.ManageMessages) ?? false;
      if (!canRequesterManage) {
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Red)
              .setTitle("Permission required")
              .setDescription("You need the **Manage Messages** permission to run chat cleanup."),
          ],
        });
        return;
      }

      const botCanManage =
        message.guild.members.me
          ?.permissionsIn(message.channel)
          .has(PermissionsBitField.Flags.ManageMessages) ?? false;
      if (!botCanManage) {
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Red)
              .setTitle("Missing bot permission")
              .setDescription("I need **Manage Messages** permission in this channel to clear chat."),
          ],
        });
        return;
      }

      const { deleted, scanned } = await clearRecentMessages(
        message.channel,
        message.id,
        MAX_CLEAR_MESSAGES,
      );
      await message.channel.send({
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Orange)
            .setTitle("Chat cleanup complete")
            .setDescription(
              `Deleted **${deleted}** recent messages (scanned ${scanned}). Discord will skip messages older than 14 days for bulk delete.`,
            )
            .setFooter({ text: `Max per command: ${MAX_CLEAR_MESSAGES}` }),
        ],
      });
      return;
    }

    const threadDeleteScope = getThreadDeleteScope(userPrompt);
    if (threadDeleteScope) {
      if (threadDeleteScope === "all_active_lab" && !addressedAlias) {
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Orange)
              .setTitle("Address Lead-Bot")
              .setDescription("To delete **all** lab threads, mention me or say **lead bot** so we know it’s intentional."),
          ],
        });
        return;
      }
      if (
        threadDeleteScope === "current" &&
        !addressedAlias &&
        !(inLabTaskThread && message.channel.isThread())
      ) {
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Orange)
              .setTitle("Delete this thread")
              .setDescription(
                "Mention me or say **lead bot delete thread**, or run **delete thread** from inside the thread.",
              ),
          ],
        });
        return;
      }

      const canRequesterManageThreads =
        message.member?.permissions.has(PermissionsBitField.Flags.ManageThreads) ?? false;
      if (!canRequesterManageThreads) {
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Red)
              .setTitle("Permission required")
              .setDescription("You need the **Manage Threads** permission to delete threads."),
          ],
        });
        return;
      }

      const botCanManageThreads =
        message.guild.members.me
          ?.permissionsIn(message.channel)
          .has(PermissionsBitField.Flags.ManageThreads) ?? false;
      if (!botCanManageThreads) {
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Red)
              .setTitle("Missing bot permission")
              .setDescription("I need **Manage Threads** permission in this channel."),
          ],
        });
        return;
      }

      if (threadDeleteScope === "current") {
        if (!message.channel.isThread()) {
          await message.reply({
            embeds: [
              new EmbedBuilder()
                .setColor(Colors.Red)
                .setTitle("Thread-only action")
                .setDescription("Use this command inside a thread (or use all-thread deletion in lab)."),
            ],
          });
          return;
        }

        const parent = message.channel.parent;
        const threadName = message.channel.name;
        await message.channel.delete(`Deleted by Lead-Bot on request from ${message.author.tag}`);
        if (parent?.isTextBased() && parent.isSendable()) {
          await parent.send({
            embeds: [
              new EmbedBuilder()
                .setColor(Colors.Orange)
                .setTitle("Thread deleted")
                .setDescription(`Deleted thread **${threadName}** on request from <@${message.author.id}>.`),
            ],
          });
        }
        return;
      }

      if (message.channel.type !== ChannelType.GuildText) {
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Red)
              .setTitle("Lab-channel action")
              .setDescription("Run all-thread deletion from the lab text channel."),
          ],
        });
        return;
      }

      const active = await message.channel.threads.fetchActive();
      let deleted = 0;
      let failed = 0;
      for (const thread of active.threads.values()) {
        try {
          await thread.delete(`Bulk deleted by Lead-Bot on request from ${message.author.tag}`);
          deleted += 1;
        } catch {
          failed += 1;
        }
      }

      await message.channel.send({
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Orange)
            .setTitle("Thread cleanup complete")
            .setDescription(
              `Deleted **${deleted}** active thread(s) in this channel.${failed > 0 ? ` Failed: ${failed}.` : ""}`,
            ),
        ],
      });
      return;
    }

    if (isCancelTaskIntent(userPrompt)) {
      if (inLabChannel && !inLabTaskThread && !addressedAlias) {
        if (triggerMode === "all") {
          await message.reply({
            embeds: [
              new EmbedBuilder()
                .setColor(Colors.Orange)
                .setTitle("Cancel from lab")
                .setDescription("Mention me or say **lead bot cancel task** so I know to cancel your run."),
            ],
          });
        }
        return;
      }

      const labChannelId = config.env.TASK_CHANNEL_ID;
      let targetThreadId: string | undefined;
      if (inLabTaskThread && message.channel.isThread()) {
        targetThreadId = message.channel.id;
      } else if (inLabChannel) {
        targetThreadId = services.sessions.getByOwner(message.guildId, labChannelId, message.author.id)?.activeThreadId;
      }

      if (!targetThreadId) {
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Orange)
              .setTitle("No task to cancel")
              .setDescription(
                "I couldn’t find an active task for you. Say this from **your task thread**, or from the lab channel after I’ve started a build for you.",
              ),
          ],
        });
        return;
      }

      let threadChannel: Awaited<ReturnType<typeof managerBot.client.channels.fetch>> | null = null;
      try {
        threadChannel = await managerBot.client.channels.fetch(targetThreadId);
      } catch {
        const stale = services.sessions.getByOwner(message.guildId, labChannelId, message.author.id);
        if (stale?.activeThreadId === targetThreadId) {
          services.sessions.upsertByOwner(message.guildId, labChannelId, message.author.id, (current) => {
            if (!current) {
              throw new Error("session missing after getByOwner");
            }
            return {
              ...current,
              phase: "planning",
              activeThreadId: undefined,
              updatedAt: new Date().toISOString(),
              awaitingPlanningReply: false,
            };
          });
          await services.sessions.persist();
        }
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Red)
              .setTitle("Task thread missing")
              .setDescription(
                "That thread no longer exists or isn’t visible to the bot (often after a delete). I cleared your saved task link — start fresh when you’re ready.",
              ),
          ],
        });
        return;
      }

      if (!threadChannel?.isThread()) {
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Red)
              .setTitle("Task thread missing")
              .setDescription("That task thread no longer exists. If it was deleted, nothing to cancel."),
          ],
        });
        return;
      }

      if (!canControlTaskInThread(message, threadChannel)) {
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Red)
              .setTitle("Permission required")
              .setDescription(
                "Only the **thread owner** or a moderator (**Manage Messages**) can cancel this task.",
              ),
          ],
        });
        return;
      }

      const ctx = buildAgentContextForThread(registry, services, threadChannel);
      if (!ctx) {
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Red)
              .setTitle("Cancel failed")
              .setDescription("Could not load task context for that thread."),
          ],
        });
        return;
      }

      const ok = await services.pipeline.cancel(
        targetThreadId,
        message.author.id,
        "Natural-language cancel (manager)",
        ctx,
      );

      const session = services.sessions.getByOwner(message.guildId, labChannelId, message.author.id);
      if (ok && session?.activeThreadId === targetThreadId) {
        services.sessions.upsertByOwner(message.guildId, labChannelId, message.author.id, (current) => {
          if (!current) {
            throw new Error("session missing after getByOwner");
          }
          return {
            ...current,
            phase: "planning",
            activeThreadId: undefined,
            updatedAt: new Date().toISOString(),
            awaitingPlanningReply: false,
          };
        });
        await services.sessions.persist();
      }

      await message.reply({
        embeds: [
          new EmbedBuilder()
            .setColor(ok ? Colors.Green : Colors.Red)
            .setTitle(ok ? "Task cancelled" : "Cancel failed")
            .setDescription(
              ok
                ? "I’ve signalled the pipeline to stop. You’ll see a confirmation in the task thread."
                : "Could not cancel this task (no active run record). Try `!cancel-task` inside the thread.",
            ),
        ],
      });
      return;
    }

    // Keep kickoff intentional: broad "let's make an app" prompts should collect scope first.
    if (isGenericBuildIntent(userPrompt) && !hasExplicitStartIntent(userPrompt)) {
      await safeReply(
        message,
        "Absolutely — I can do that. Do you want me to start building now, or should we lock details first (tech stack, features, auth, deployment)?",
      );
      services.sessions.upsertByOwner(
        message.guildId,
        message.channelId,
        message.author.id,
        (current) => ({
          sessionId: buildLabSessionId(message.guildId, message.channelId, message.author.id),
          guildId: message.guildId,
          labChannelId: message.channelId,
          ownerUserId: message.author.id,
          phase: current?.phase ?? "planning",
          // Replace, do not append — old draftSpec would stay first in TASK/thread title (see debug aa1cf6).
          draftSpec: userPrompt,
          activeThreadId: current?.activeThreadId,
          updatedAt: new Date().toISOString(),
          lastKickoffAt: current?.lastKickoffAt,
          lastStatusAt: current?.lastStatusAt,
          lastStatusDigest: current?.lastStatusDigest,
          awaitingPlanningReply: true,
        }),
      );
      await services.sessions.persist();
      // #region agent log
      fetch("http://127.0.0.1:7462/ingest/33e61020-da19-4d46-87cb-22153dc65e67", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Debug-Session-Id": "aa1cf6" },
        body: JSON.stringify({
          sessionId: "aa1cf6",
          hypothesisId: "A",
          location: "labManager.ts:genericBuildIntent",
          message: "saved draft after generic website/app ask",
          data: {
            mergedDraftLen: services.sessions.getByOwner(message.guildId, message.channelId, message.author.id)
              ?.draftSpec?.length,
            mergedDraftHead: services.sessions
              .getByOwner(message.guildId, message.channelId, message.author.id)
              ?.draftSpec?.slice(0, 200),
          },
          timestamp: Date.now(),
        }),
      }).catch(() => {});
      // #endregion
      return;
    }

    if (!services.openRouter.isConfigured()) {
      await message.reply({
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Red)
            .setTitle("OpenRouter not configured")
            .setDescription("Set `OPENROUTER_API_KEY` in `.env` and restart the bot."),
        ],
      });
      return;
    }

    try {
      await message.channel.sendTyping();
      console.log("[manager] planning request", {
        messageId: message.id,
        userId: message.author.id,
        triggerMode,
      });

      const sessionId = buildLabSessionId(message.guildId, message.channelId, message.author.id);
      const existing = services.sessions.get(sessionId);
      const transcript = await fetchTranscript(message);

      const managerModel = resolveModelForBot(managerBot.definition, process.env);
      const decisionRes = await services.openRouter.chatCompletion({
        model: managerModel,
        messages: getDecisionPrompt(userPrompt, existing?.draftSpec ?? "", transcript),
        temperature: 0.2,
        maxTokens: 420,
      });
      console.log("[manager] raw decision", {
        model: managerModel,
        contentPreview: clip(decisionRes.content, 200),
      });

      const parsed = parseManagerDecision(decisionRes.content);
      const fallbackAck = clip(decisionRes.content || "I can help plan this. Tell me when to start building.");

      if (!parsed) {
        services.sessions.upsertByOwner(
          message.guildId,
          message.channelId,
          message.author.id,
          (current) => ({
            sessionId,
            guildId: message.guildId,
            labChannelId: message.channelId,
            ownerUserId: message.author.id,
            phase: current?.phase ?? "planning",
            draftSpec: [current?.draftSpec ?? "", userPrompt].filter(Boolean).join("\n"),
            activeThreadId: current?.activeThreadId,
            updatedAt: new Date().toISOString(),
            lastKickoffAt: current?.lastKickoffAt,
            lastStatusAt: current?.lastStatusAt,
            lastStatusDigest: current?.lastStatusDigest,
            awaitingPlanningReply: true,
          }),
        );
        await services.sessions.persist();

        await safeReply(message, fallbackAck);
        return;
      }

      const nextDraft = parsed.updatedSpec || [existing?.draftSpec ?? "", userPrompt].filter(Boolean).join("\n");

      if (parsed.action === "start_task") {
        const taskDescription = clip(
          buildKickoffTaskDescription(existing?.draftSpec ?? "", userPrompt),
          1500,
        );
        // #region agent log
        fetch("http://127.0.0.1:7462/ingest/33e61020-da19-4d46-87cb-22153dc65e67", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Debug-Session-Id": "aa1cf6" },
          body: JSON.stringify({
            sessionId: "aa1cf6",
            hypothesisId: "B-D",
            location: "labManager.ts:start_task",
            message: "kickoff task text",
            data: {
              confirmOnly: isKickoffConfirmationOnly(userPrompt),
              existingDraftLen: (existing?.draftSpec ?? "").length,
              existingDraftHead: (existing?.draftSpec ?? "").slice(0, 220),
              userPrompt,
              taskDescriptionHead: taskDescription.slice(0, 280),
            },
            timestamp: Date.now(),
          }),
        }).catch(() => {});
        // #endregion
        const parentChannel =
          message.channel.type === ChannelType.GuildText
            ? message.channel
            : message.channel.parent?.type === ChannelType.GuildText
              ? message.channel.parent
              : undefined;
        if (!parentChannel) {
          await message.reply({
            embeds: [
              new EmbedBuilder()
                .setColor(Colors.Red)
                .setTitle("Cannot start task here")
                .setDescription("Start requests must originate from the lab text channel."),
            ],
          });
          return;
        }
        const result = await startTaskFromLab({
          registry,
          config,
          services,
          parentChannel,
          guildId: message.guildId,
          ownerUserId: message.author.id,
          taskDescription,
          replyToMessage: message,
          reason: "Manager kickoff",
        });

        services.sessions.upsertByOwner(
          message.guildId,
          message.channelId,
          message.author.id,
          () => ({
            sessionId,
            guildId: message.guildId,
            labChannelId: message.channelId,
            ownerUserId: message.author.id,
            phase: "active",
            draftSpec: buildKickoffTaskDescription(existing?.draftSpec ?? "", userPrompt),
            activeThreadId: result.threadId,
            updatedAt: new Date().toISOString(),
            lastKickoffAt: new Date().toISOString(),
            awaitingPlanningReply: false,
          }),
        );
        await services.sessions.persist();

        if (parsed.userFacingAck) {
          await message.channel.send({
            embeds: [
              new EmbedBuilder()
                .setColor(Colors.Gold)
                .setDescription(clip(parsed.userFacingAck, 4000)),
            ],
          });
        }

        const devBot = registry.getBot("dev");
        const devMention = devBot?.client.user ? `<@${devBot.client.user.id}>` : "Dev-Bot";
        await message.channel.send({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Blurple)
              .setTitle("Handoff to Dev")
              .setDescription(
                `${devMention} start building this now:\n${clip(taskDescription, 700)}\n\n**Thread:** ${result.taskThreadMention}`,
              ),
          ],
        });
        await sleep(DEV_HANDOFF_ACK_DELAY_MS);
        await sendDevKickoffAck(registry, message.channelId, result.taskThreadMention);
        await sleep(DEV_THREAD_UPDATE_DELAY_MS);
        await sendDevThreadStartUpdate(registry, result.threadId);
        return;
      }

      services.sessions.upsertByOwner(
        message.guildId,
        message.channelId,
        message.author.id,
        (current) => ({
          sessionId,
          guildId: message.guildId,
          labChannelId: message.channelId,
          ownerUserId: message.author.id,
          phase: current?.phase ?? "planning",
          draftSpec: nextDraft,
          activeThreadId: current?.activeThreadId,
          updatedAt: new Date().toISOString(),
          lastKickoffAt: current?.lastKickoffAt,
          lastStatusAt: current?.lastStatusAt,
          lastStatusDigest: current?.lastStatusDigest,
          awaitingPlanningReply: true,
        }),
      );
      await services.sessions.persist();

      await safeReply(message, parsed.userFacingAck || "Got it. I updated the plan. Tell me when to start building.");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error("[manager] planning failed", { messageId: message.id, detail });
      await message.reply({
        embeds: [
          new EmbedBuilder().setColor(Colors.Red).setTitle("Manager planning failed").setDescription(clip(detail, 3500)),
        ],
      });
    }
  };
}
