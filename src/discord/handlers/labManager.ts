import {
  ChannelType,
  Colors,
  EmbedBuilder,
  PermissionsBitField,
  type Message,
  type MessageReplyOptions,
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
import {
  manifestAuthorName,
  sendAsBot,
  sendInTaskThread,
  sendTypingInTaskThread,
} from "../taskThreadMessaging.js";
import { messageAddressesLeadSwe } from "./leadSweMention.js";

const MANAGER_HISTORY_LIMIT = 10;
const MAX_CLEAR_MESSAGES = 500;
/** In lab task threads, user-facing replies post as Lead SWE (dev), not Lead-Bot (manager). */
const TASK_THREAD_REPLY_BOT_ID = "dev";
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

async function replyInLabScope(
  registry: BotRegistry,
  message: Message,
  inLabTaskThread: boolean,
  options: MessageReplyOptions,
): Promise<void> {
  if (inLabTaskThread) {
    try {
      await sendAsBot(registry, message.channel.id, TASK_THREAD_REPLY_BOT_ID, {
        embeds: options.embeds,
        content: options.content,
        allowedMentions: options.allowedMentions,
        reply: { messageReference: message },
      });
    } catch {
      try {
        await sendAsBot(registry, message.channel.id, TASK_THREAD_REPLY_BOT_ID, {
          embeds: options.embeds,
          content: options.content,
          allowedMentions: options.allowedMentions,
        });
      } catch {
        // ignore
      }
    }
  } else {
    try {
      await message.reply(options);
    } catch {
      if (message.channel.isTextBased() && message.channel.isSendable()) {
        await message.channel.send(options);
      }
    }
  }
}

async function safeReply(
  registry: BotRegistry,
  message: Message,
  content: string,
  inLabTaskThread: boolean,
): Promise<void> {
  const body = clip(content, 1800) || "I hit an unexpected reply issue. Please try again.";
  const embed = new EmbedBuilder().setColor(Colors.Gold).setDescription(body);
  await replyInLabScope(registry, message, inLabTaskThread, { embeds: [embed] });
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
            "Watch this thread for **Step 1/4–4/4** posts (Dev → QA → codegen → Lead SWE handoff) as the run progresses.",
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

/** Strip mentions and repeated "lead bot" / "hey manager" noise so thread titles and TASK text stay clean. */
function stripLabAddressingNoise(text: string): string {
  let s = text.replace(/<@!?\d+>/g, " ").replace(/\s+/g, " ").trim();
  const prefix =
    /^(lead\s*bot|manager\s*bot|manger\s*bot|hey\s*manager|leadbot|managerbot|mangerbot)(\s*[,:.\-–—]*)?/i;
  for (let i = 0; i < 6; i++) {
    const next = s.replace(prefix, "").trim();
    if (next === s) {
      break;
    }
    s = next;
  }
  return s;
}

/**
 * True when this message should replace a prior lab draft (user is pivoting / naming a new task in-line),
 * not append to it — e.g. "create a color picker app" after an older unrelated spec was saved.
 */
function isStandaloneNewTaskMessage(text: string): boolean {
  const raw = text.trim();
  if (!raw) {
    return false;
  }
  const t = stripLabAddressingNoise(raw).toLowerCase();
  if (t.length >= 400) {
    return true;
  }
  if (
    /\b(new\s+project|another\s+project|different\s+project|start\s+over|start\s+fresh|from\s+scratch|scratch\s+that)\b/.test(
      t,
    ) ||
    /\bforget\s+(that|this|the\s+old|it)\b/.test(t) ||
    /\b(pivot|switch\s+to|instead\s*,?\s*)\b/.test(t)
  ) {
    return true;
  }
  if (/\bnew\s+project\s*:/.test(t)) {
    return true;
  }
  // "create platformer project", "make a puzzle project" (no article)
  if (/\b(create|make|build|start)\s+(?:a\s+|an\s+|the\s+|my\s+)?[a-z0-9][a-z0-9_-]{0,40}\s+project\b/i.test(t)) {
    return true;
  }
  return hasExplicitStartIntent(text) && !isKickoffConfirmationOnly(text);
}

function hasExplicitStartIntent(text: string): boolean {
  const s = text.trim();
  if (!s) {
    return false;
  }
  // Ship / go-live phrasing
  if (/\b(go ahead|build now|begin now|ship it|execute|let'?s\s+go)\b/i.test(s)) {
    return true;
  }
  // "start" as verb for work (start project, start building, start on this)
  if (/\bstart\s+(building|coding|working|on\b|the\s+(project|build|app|website|site|mvp))\b/i.test(s)) {
    return true;
  }
  if (/\b(start|begin|launch|kick\s*off|kick-off|spin\s*up)\s+(my\s+|the\s+|a\s+|an\s+)?(project|build|mvp|prototype|app|website|site)\b/i.test(s)) {
    return true;
  }
  // Multi-word product names (article + words before head noun): "create a color picker app", "make a todo list website"
  if (
    /\b(make|create|build|scaffold)\s+(a|an|the|my)\s+[\w'-][\w\s\-',]{0,100}?\b(app|application|website|web\s*site|game|tool|project|site|page|landing\s*page|dashboard|prototype|demo|mvp|portal)\b/i.test(
      s,
    )
  ) {
    return true;
  }
  // "make platformer project" / "build an rpg game" style (adjective stack without requiring leading article)
  if (/\b(make|create|build|start)\s+(?:a\s+|an\s+|the\s+|my\s+)?[a-z0-9][a-z0-9_-]{0,40}\s+project\b/i.test(s)) {
    return true;
  }
  if (
    /\b(make|create|build)\s+(?:a\s+|an\s+|the\s+|my\s+)?[a-z0-9][a-z0-9_-]{0,24}\s+game\b/i.test(s)
  ) {
    return true;
  }
  // Create / make / build + deliverable (covers "create a website", "make an app", "build a landing page")
  if (
    /\b(make|create|build|scaffold|generate|develop|code|draft)\s+(a\s+|an\s+|the\s+|my\s+)?(new\s+)?(project|website|web\s*site|web\s*app|webapp|app|application|site|page|landing\s*page|dashboard|portal|tool|mvp|prototype|demo)\b/i.test(
      s,
    )
  ) {
    return true;
  }
  if (/\b(new\s+)?(project|app|website|site)\s+(please|now|today)\b/i.test(s)) {
    return true;
  }
  if (/\b(i\s+)?(want|need|would\s+like)\s+(to\s+)?(make|create|build|start)\b/i.test(s)) {
    return true;
  }
  // Bare "start" / "begin" often means go (in lab context)
  if (/^(start|begin|build|go|ship)\s*[!.]?$/i.test(s)) {
    return true;
  }
  return /\b(start|begin)\b/i.test(s) && /\b(project|build|app|website|task|feature|mvp)\b/i.test(s);
}

/**
 * True when the user is only confirming kickoff (no new product spec in this message).
 * In that case we must use the accumulated lab {@link LabSession.draftSpec}, not the LLM's
 * `taskDescription` (which can hallucinate unrelated app names).
 */
function isKickoffConfirmationOnly(text: string): boolean {
  const stripped = stripLabAddressingNoise(text);
  if (stripped.length > 160) {
    return false;
  }
  return (
    /^(start(\s+building)?|go\s+ahead|build\s+now|begin(\s+now)?|ship\s+it|execute|yes[.!,]?\s*(start|go)?)\b/i.test(
      stripped,
    ) ||
    /^just\s+start(ing)?\b/i.test(stripped) ||
    /^(start|build|make|create)\s+(it|now)\b/i.test(stripped) ||
    /^let'?s\s+(go|build|start)\b/i.test(stripped) ||
    /^(start|begin|launch|make|create)\s+(the\s+|my\s+|a\s+|an\s+)?project\b/i.test(stripped) ||
    /^(make|create|build)\s+(the\s+)?(app|website|site|mvp)\b/i.test(stripped) ||
    /^(create|make|build)\s+an\s+(app|mvp|site|website)\b/i.test(stripped) ||
    /^go[!.]?$/i.test(stripped)
  );
}

/** Final task text for `start_task`: session draft + latest message, or draft-only on pure "go" messages. */
function buildKickoffTaskDescription(draftSpec: string, userPrompt: string): string {
  const draft = stripLabAddressingNoise(draftSpec);
  const latest = stripLabAddressingNoise(userPrompt);
  if (!latest) {
    return draft;
  }
  if (isKickoffConfirmationOnly(userPrompt) && draft.length > 0) {
    return draft;
  }
  if (draft.length > 0 && isStandaloneNewTaskMessage(userPrompt)) {
    return latest;
  }
  return [draft, latest].filter(Boolean).join("\n\n");
}

function isGenericBuildIntent(text: string): boolean {
  const t = text.toLowerCase();
  return (
    /\b(let'?s make|let'?s build|let'?s create)\b/i.test(t) ||
    /\b(make|build|create)\s+(an?\s+)?(app|website|web\s*app|site|project|tool|mvp|prototype)\b/i.test(t)
  );
}

/** Hi / hey / thanks — do not run planning LLM with a stale draft. */
function isCasualGreetingOnly(text: string): boolean {
  const t = stripLabAddressingNoise(text).toLowerCase();
  if (t.length === 0 || t.length > 56) {
    return false;
  }
  if (/^(thank\s+you|thanks|thx|ty|tysm)\b/.test(t)) {
    return true;
  }
  return /^(hi+|hey+|hello|yo|hiya|sup|ok(ay)?|cool|nice|good\s+(morning|afternoon|evening)|gm|bye|goodbye)[\s!.?]*$/i.test(
    t,
  );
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
    /\bcancel\s+(it|now)\b/.test(t) ||
    /\b(clear|reset)\s+(my\s+|the\s+)?(lab\s+)?plan\b/.test(t) ||
    /\bforget\s+(this\s+)?(plan|draft)\b/.test(t)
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

/** User explicitly wants to skip planning and ship (used by optional host guard). */
function hasUrgentKickoffCue(text: string): boolean {
  const u = stripLabAddressingNoise(text).toLowerCase();
  return (
    /\b(start now|build now|ship it|go ahead|execute|just\s+build|kick\s+off\s+now)\b/.test(u) ||
    /\blet'?s\s+go\b/.test(u) ||
    /^(yes|yep|do it|go|ship)\s*[!.]?$/i.test(u.trim())
  );
}

/**
 * When LAB_MANAGER_PLAN_FIRST_GUARD=1, downgrade premature start_task to plan_reply so Lead-Bot asks one question first.
 */
function shouldDeferKickoffForDetails(userPrompt: string, draftSpec: string): boolean {
  if (process.env.LAB_MANAGER_PLAN_FIRST_GUARD?.trim() !== "1") {
    return false;
  }
  if (hasUrgentKickoffCue(userPrompt)) {
    return false;
  }
  const u = stripLabAddressingNoise(userPrompt);
  const d = draftSpec.trim();
  if (u.length >= 260) {
    return false;
  }
  if (/\n/.test(userPrompt)) {
    return false;
  }
  if (/^\s*[-*•]\s/m.test(userPrompt) || /^\s*[-*•]\s/m.test(draftSpec)) {
    return false;
  }
  if (d.length >= 400) {
    return false;
  }
  return true;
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
        "You are Lead-Bot (Manager) in a Discord engineering pod.",
        "Return ONLY valid JSON with keys: action, userFacingAck, taskDescription, updatedSpec.",
        'action must be "plan_reply" or "start_task".',
        "Default to plan_reply for a new or vague idea until there is enough to implement OR the user clearly wants to skip planning.",
        "Choose start_task when: the user explicitly says to start/build/ship now, go ahead, start now, ship it, execute, let's go; OR the draft + latest message already spell out concrete scope (features, tech, constraints) so coding can begin.",
        "Choose plan_reply when: the request is one short sentence with no stack/features; ask ONE concrete follow-up (tech preference, target platform, or 1–2 must-have features). Never reply with only vague lines like \"let's keep planning\" — always include a specific question in userFacingAck.",
        "updatedSpec should merge the prior draft with the user's latest intent when refining; omit or repeat draft if unchanged.",
        "For start_task, taskDescription is optional metadata only — the host builds the real task string from saved draft + messages (do not invent a different product).",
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
  const triggerMode = config.env.LAB_MANAGER_TRIGGER_MODE ?? "all";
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
    const inLabScope = inLabChannel || inLabTaskThread;
    /** With default trigger mode `all`, every message in the lab channel or its task threads is treated as addressed to Lead-Bot. */
    const addressedToManager =
      message.mentions.users.has(managerUserId) ||
      isAddressedToManagerAlias(userPrompt) ||
      (triggerMode === "all" && inLabScope);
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

    if (
      !shouldTrigger(message, managerUserId, triggerMode, phrasePrefix) &&
      !addressedToManager &&
      !threadPriorityIntent &&
      !labPlanningFollowUp
    ) {
      return;
    }

    if (inLabScope && !threadPriorityIntent && messageAddressesLeadSwe(registry, message)) {
      return;
    }

    if (inLabChannel && !inLabTaskThread && isCasualGreetingOnly(userPrompt)) {
      await safeReply(
        registry,
        message,
        "Hey! What do you want to build or explore? (If an old idea is still stuck in context, say **delete task** or **clear plan** in the lab and I’ll reset.)",
        false,
      );
      return;
    }

    if (clearIntent) {
      if (message.channel.type !== ChannelType.GuildText) {
        await replyInLabScope(registry, message, inLabTaskThread, {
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
        await replyInLabScope(registry, message, inLabTaskThread, {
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
        await replyInLabScope(registry, message, inLabTaskThread, {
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
      if (threadDeleteScope === "all_active_lab" && !addressedToManager) {
        await replyInLabScope(registry, message, inLabTaskThread, {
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
        !addressedToManager &&
        !(inLabTaskThread && message.channel.isThread())
      ) {
        await replyInLabScope(registry, message, inLabTaskThread, {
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
        await replyInLabScope(registry, message, inLabTaskThread, {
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
        await replyInLabScope(registry, message, inLabTaskThread, {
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
          await replyInLabScope(registry, message, inLabTaskThread, {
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
        await replyInLabScope(registry, message, inLabTaskThread, {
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
      if (inLabChannel && !inLabTaskThread && !addressedToManager && triggerMode !== "all") {
        await replyInLabScope(registry, message, inLabTaskThread, {
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Orange)
              .setTitle("Cancel from lab")
              .setDescription("Mention me or say **lead bot cancel task** so I know to cancel your run."),
          ],
        });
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
        services.sessions.upsertByOwner(message.guildId, labChannelId, message.author.id, (current) => {
          const sessionId = buildLabSessionId(message.guildId, labChannelId, message.author.id);
          return {
            sessionId,
            guildId: message.guildId,
            labChannelId,
            ownerUserId: message.author.id,
            phase: "planning",
            draftSpec: "",
            activeThreadId: undefined,
            updatedAt: new Date().toISOString(),
            lastKickoffAt: current?.lastKickoffAt,
            lastStatusAt: current?.lastStatusAt,
            lastStatusDigest: current?.lastStatusDigest,
            awaitingPlanningReply: false,
          };
        });
        await services.sessions.persist();
        await replyInLabScope(registry, message, inLabTaskThread, {
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Green)
              .setTitle("Lab plan cleared")
              .setDescription(
                "There’s no active task thread to cancel, so I **cleared your saved lab plan** (draft) on this channel. Start fresh whenever you describe a new idea.",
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
              draftSpec: "",
              updatedAt: new Date().toISOString(),
              awaitingPlanningReply: false,
            };
          });
          await services.sessions.persist();
        }
        await replyInLabScope(registry, message, inLabTaskThread, {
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
        await replyInLabScope(registry, message, inLabTaskThread, {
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
        await replyInLabScope(registry, message, inLabTaskThread, {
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
        await replyInLabScope(registry, message, inLabTaskThread, {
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
            draftSpec: "",
            updatedAt: new Date().toISOString(),
            awaitingPlanningReply: false,
          };
        });
        await services.sessions.persist();
      }

      await replyInLabScope(registry, message, inLabTaskThread, {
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
        registry,
        message,
        "Absolutely — I can do that. Do you want me to start building now, or should we lock details first (tech stack, features, auth, deployment)?",
        inLabTaskThread,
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
          // Replace, do not append — old draftSpec would stay first in TASK/thread title.
          draftSpec: stripLabAddressingNoise(userPrompt),
          activeThreadId: current?.activeThreadId,
          updatedAt: new Date().toISOString(),
          lastKickoffAt: current?.lastKickoffAt,
          lastStatusAt: current?.lastStatusAt,
          lastStatusDigest: current?.lastStatusDigest,
          awaitingPlanningReply: true,
        }),
      );
      await services.sessions.persist();
      return;
    }

    if (!services.openRouter.isConfigured()) {
      await replyInLabScope(registry, message, inLabTaskThread, {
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
      if (inLabTaskThread) {
        await sendTypingInTaskThread(registry, message.channel.id, TASK_THREAD_REPLY_BOT_ID);
      } else {
        await message.channel.sendTyping();
      }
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

      let parsed = parseManagerDecision(decisionRes.content);
      const draftForGuard = existing?.draftSpec ?? "";
      if (parsed?.action === "start_task" && shouldDeferKickoffForDetails(userPrompt, draftForGuard)) {
        parsed = {
          action: "plan_reply",
          userFacingAck:
            "Before I open a task thread — preferred stack or runtime (e.g. vanilla HTML/JS vs a framework), and one must-have feature or constraint?",
          updatedSpec: draftForGuard
            ? [draftForGuard, stripLabAddressingNoise(userPrompt)].filter(Boolean).join("\n\n")
            : stripLabAddressingNoise(userPrompt),
        };
      }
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
            draftSpec: [current?.draftSpec ?? "", stripLabAddressingNoise(userPrompt)].filter(Boolean).join("\n"),
            activeThreadId: current?.activeThreadId,
            updatedAt: new Date().toISOString(),
            lastKickoffAt: current?.lastKickoffAt,
            lastStatusAt: current?.lastStatusAt,
            lastStatusDigest: current?.lastStatusDigest,
            awaitingPlanningReply: true,
          }),
        );
        await services.sessions.persist();

        await safeReply(registry, message, fallbackAck, inLabTaskThread);
        return;
      }

      const nextDraft =
        parsed.updatedSpec || [existing?.draftSpec ?? "", stripLabAddressingNoise(userPrompt)].filter(Boolean).join("\n");

      if (parsed.action === "start_task") {
        const taskDescription = clip(
          buildKickoffTaskDescription(existing?.draftSpec ?? "", userPrompt),
          1500,
        );
        const parentChannel =
          message.channel.type === ChannelType.GuildText
            ? message.channel
            : message.channel.parent?.type === ChannelType.GuildText
              ? message.channel.parent
              : undefined;
        if (!parentChannel) {
          await replyInLabScope(registry, message, inLabTaskThread, {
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
          const ackEmb = new EmbedBuilder()
            .setColor(Colors.Gold)
            .setDescription(clip(parsed.userFacingAck, 4000));
          if (inLabTaskThread) {
            await sendAsBot(registry, message.channel.id, TASK_THREAD_REPLY_BOT_ID, { embeds: [ackEmb] });
          } else {
            await message.channel.send({ embeds: [ackEmb] });
          }
        }

        const devBot = registry.getBot("dev");
        const devMention = devBot?.client.user ? `<@${devBot.client.user.id}>` : "Dev-Bot";
        const handoffEmb = new EmbedBuilder()
          .setColor(Colors.Blurple)
          .setTitle("Handoff to Dev")
          .setDescription(
            `${devMention} start building this now:\n${clip(taskDescription, 700)}\n\n**Thread:** ${result.taskThreadMention}`,
          );
        if (inLabTaskThread) {
          await sendAsBot(registry, message.channel.id, TASK_THREAD_REPLY_BOT_ID, { embeds: [handoffEmb] });
        } else {
          await message.channel.send({ embeds: [handoffEmb] });
        }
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

      await safeReply(
        registry,
        message,
        parsed.userFacingAck || "Got it. I updated the plan. Tell me when to start building.",
        inLabTaskThread,
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error("[manager] planning failed", { messageId: message.id, detail });
      await replyInLabScope(registry, message, inLabTaskThread, {
        embeds: [
          new EmbedBuilder().setColor(Colors.Red).setTitle("Manager planning failed").setDescription(clip(detail, 3500)),
        ],
      });
    }
  };
}
