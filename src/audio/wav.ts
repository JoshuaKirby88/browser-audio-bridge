import { errors } from "../domain.js";

export const SAMPLE_RATE = 48_000;

export function toneWav(
  frequencies: readonly number[],
  options: { toneMs?: number; gapMs?: number; amplitude?: number } = {},
): Buffer {
  const toneMs = options.toneMs ?? 300;
  const gapMs = options.gapMs ?? 100;
  const amplitude = options.amplitude ?? 0.45;
  const samples: number[] = [];
  for (let window = 0; window < frequencies.length; window++) {
    const frequency = frequencies[window]!;
    for (let i = 0; i < Math.round((toneMs / 1000) * SAMPLE_RATE); i++) {
      const fade = Math.min(
        1,
        i / 240,
        (Math.round((toneMs / 1000) * SAMPLE_RATE) - i) / 240,
      );
      samples.push(
        Math.round(
          Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE) *
            amplitude *
            fade *
            32767,
        ),
      );
    }
    if (window < frequencies.length - 1)
      for (let i = 0; i < Math.round((gapMs / 1000) * SAMPLE_RATE); i++)
        samples.push(0);
  }
  return pcmWav(Int16Array.from(samples));
}

export function pcmWav(samples: Int16Array): Buffer {
  const out = Buffer.alloc(44 + samples.length * 2);
  out.write("RIFF", 0);
  out.writeUInt32LE(out.length - 8, 4);
  out.write("WAVE", 8);
  out.write("fmt ", 12);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(SAMPLE_RATE, 24);
  out.writeUInt32LE(SAMPLE_RATE * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++)
    out.writeInt16LE(samples[i]!, 44 + i * 2);
  return out;
}

export function encodePcm16Wav(
  pcm: Buffer,
  sampleRate = SAMPLE_RATE,
  channels = 1,
): Buffer {
  if (pcm.length % 2 || sampleRate !== SAMPLE_RATE || channels !== 1)
    throw errors.audio("PCM must be aligned mono 48 kHz signed 16-bit data");
  const out = Buffer.alloc(44 + pcm.length);
  out.write("RIFF", 0);
  out.writeUInt32LE(out.length - 8, 4);
  out.write("WAVE", 8);
  out.write("fmt ", 12);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * channels * 2, 28);
  out.writeUInt16LE(channels * 2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36);
  out.writeUInt32LE(pcm.length, 40);
  pcm.copy(out, 44);
  return out;
}

export function parseCanonicalWav(bytes: Buffer): Int16Array {
  if (
    bytes.length < 44 ||
    bytes.toString("ascii", 0, 4) !== "RIFF" ||
    bytes.toString("ascii", 8, 12) !== "WAVE"
  )
    throw errors.audio("not a RIFF/WAVE file");
  let offset = 12;
  let fmt:
    { audio: number; channels: number; rate: number; bits: number } | undefined;
  let data: Buffer | undefined;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + size > bytes.length) throw errors.audio("truncated WAV chunk");
    if (id === "fmt ")
      fmt = {
        audio: bytes.readUInt16LE(start),
        channels: bytes.readUInt16LE(start + 2),
        rate: bytes.readUInt32LE(start + 4),
        bits: bytes.readUInt16LE(start + 14),
      };
    if (id === "data") data = bytes.subarray(start, start + size);
    offset = start + size + (size % 2);
  }
  if (
    !fmt ||
    !data ||
    fmt.audio !== 1 ||
    fmt.channels !== 1 ||
    fmt.rate !== SAMPLE_RATE ||
    fmt.bits !== 16 ||
    data.length % 2
  )
    throw errors.audio("WAV must be mono PCM16 at 48 kHz");
  const samples = new Int16Array(data.length / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = data.readInt16LE(i * 2);
  return samples;
}

export function durationMs(bytes: Buffer): number {
  return (parseCanonicalWav(bytes).length / SAMPLE_RATE) * 1000;
}

export function signatureForText(
  text: string,
): readonly [number, number, number] {
  const alphabet = [440, 554, 659, 784, 880, 988];
  let h = 2166136261;
  for (const c of text.trim().toLowerCase()) {
    h ^= c.charCodeAt(0);
    h = Math.imul(h, 16777619);
  }
  return [
    alphabet[Math.abs(h) % 6]!,
    alphabet[Math.abs(h >>> 7) % 6]!,
    alphabet[Math.abs(h >>> 14) % 6]!,
  ];
}
