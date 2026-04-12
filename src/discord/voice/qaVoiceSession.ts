import { Buffer } from "node:buffer";
import { pipeline } from "node:stream/promises";
import type { AudioPlayer, VoiceConnection } from "@discordjs/voice";
import {
  AudioPlayerStatus,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  getVoiceConnection,
  getVoiceConnections,
  joinVoiceChannel,
  NoSubscriberBehavior,
  StreamType,
  EndBehaviorType,
} from "@discordjs/voice";
import {
  ChannelType,
  type GuildTextBasedChannel,
  type Message,
  type VoiceBasedChannel,
} from "discord.js";
import prism from "prism-media";
import type { AppConfig } from "../../config/appConfig.js";
import type { RegisteredBot } from "../botRegistry.js";
import {
  runQuestionAnswerPipeline,
  type QuestionAnswerServices,
} from "../handlers/questionAnswer.js";
import { pcm16leToWav } from "./pcmToWav.js";
import { removeTtsWorkDir, synthesizeSpeechToOpus } from "./qaTts.js";
import { parseWhisperConfigFromEnv, transcribeWavWithWhisper } from "./whisperLocal.js";

const sessions = new Map<string, GuildVoiceSession>();

function voiceFeatureEnabled(): boolean {
  const v = process.env.QA_VOICE_ENABLED?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/** Silence after you stop talking before the utterance is cut and sent to Whisper (@discordjs/voice AfterSilence). Lower = snappier; too low may clip mid-pause. */
function parseSilenceMs(): number {
  const n = Number.parseInt(process.env.QA_VOICE_SILENCE_MS ?? "500", 10);
  return Number.isFinite(n) && n >= 200 && n <= 10_000 ? n : 500;
}

type GuildVoiceSession = {
  guildId: string;
  allowedUserId: string;
  textChannelId: string;
  processingUtterance: boolean;
  player: AudioPlayer;
};

function getConfiguredListenerUserId(invokerId: string): { ok: true; userId: string } | { ok: false } {
  const locked = process.env.QA_VOICE_USER_ID?.trim();
  if (locked && locked !== invokerId) {
    return { ok: false };
  }
  return { ok: true, userId: locked ?? invokerId };
}

async function playAnswerTts(guildId: string, text: string): Promise<void> {
  const sess = sessions.get(guildId);
  const player = sess?.player;
  if (!player) {
    return;
  }
  const { opusPath, workDir } = await synthesizeSpeechToOpus(text);
  try {
    const resource = createAudioResource(opusPath, { inputType: StreamType.OggOpus });
    player.once("error", (err) => {
      console.error("[qa/voice] AudioPlayer error", err);
    });
    player.play(resource);
    await entersState(player, AudioPlayerStatus.Idle, 300_000);
  } finally {
    await removeTtsWorkDir(workDir);
  }
}

async function handleUtterance(
  config: AppConfig,
  services: QuestionAnswerServices,
  qaBot: RegisteredBot,
  guildId: string,
  textChannel: GuildTextBasedChannel,
  userId: string,
  allowedUserId: string,
): Promise<void> {
  const sess = sessions.get(guildId);
  if (!sess || sess.processingUtterance || userId !== allowedUserId) {
    return;
  }
  if (!parseWhisperConfigFromEnv()) {
    return;
  }

  const connection = getVoiceConnection(guildId);
  if (!connection) {
    return;
  }

  sess.processingUtterance = true;
  try {
    const opusStream = connection.receiver.subscribe(userId, {
      end: {
        behavior: EndBehaviorType.AfterSilence,
        duration: parseSilenceMs(),
      },
    });
    const decoder = new prism.opus.Decoder({ rate: 48_000, channels: 2, frameSize: 960 });
    const chunks: Buffer[] = [];
    decoder.on("data", (c: Buffer) => chunks.push(c));
    await pipeline(opusStream, decoder);
    const pcm = Buffer.concat(chunks);
    if (pcm.length < 3_000) {
      return;
    }
    const wav = pcm16leToWav(pcm, 48_000, 2);
    let prompt: string;
    try {
      prompt = await transcribeWavWithWhisper(wav);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      console.error("[qa/voice] whisper failed", detail);
      return;
    }
    if (!prompt) {
      return;
    }

    const qaUserId = qaBot.client.user?.id;
    if (!qaUserId) {
      return;
    }

    console.log("[qa/voice] transcript", { guildId, len: prompt.length, preview: prompt.slice(0, 120) });

    await runQuestionAnswerPipeline({
      config,
      services,
      qaBot,
      qaUserId,
      prompt,
      transcriptChannel: textChannel,
      guildId,
      inQaChannel: true,
      inTrackedTaskThread: false,
      dedupeKey: `voice-${guildId}-${Date.now()}`,
      suppressQaTextOutput: true,
      onAnswerText: async (answerText) => {
        try {
          await playAnswerTts(guildId, answerText);
        } catch (e) {
          const detail = e instanceof Error ? e.message : String(e);
          console.error("[qa/voice] TTS/playback failed", detail);
        }
      },
    });
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error("[qa/voice] utterance pipeline failed", detail);
  } finally {
    const s = sessions.get(guildId);
    if (s) {
      s.processingUtterance = false;
    }
  }
}

function clipDiscord(s: string, max = 1900): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function isBotInSameVoiceChannel(guildId: string, userVoiceChannelId: string): boolean {
  const c = getVoiceConnection(guildId);
  if (!c) {
    return false;
  }
  return c.joinConfig.channelId === userVoiceChannelId;
}

/**
 * Join the user's voice channel and start STT/TTS for the configured listener.
 * @param silent — if true, no user-visible confirmation message (auto-join from Q&A text).
 */
async function executeQaVoiceJoin(params: {
  config: AppConfig;
  services: QuestionAnswerServices;
  qaBot: RegisteredBot;
  guildId: string;
  voiceChannel: VoiceBasedChannel;
  textChannelId: string;
  allowedUserId: string;
  silent: boolean;
  confirm: (text: string) => Promise<void>;
}): Promise<boolean> {
  const { config, services, qaBot, guildId, voiceChannel, textChannelId, allowedUserId, silent, confirm } =
    params;

  if (!parseWhisperConfigFromEnv()) {
    if (!silent) {
      await confirm(
        "Set **QA_WHISPER_BIN** and **QA_WHISPER_MODEL** in `.env` (local whisper.cpp binary and ggml model path).",
      );
    }
    return false;
  }

  const existing = getVoiceConnection(guildId);
  if (existing) {
    existing.destroy();
    sessions.delete(guildId);
  }

  const connection = joinVoiceChannel({
    channelId: voiceChannel.id,
    guildId,
    adapterCreator: voiceChannel.guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: false,
  });

  const player = createAudioPlayer({
    behaviors: { noSubscriber: NoSubscriberBehavior.Play },
  });
  connection.subscribe(player);

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    connection.destroy();
    await confirm(`Could not connect to voice: ${detail}`);
    return false;
  }

  sessions.set(guildId, {
    guildId,
    allowedUserId,
    textChannelId,
    processingUtterance: false,
    player,
  });

  attachSpeakingListener(config, services, qaBot, connection, guildId, allowedUserId, textChannelId);

  if (!silent) {
    await confirm(
      `Joined **${voiceChannel.name}**. Speak your question; answers go here and over voice (macOS).`,
    );
  } else {
    console.log("[qa/voice] auto-joined voice", {
      guildId,
      channelId: voiceChannel.id,
      listener: allowedUserId,
    });
  }
  return true;
}

