import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr?.on("data", (c: Buffer) => {
      err += c.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`${cmd} exited ${code}: ${err.slice(-500)}`));
      }
    });
  });
}

/** Strip markdown so TTS does not read markup aloud. */
export function stripForTts(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`+/g, "")
    .replace(/\*\*?/g, "")
    .replace(/#{1,6}\s?/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 6000);
}

function ffmpegToOpus(inputPath: string, opusPath: string): Promise<void> {
  return run("ffmpeg", [
    "-y",
    "-i",
    inputPath,
    "-ac",
    "2",
    "-ar",
    "48000",
    "-c:a",
    "libopus",
    "-b:a",
    "96k",
    opusPath,
  ]);
}

function hasElevenLabsConfig(): boolean {
  return !!(
    process.env.QA_ELEVENLABS_API_KEY?.trim() && process.env.QA_ELEVENLABS_VOICE_ID?.trim()
  );
}

function resolveTtsEngine(): "elevenlabs" | "say" {
  const explicit = process.env.QA_TTS_ENGINE?.trim().toLowerCase();
  if (explicit === "elevenlabs" || explicit === "11labs" || explicit === "eleven") {
    return "elevenlabs";
  }
  if (explicit === "say" || explicit === "macos" || explicit === "mac") {
    return "say";
  }
  if (hasElevenLabsConfig()) {
    return "elevenlabs";
  }
  return "say";
}

/** HTTP statuses where we fall back to macOS `say` (when on darwin). */
function elevenLabsFallbackToSay(status: number): boolean {
  return status === 429 || status === 503 || status === 402;
}

function elevenLabsMaxChars(): number {
  const raw = process.env.QA_ELEVENLABS_MAX_CHARS?.trim();
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) {
      return Math.min(Math.floor(n), 6000);
    }
  }
  return 5000;
}

const ELEVENLABS_TTS_URL = "https://api.elevenlabs.io/v1/text-to-speech";

async function synthesizeElevenLabsToOpus(stripped: string): Promise<{ opusPath: string; workDir: string }> {
  const apiKey = process.env.QA_ELEVENLABS_API_KEY?.trim();
  const voiceId = process.env.QA_ELEVENLABS_VOICE_ID?.trim();
  if (!apiKey || !voiceId) {
    throw new Error(
      "ElevenLabs TTS: set QA_ELEVENLABS_API_KEY and QA_ELEVENLABS_VOICE_ID (from the ElevenLabs dashboard).",
    );
  }
  const modelId =
    process.env.QA_ELEVENLABS_MODEL_ID?.trim() || "eleven_turbo_v2_5";
  const text = stripped.slice(0, elevenLabsMaxChars());
  if (!text) {
    throw new Error("Nothing to send to ElevenLabs after length limit.");
  }

  const workDir = await mkdtemp(join(tmpdir(), "qa-tts-11labs-"));
  const mp3Path = join(workDir, "speech.mp3");
  const opusPath = join(workDir, "speech.opus");

  const url = `${ELEVENLABS_TTS_URL}/${encodeURIComponent(voiceId)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "xi-api-key": apiKey,
      "Content-Type": "application/json",
      Accept: "audio/mpeg",
    },
    body: JSON.stringify({
      text,
      model_id: modelId,
    }),
  });

  if (!res.ok) {
    const errBody = (await res.text()).slice(0, 800);
    const err = new Error(`ElevenLabs HTTP ${res.status}: ${errBody}`);
    (err as Error & { status?: number }).status = res.status;
    throw err;
  }

  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(mp3Path, buf);
  await ffmpegToOpus(mp3Path, opusPath);
  return { opusPath, workDir };
}

async function synthesizeMacSayToOpus(stripped: string): Promise<{ opusPath: string; workDir: string }> {
  if (process.platform !== "darwin") {
    throw new Error("macOS `say` only works on darwin (this TTS path is for Mac hosts).");
  }
  const workDir = await mkdtemp(join(tmpdir(), "qa-tts-say-"));
  const aiff = join(workDir, "speech.aiff");
  const opusPath = join(workDir, "speech.opus");
  const voice = process.env.QA_VOICE_MACOS_SAY_VOICE?.trim();
  const sayArgs = voice ? ["-v", voice, "-o", aiff, stripped] : ["-o", aiff, stripped];
  await run("say", sayArgs);
  await ffmpegToOpus(aiff, opusPath);
  return { opusPath, workDir };
}

/**
 * TTS → Ogg Opus for @discordjs/voice.
 * - **ElevenLabs**: set `QA_ELEVENLABS_API_KEY` + `QA_ELEVENLABS_VOICE_ID`, or `QA_TTS_ENGINE=elevenlabs`. On HTTP 429 / 503 / 402, falls back to **macOS `say`** when `platform === darwin`.
 * - **macOS `say`**: `QA_TTS_ENGINE=say` or omit ElevenLabs env; tune with `QA_VOICE_MACOS_SAY_VOICE`.
 */
export async function synthesizeSpeechToOpus(plainText: string): Promise<{ opusPath: string; workDir: string }> {
  const stripped = stripForTts(plainText);
  if (!stripped) {
    throw new Error("Nothing to speak after stripping markdown.");
  }

  const engine = resolveTtsEngine();
  if (engine === "elevenlabs") {
    try {
      return await synthesizeElevenLabsToOpus(stripped);
    } catch (e) {
      const status = (e as Error & { status?: number })?.status;
      const msg = e instanceof Error ? e.message : String(e);
      const throttled =
        (typeof status === "number" && elevenLabsFallbackToSay(status)) ||
        /^ElevenLabs HTTP (429|503|402)\b/.test(msg);
      if (process.platform === "darwin" && throttled) {
        console.warn("[qa/tts] ElevenLabs throttled or unavailable; using macOS say:", msg.slice(0, 400));
        return synthesizeMacSayToOpus(stripped);
      }
      throw e;
    }
  }

  return synthesizeMacSayToOpus(stripped);
}

export async function removeTtsWorkDir(workDir: string): Promise<void> {
  await rm(workDir, { recursive: true, force: true });
}
