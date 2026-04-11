import { ChannelType, Colors, EmbedBuilder, PermissionsBitField, type Message } from "discord.js";
import type { AppConfig } from "../../config/appConfig.js";
import type { BotRegistry } from "../botRegistry.js";
import type { DiscordHandlerServices } from "./messageCreate.js";
import type { AgentRunContext } from "../../agents/types.js";
import { manifestAuthorName, sendAsBot } from "../taskThreadMessaging.js";
import {
  hasExplicitLeadSweMention,
  messageAddressesLeadSwe,
} from "./leadSweMention.js";

function clip(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) {
    return t;
  }
  return `${t.slice(0, max - 1)}…`;
}

/** Remove <@id> mentions so the rest is the user’s request. */
function stripDiscordMentions(raw: string): string {
  return raw.replace(/<@!?\d+>/g, "").trim();
}

/** Short thanks / ack without a work request — reply-to-Leadswe only (no @). */
function isTrivialReplyAck(body: string): boolean {
  const t = body.trim().toLowerCase();
  if (t.length === 0) {
    return true;
  }
  if (t.length > 48) {
    return false;
  }
  return /^(thanks?|thank you|ty|thx|tnx|ok\.?|k\.?|np|nice|great|perfect|sounds good|got it|cool|👍|🙏)+[!.\s]*$/u.test(t);
}

function buildTaskThreadContext(
  message: Message,
  registry: BotRegistry,
  services: DiscordHandlerServices,
): AgentRunContext | undefined {
  if (!message.channel.isThread() || !message.inGuild()) {
    return undefined;
  }
  const parent = message.channel.parent;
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
    taskThread: message.channel,
    taskDescription: services.threadState.getThread(message.channel.id)?.taskPreview ?? "",
  };
}

function canRequestInThread(message: Message): boolean {
  if (!message.channel.isThread()) {
    return false;
  }
  const isOwner = message.channel.ownerId === message.author.id;
  const canManage = message.member?.permissions.has(PermissionsBitField.Flags.ManageMessages) ?? false;
  return isOwner || canManage;
}

/**
 * When Lead SWE (command / dev bot) is @mentioned or replied to with text, run a follow-up codegen pass in task threads.
 */
export function createDevMentionFeatureHandler(
  registry: BotRegistry,
  config: AppConfig,
  services: DiscordHandlerServices,
): (message: Message) => Promise<void> {
  return async (message: Message) => {
    if (message.author.bot || !message.inGuild()) {
      return;
    }

    const inLabChannel = message.channelId === config.env.TASK_CHANNEL_ID;
    const inLabTaskThread =
      message.channel.isThread() && message.channel.parentId === config.env.TASK_CHANNEL_ID;
    if (!inLabChannel && !inLabTaskThread) {
      return;
    }

    if (!messageAddressesLeadSwe(registry, message)) {
      return;
    }

    const explicitMention = hasExplicitLeadSweMention(registry, message);
    const replyOnly = !explicitMention;

    const rawContent = message.content ?? "";
    const body = stripDiscordMentions(rawContent);

    if (replyOnly && message.attachments.size > 0 && !body.trim()) {
      return;
    }

    if (replyOnly && isTrivialReplyAck(body)) {
      return;
    }

    if (!body || body.length < 2) {
      if (explicitMention) {
        await sendAsBot(registry, message.channel.id, "dev", {
          reply: { messageReference: message },
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Orange)
              .setAuthor({ name: manifestAuthorName(registry, "dev") })
              .setTitle("Need details")
              .setDescription("What should I add or change? Put it in the **same message** as your @ mention."),
          ],
        });
      }
      return;
    }

    if (inLabChannel && !inLabTaskThread) {
      await sendAsBot(registry, message.channel.id, "dev", {
        reply: { messageReference: message },
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Blurple)
            .setAuthor({ name: manifestAuthorName(registry, "dev") })
            .setDescription(
              "To add a feature or fix, **@ me inside the task thread** for that project. To start something new, use `!task …` here.",
            ),
        ],
      });
      return;
    }

    if (!canRequestInThread(message)) {
      await sendAsBot(registry, message.channel.id, "dev", {
        reply: { messageReference: message },
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Red)
            .setAuthor({ name: manifestAuthorName(registry, "dev") })
            .setTitle("Permission")
            .setDescription("Only the **thread owner** or a **moderator** (Manage Messages) can request changes."),
        ],
      });
      return;
    }

    const ctx = buildTaskThreadContext(message, registry, services);
    if (!ctx) {
      return;
    }

    await sendAsBot(registry, message.channel.id, "dev", {
      reply: { messageReference: message },
      embeds: [
        new EmbedBuilder()
          .setColor(Colors.Green)
          .setAuthor({ name: manifestAuthorName(registry, "dev") })
          .setTitle("On it")
          .setDescription("Running a follow-up codegen pass for your request."),
      ],
    });

    try {
      await services.pipeline.applyFeatureRequest(ctx, body);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await sendAsBot(registry, message.channel.id, "dev", {
        reply: { messageReference: message },
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Red)
            .setAuthor({ name: manifestAuthorName(registry, "dev") })
            .setTitle("Follow-up failed")
            .setDescription(clip(detail, 2000)),
        ],
      });
    }
  };
}