function attachSpeakingListener(
  config: AppConfig,
  services: QuestionAnswerServices,
  qaBot: RegisteredBot,
  connection: VoiceConnection,
  guildId: string,
  allowedUserId: string,
  textChannelId: string,
): void {
  connection.receiver.speaking.on("start", (userId: string) => {
    if (userId !== allowedUserId) {
      return;
    }
    void (async () => {
      const ch = await qaBot.client.channels.fetch(textChannelId);
      if (!ch?.isTextBased() || ch.type === ChannelType.DM) {
        return;
      }
      await handleUtterance(
        config,
        services,
        qaBot,
        guildId,
        ch as GuildTextBasedChannel,
        userId,
        allowedUserId,
      );
    })();
  });
}

/**
 * When `true`, the message was handled (voice control command). Q&A text handler should skip.
 */
export async function tryHandleQaVoiceCommand(
  message: Message,
  config: AppConfig,
  services: QuestionAnswerServices,
  qaBot: RegisteredBot,
): Promise<boolean> {
  if (!voiceFeatureEnabled()) {
    return false;
  }
  if (!message.inGuild() || message.author.bot) {
    return false;
  }
  const qaChannelId = config.env.QUESTION_ANSWER_CHANNEL_ID;
  if (!qaChannelId || message.channelId !== qaChannelId) {
    return false;
  }
  const raw = message.content.trim();
  if (!/^!qa-voice\b/i.test(raw)) {
    return false;
  }

  const parts = raw.split(/\s+/);
  const sub = (parts[1] ?? "help").toLowerCase();

  if (sub === "help" || sub === "?") {
    await message.reply({
      content: clipDiscord(
        [
          "**Voice Q&A (Mac, local Whisper)**",
          "- Post in this Q&A channel **while you are in a voice call** and the bot will join automatically (unless `QA_VOICE_AUTO_JOIN=0`).",
          "- Or `!qa-voice join` / `!qa-voice leave` manually.",
          "Requires: FFmpeg on PATH, Whisper (`QA_WHISPER_*`), and TTS: **ElevenLabs** (`QA_ELEVENLABS_*`) or macOS **`say`** (`QA_TTS_ENGINE=say`).",
        ].join("\n"),
      ),
    });
    return true;
  }

  if (sub === "leave") {
    const existing = getVoiceConnection(message.guildId);
    if (existing) {
      existing.destroy();
    }
    sessions.delete(message.guildId);
    await message.reply({ content: "Left voice." });
    return true;
  }

  if (sub !== "join") {
    await message.reply({ content: "Unknown subcommand. Try `!qa-voice help`." });
    return true;
  }

  const who = getConfiguredListenerUserId(message.author.id);
  if (!who.ok) {
    await message.reply({
      content: "Voice Q&A is locked to a different user (`QA_VOICE_USER_ID`).",
    });
    return true;
  }

  const member = message.member;
  const voiceChannel = member?.voice?.channel as VoiceBasedChannel | null | undefined;
  if (!voiceChannel) {
    await message.reply({ content: "Join a voice channel first, then run `!qa-voice join`." });
    return true;
  }

  await executeQaVoiceJoin({
    config,
    services,
    qaBot,
    guildId: message.guildId,
    voiceChannel,
    textChannelId: message.channelId,
    allowedUserId: who.userId,
    silent: false,
    confirm: async (text) => {
      await message.reply({ content: clipDiscord(text) });
    },
  });
  return true;
}

