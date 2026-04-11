import { Buffer } from "node:buffer";

/** Wraps raw s16le PCM in a minimal stereo/mono WAV (48 kHz). */
export function pcm16leToWav(pcm: Buffer, sampleRate: number, numChannels: 1 | 2): Buffer {
  const dataSize = pcm.length;
  const headerSize = 44;
  const out = Buffer.alloc(headerSize + dataSize);
  const byteRate = sampleRate * numChannels * 2;
  const blockAlign = numChannels * 2;

  out.write("RIFF", 0);
  out.writeUInt32LE(36 + dataSize, 4);
  out.write("WAVE", 8);
  out.write("fmt ", 12);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(numChannels, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(byteRate, 28);
  out.writeUInt16LE(blockAlign, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(dataSize, 40);
  pcm.copy(out, headerSize);
  return out;
}
