import { ChannelType, Colors, EmbedBuilder, type Message } from "discord.js";
import type { AppConfig } from "../../config/appConfig.js";
import { resolveModelForBot } from "../../config/botsManifest.js";
import type { RegisteredBot } from "../botRegistry.js";
import type { ChatMessage, OpenRouterClient } from "../../openrouter/client.js";

const HISTORY_LIMIT = 10;
const MAX_DISCORD_CHARS = 1900;

/** Prevents double-replies if `MessageCreate` is registered more than once (e.g. hot reload + old process). */
const qaMessageDedupe = new Set<string>();

export type QuestionAnswerServices = {
  openRouter: OpenRouterClient;
};

const SYSTEM_PROMPT = [
  "You are the Q&A bot in a Discord server.",
  "Answer clearly in 2–5 short sentences unless the user explicitly asks for more depth.",
  "If you lack enough information, ask one focused follow-up question.",
  "Do not claim you read files or repositories unless that context is provided in the conversation.",
  "Use normal English spacing: a single space between every word, and a space after punctuation before the next sentence (never output run-ons like Texasis).",
].join(" ");

function clip(text: string, max: number): string {
  const t = text.trim();
  if (t.length <= max) {
    return t;
  }
  return `${t.slice(0, max - 1)}…`;
}

/**
 * Best-effort cleanup for small models that occasionally glue words / sentences.
 * Keeps rules conservative to avoid mangling intentional tokens.
 */
function normalizeAssistantSpacing(raw: string): string {
  let s = raw.trim().replace(/\s+/g, " ");
  // Common glued contractions from small / noisy models
  s = s.replace(/\bIdon['’]t\b/gi, "I don't");
  s = s.replace(/\bIwon['’]t\b/gi, "I won't");
  s = s.replace(/\bIcan['’]t\b/gi, "I can't");
  s = s.replace(/\bIcouldn['’]t\b/gi, "I couldn't");
  s = s.replace(/\bIdidn['’]t\b/gi, "I didn't");
  // Missing space after sentence punctuation: ".The" / "!You"
  s = s.replace(/([.!?])([A-Za-z])/g, "$1 $2");
  // Missing space after commas when glued to a letter: ",and"
  s = s.replace(/(,)([A-Za-z])/g, "$1 $2");
  // Missing space between a lowercase letter and a following capital (someRunOn splits)
  s = s.replace(/([a-z])([A-Z])/g, "$1 $2");
  // Common glue: "Texas is" rendered as "Texasis" (word + auxiliary) — only when it looks like Name+is.
  s = s.replace(/\b([A-Z][a-z]{4,})(is|are|was|were)\b/g, "$1 $2");
  return s.replace(/\s+/g, " ").trim();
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

  const trace = process.env.QA_TRACE?.trim() === "1";

  return async (message: Message) => {
    // Must read after `client.login()` / `ready` — `user` is unset when handlers are registered.
    const qaUserId = qaBot.client.user?.id;

    if (trace && !message.author.bot && message.inGuild()) {
      console.log("[qa/trace] human guild message", {
        messageId: message.id,
        guildId: message.guildId,
        channelId: message.channelId,
        expectedChannelId: channelId,
        channelMatch: message.channelId === channelId,
        contentLength: message.content.length,
      });
    }

    if (!qaUserId) {
      if (trace) {
        console.warn("[qa/trace] QA client user not ready yet; ignoring message", message.id);
      }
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

    if (qaMessageDedupe.has(message.id)) {
      console.warn("[qa] dedupe: skipping duplicate MessageCreate dispatch", { messageId: message.id });
      return;
    }
    qaMessageDedupe.add(message.id);
    if (qaMessageDedupe.size > 500) {
      qaMessageDedupe.clear();
    }

    try {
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

      const { content, raw } = await services.openRouter.chatCompletion({
        model,
        messages,
        temperature: 0.2,
        maxTokens: 512,
      });

      const stripped = content.trim();
      if (!stripped) {
        const firstChoice =
          raw &&
          typeof raw === "object" &&
          "choices" in raw &&
          Array.isArray((raw as { choices: unknown }).choices)
            ? (raw as { choices: Array<{ finish_reason?: string }> }).choices[0]
            : undefined;
        const finishReason = firstChoice?.finish_reason;
        console.warn("[qa] empty assistant content", { model, finishReason });
        await message.reply({
          embeds: [
            new EmbedBuilder()
              .setColor(Colors.Red)
              .setTitle("No answer text returned")
              .setDescription(
                "The model responded with an empty message (this can happen on free endpoints when overloaded or filtered). Try again in a few seconds, or ask a shorter question.",
              ),
          ],
        });
        return;
      }

      const answer = clip(normalizeAssistantSpacing(stripped), MAX_DISCORD_CHARS);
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
    } finally {
      qaMessageDedupe.delete(message.id);
    }
  };
}