/**
 * If the user is in a voice channel and the bot is not already set up there, join and enable STT/TTS.
 * Does not post a channel message on success (logs only); disable with `QA_VOICE_AUTO_JOIN=0`.
 */
export async function maybeAutoJoinQaVoiceFromMessage(
  message: Message,
  config: AppConfig,
  services: QuestionAnswerServices,
  qaBot: RegisteredBot,
): Promise<void> {
  if (!voiceFeatureEnabled()) {
    return;
  }
  if (process.env.QA_VOICE_AUTO_JOIN?.trim() === "0") {
    return;
  }
  if (!message.inGuild() || message.author.bot) {
    return;
  }
  const qaChannelId = config.env.QUESTION_ANSWER_CHANNEL_ID;
  if (!qaChannelId || message.channelId !== qaChannelId) {
    return;
  }
  if (/^!qa-voice\b/i.test(message.content.trim())) {
    return;
  }

  const who = getConfiguredListenerUserId(message.author.id);
  if (!who.ok) {
    return;
  }

  if (!message.member) {
    return;
  }

  const voiceChannel = message.member.voice.channel as VoiceBasedChannel | null | undefined;
  if (!voiceChannel) {
    return;
  }

  if (isBotInSameVoiceChannel(message.guildId, voiceChannel.id) && sessions.has(message.guildId)) {
    return;
  }

  await executeQaVoiceJoin({
    config,
    services,
    qaBot,
    guildId: message.guildId,
    voiceChannel,
    textChannelId: message.channelId,
    allowedUserId: who.userId,
    silent: true,
    confirm: async (text) => {
      console.warn("[qa/voice] auto-join:", text);
    },
  });
}

export function destroyAllQaVoiceConnections(): void {
  const map = getVoiceConnections();
  for (const c of map.values()) {
    c.destroy();
  }
  sessions.clear();
}
