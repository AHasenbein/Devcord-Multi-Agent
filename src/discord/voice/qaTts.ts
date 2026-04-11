import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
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

function ffmpegToOpus(wavPath: string, opusPath: string): Promise<void> {
  return run("ffmpeg", [
    "-y",
    "-i",
    wavPath,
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

function resolveTtsEngine(): "piper" | "say" {
  const explicit = process.env.QA_TTS_ENGINE?.trim().toLowerCase();
  if (explicit === "piper") {
    return "piper";
  }
  if (explicit === "say" || explicit === "macos" || explicit === "mac") {
    return "say";
  }
  if (process.env.QA_PIPER_BIN?.trim() && process.env.QA_PIPER_MODEL?.trim()) {
    return "piper";
  }
  return "say";
}

async function synthesizePiperToOpus(stripped: string): Promise<{ opusPath: string; workDir: string }> {
  const bin = process.env.QA_PIPER_BIN?.trim();
  const model = process.env.QA_PIPER_MODEL?.trim();
  if (!bin || !model) {
    throw new Error("Piper TTS: set QA_PIPER_BIN and QA_PIPER_MODEL (path to the .onnx voice file).");
  }
  const workDir = await mkdtemp(join(tmpdir(), "qa-tts-piper-"));
  const wavPath = join(workDir, "speech.wav");
  const opusPath = join(workDir, "speech.opus");

  await new Promise<void>((resolve, reject) => {
    const child = spawn(bin, ["--model", model, "--output_file", wavPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let err = "";
    child.stderr?.on("data", (c: Buffer) => {
      err += c.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`piper exited ${code}: ${err.slice(-500)}`));
      }
    });
    child.stdin?.write(stripped, "utf8");
    child.stdin?.end();
  });

  await ffmpegToOpus(wavPath, opusPath);
  return { opusPath, workDir };
}

async function synthesizeMacSayToOpus(stripped: string): Promise<{ opusPath: string; workDir: string }> {
  if (process.platform !== "darwin") {
    throw new Error(
      "macOS `say` only works on darwin. Install [Piper](https://github.com/rhasspy/piper) and set QA_TTS_ENGINE=piper with QA_PIPER_BIN / QA_PIPER_MODEL.",
    );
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
 * - **Piper** (neural, free, local): set `QA_TTS_ENGINE=piper` or set both `QA_PIPER_BIN` and `QA_PIPER_MODEL`.
 * - **macOS `say`**: default on Mac when Piper is not configured; tune with `QA_VOICE_MACOS_SAY_VOICE` (try `Samantha`, `Ava`, `Daniel`).
 * Caller must `removeTtsWorkDir(workDir)` after playback.
 */
export async function synthesizeSpeechToOpus(plainText: string): Promise<{ opusPath: string; workDir: string }> {
  const stripped = stripForTts(plainText);
  if (!stripped) {
    throw new Error("Nothing to speak after stripping markdown.");
  }

  const engine = resolveTtsEngine();
  if (engine === "piper") {
    try {
      return await synthesizePiperToOpus(stripped);
    } catch (e) {
      const fallback = process.env.QA_TTS_FALLBACK_SAY?.trim() === "1" && process.platform === "darwin";
      if (fallback) {
        console.warn("[qa/tts] Piper failed; falling back to macOS say:", e);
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
