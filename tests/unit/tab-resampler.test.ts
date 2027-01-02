import { expect, it } from "vitest";
import { TabResampler } from "../../src/blackbox/browser/tab-resampler.js";

function signal(rate: number, frequency: number) {
  const pcm = Buffer.alloc(rate * 2);
  for (let i = 0; i < rate; i++) {
    pcm.writeInt16LE(
      Math.round(16000 * Math.sin((2 * Math.PI * frequency * i) / rate)),
      i * 2,
    );
  }
  return pcm;
}

it.each([44100, 48000, 96000])(
  "preserves clock and waveform across variable %i Hz packets",
  (rate) => {
    const source = signal(rate, 1000);
    const expected = new TabResampler(rate).convert(source);
    const resampler = new TabResampler(rate);
    const packets: Buffer[] = [];
    for (let offset = 0; offset < source.length;) {
      const size = packets.length % 2 === 0 ? 2048 : 882;
      packets.push(resampler.convert(source.subarray(offset, offset + size)));
      offset += size;
    }
    const output = Buffer.concat(packets);
    expect(output.length).toBe(48000 * 2);
    expect(output.equals(expected)).toBe(true);
    // Each millisecond contains an entire cycle, including at packet boundaries.
    for (let i = 96 * 3; i < output.length; i += 96) {
      let peak = 0;
      for (let j = 0; j < 96; j += 2)
        peak = Math.max(peak, Math.abs(output.readInt16LE(i + j)));
      expect(peak).toBeGreaterThan(15800);
      expect(peak).toBeLessThan(16100);
    }
  },
);

it("attenuates out-of-band input when downsampling", () => {
  const output = new TabResampler(96000).convert(signal(96000, 36000));
  let peak = 0;
  for (let i = 200; i < output.length; i += 2)
    peak = Math.max(peak, Math.abs(output.readInt16LE(i)));
  expect(peak).toBeLessThan(20);
});
