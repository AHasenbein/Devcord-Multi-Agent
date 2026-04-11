import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

export type WhisperEnvConfig = {
  bin: string;
  model: string;
};

export function parseWhisperConfigFromEnv(): WhisperEnvConfig | undefined {
  const bin = process.env.QA_WHISPER_BIN?.trim();
  const model = process.env.QA_WHISPER_MODEL?.trim();
  if (!bin || !model) {
    return undefined;
  }
  return { bin, model };
}

/**
 * Runs local whisper.cpp-compatible CLI: `-m model -f wav -otxt -of base` → `base.txt`.
 */
export async function transcribeWavWithWhisper(wav: Buffer): Promise<string> {
  const cfg = parseWhisperConfigFromEnv();
  if (!cfg) {
    throw new Error(
      "Voice STT: set QA_WHISPER_BIN and QA_WHISPER_MODEL (local whisper.cpp-style binary and ggml model path).",
    );
  }
  const dir = await mkdtemp(join(tmpdir(), "qa-whisper-"));
  try {
    const wavPath = join(dir, "in.wav");
    const outBase = join(dir, "out");
    const txtPath = `${outBase}.txt`;
    await writeFile(wavPath, wav);
    const { code, stderr } = await new Promise<{ code: number; stderr: string }>((resolve, reject) => {
      const child = spawn(
        cfg.bin,
        ["-m", cfg.model, "-f", wavPath, "-otxt", "-of", outBase],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let err = "";
      child.stderr?.on("data", (c: Buffer) => {
        err += c.toString();
      });
      child.on("error", (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") {
          reject(
            new Error(
              `Whisper binary not found at ${cfg.bin} (ENOENT). Build whisper.cpp (cmake -B build && cmake --build build) or set QA_WHISPER_BIN to the real path (e.g. build/bin/whisper-cli or ./main).`,
            ),
          );
          return;
        }
        reject(e);
      });
      child.on("close", (c) => resolve({ code: c ?? -1, stderr: err }));
    });
    if (code !== 0) {
      const tail = stderr.slice(-400);
      throw new Error(`whisper exited ${code}${tail ? `: ${tail}` : ""}`);
    }
    const raw = await readFile(txtPath, "utf8");
    return raw.replace(/\s+/g, " ").trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
