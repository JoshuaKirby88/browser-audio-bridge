import { SAMPLE_RATE } from "../../audio/wav.js";

const radius = 32;
const phases = 512;

// A windowed-sinc low-pass filter. Cache each fractional delay once, then
// normalize to preserve the level of a constant signal at every phase.
function coefficients(rate: number) {
  const cutoff = 0.94 * Math.min(1, SAMPLE_RATE / rate);
  return Array.from({ length: phases + 1 }, (_, phase) => {
    const weights = new Float64Array(2 * radius);
    let sum = 0;
    for (let i = 0; i < weights.length; i++) {
      const x = i - (radius - 1) - phase / phases;
      const angle = Math.PI * x;
      const sinc = x === 0 ? cutoff : Math.sin(cutoff * angle) / angle;
      const window =
        0.42 +
        0.5 * Math.cos(angle / radius) +
        0.08 * Math.cos((2 * angle) / radius);
      weights[i] = sinc * window;
      sum += weights[i]!;
    }
    return weights.map((weight) => weight / sum);
  });
}

// A single sample clock spans every packet. Keeping the phase as an integer
// avoids accumulated rounding error, even for 44.1 kHz over hours of audio.
export class TabResampler {
  private readonly filters: Float64Array[];
  private readonly history = new Int16Array(2 * radius - 1);
  private phase = 0;
  constructor(readonly rate: number) {
    this.filters = rate === SAMPLE_RATE ? [] : coefficients(rate);
  }

  convert(packet: Buffer) {
    if (this.rate === SAMPLE_RATE) return packet;
    const count = packet.length / 2;
    const input = new Int16Array(this.history.length + count);
    input.set(this.history);
    for (let i = 0; i < count; i++)
      input[this.history.length + i] = packet.readInt16LE(i * 2);
    const output = Buffer.allocUnsafe(
      2 * Math.ceil((count * SAMPLE_RATE) / this.rate),
    );
    let offset = 0;
    for (let i = 0; i < count; i++) {
      while (this.phase < SAMPLE_RATE) {
        const filter =
          this.filters[Math.round((this.phase * phases) / SAMPLE_RATE)]!;
        let sample = 0;
        for (let tap = 0; tap < filter.length; tap++)
          sample += input[i + tap]! * filter[tap]!;
        offset = output.writeInt16LE(
          Math.min(32767, Math.max(-32768, Math.round(sample))),
          offset,
        );
        this.phase += this.rate;
      }
      this.phase -= SAMPLE_RATE;
    }
    this.history.set(input.subarray(count));
    return output.subarray(0, offset);
  }
}
