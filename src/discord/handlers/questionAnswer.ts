import { ChannelType, Colors, EmbedBuilder, type Message } from "discord.js";
import type { AppConfig } from "../../config/appConfig.js";
import { resolveModelForBot } from "../../config/botsManifest.js";
import type { RegisteredBot } from "../botRegistry.js";
import type { ChatMessage, OpenRouterClient } from "../../openrouter/client.js";

const HISTORY_LIMIT = 10;
const MAX_DISCORD_CHARS = 1900;

export type QuestionAnswerServices = {
  openRouter: OpenRouterClient;
};

const SYSTEM_PROMPT = [
  "You are the Q&A bot in a Discord server.",
  "Answer clearly in 2–5 short sentences unless the user explicitly asks for more depth.",
  "If you lack enough information, ask one focused follow-up question.",
  "Do not claim you read files or repositories unless that context is provided in the conversation.",
].join(" ");

function clip(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) {
    return t;
  }
  return `${t.slice(0, max - 1)}…`;
}

export function createQuestionAnswerHandler(
  config: AppConfig,
  services: QuestionAnswerServices,
  qaBot: RegisteredBot,
): (message: Message) => Promise<void> {
  const channelId = config.env.QUESTION_ANSWER_CHANNEL_ID;
  if (!channelId) {
    return async () => {};
  }

  const qaUserId = qaBot.client.user?.id;

  return async (message: Message) => {
    if (!qaUserId) {
      return;
    }
    if (message.author.bot) {
      return;
    }
    if (!message.inGuild()) {
      return;
    }
    if (message.channelId !== channelId) {
      return;
    }

    const preview = clip(message.content.replace(/\s+/g, " "), 120);
    console.log("[qa] message", {
      messageId: message.id,
      channelId: message.channelId,
      channelType: message.channel.type,
      authorId: message.author.id,
      authorTag: message.author.tag,
      contentLength: message.content.length,
      preview: preview || "(empty)",
    });

    if (message.channel.type !== ChannelType.GuildText) {
      console.log("[qa] skip: channel is not GuildText", { channelType: message.channel.type });
      return;
    }

    const prompt = message.content.trim();
    if (!prompt) {
      console.log(
        "[qa] skip: empty text after trim (often Message Content Intent off for this bot app)",
        { rawLength: message.content.length },
      );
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
      const model = resolveModelForBot(qaBot.definition, process.env);
      console.log("[qa] calling OpenRouter", { model });
      await message.channel.sendTyping();

      const recent = await message.channel.messages.fetch({ limit: HISTORY_LIMIT });
      const ordered = [...recent.values()].sort(
        (a, b) => a.createdTimestamp - b.createdTimestamp,
      );

      const transcript: ChatMessage[] = [];
      for (const m of ordered) {
        const text = m.content.trim();
        if (!text) {
          continue;
        }
        if (m.author.bot && m.author.id !== qaUserId) {
          continue;
        }
        const clipped = clip(text, 1500);
        if (m.author.id === qaUserId) {
          transcript.push({ role: "assistant", content: clipped });
        } else {
          transcript.push({
            role: "user",
            content: `${m.author.username}: ${clipped}`,
          });
        }
      }

      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM_PROMPT },
        ...transcript,
      ];

      const { content } = await services.openRouter.chatCompletion({
        model,
        messages,
        temperature: 0.35,
        maxTokens: 320,
      });

      const answer = clip(content || "(empty model response)", MAX_DISCORD_CHARS);
      await message.reply(answer);
      console.log("[qa] replied", { messageId: message.id, answerLength: answer.length });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error("[qa] OpenRouter or Discord reply failed", { messageId: message.id, detail });
      await message.reply({
        embeds: [
          new EmbedBuilder()
            .setColor(Colors.Red)
            .setTitle("Q&A failed")
            .setDescription(clip(detail, 3500)),
        ],
      });
    }
  };
}
