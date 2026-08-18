import type { OracleResult } from "../domain.js";
import { parseCanonicalWav, SAMPLE_RATE } from "./wav.js";

export const FREQUENCY_ALPHABET = [440, 554, 659, 784, 880, 988] as const;

function goertzelPower(
  samples: Int16Array,
  start: number,
  length: number,
  frequency: number,
): number {
  const k = Math.round((length * frequency) / SAMPLE_RATE);
  const omega = (2 * Math.PI * k) / length;
  const coefficient = 2 * Math.cos(omega);
  let q0 = 0,
    q1 = 0,
    q2 = 0;
  for (let i = 0; i < length; i++) {
    q0 = coefficient * q1 - q2 + (samples[start + i] ?? 0);
    q2 = q1;
    q1 = q0;
  }
  return Math.max(1, q1 * q1 + q2 * q2 - coefficient * q1 * q2);
}
function trimSilence(samples: Int16Array): Int16Array {
  const frame = 2400;
  const threshold = 32767 * 0.01;
  let first = 0,
    last = samples.length;
  for (let p = 0; p < samples.length; p += frame) {
    let sum = 0;
    const n = Math.min(frame, samples.length - p);
    for (let i = 0; i < n; i++) sum += (samples[p + i] ?? 0) ** 2;
    if (Math.sqrt(sum / n) >= threshold) {
      first = p;
      break;
    }
  }
  for (let p = samples.length; p > 0; p -= frame) {
    const s = Math.max(0, p - frame);
    let sum = 0;
    for (let i = s; i < p; i++) sum += (samples[i] ?? 0) ** 2;
    if (Math.sqrt(sum / (p - s)) >= threshold) {
      last = p;
      break;
    }
  }
  return samples.slice(first, last);
}
export function analyzeSignature(
  wav: Buffer,
  expected: readonly number[],
  other?: readonly number[],
): OracleResult {
  const valid = (
    signature: readonly number[] | undefined,
  ): signature is readonly [number, number, number] =>
    Boolean(
      signature &&
      signature.length === 3 &&
      signature.every((frequency) =>
        FREQUENCY_ALPHABET.includes(
          frequency as (typeof FREQUENCY_ALPHABET)[number],
        ),
      ),
    );
  if (!valid(expected)) {
    return {
      pass: false,
      expected,
      observed: [],
      durationMs: 0,
      marginDb: [],
      crossTurnMatch: false,
    };
  }
  if (other && !valid(other)) {
    return {
      pass: false,
      expected,
      observed: [],
      durationMs: 0,
      marginDb: [],
      crossTurnMatch: false,
    };
  }
  const samples = trimSilence(parseCanonicalWav(wav));
  const observed: number[] = [];
  const margins: number[] = [];
  // Locate each expected tone by thirds; gaps and encoder padding are tolerated after RMS trimming.
  const segment = Math.floor(samples.length / 3);
  const window = Math.min(
    Math.round(0.22 * SAMPLE_RATE),
    Math.floor(segment * 0.72),
  );
  for (let n = 0; n < 3; n++) {
    const start = Math.max(0, Math.floor(n * segment + (segment - window) / 2));
    const ranked = FREQUENCY_ALPHABET.map((f) => ({
      f,
      p: goertzelPower(samples, start, window, f),
    })).sort((a, b) => b.p - a.p);
    observed.push(ranked[0]!.f);
    margins.push(10 * Math.log10(ranked[0]!.p / ranked[1]!.p));
  }
  const duration = (samples.length / SAMPLE_RATE) * 1000;
  const expectedDuration = 1100;
  const durationOk =
    Math.abs(duration - expectedDuration) <=
    Math.max(200, expectedDuration * 0.15);
  const frequencyOk = expected.every(
    (f, i) => Math.abs(f - (observed[i] ?? 0)) <= 20 && (margins[i] ?? 0) >= 6,
  );
  const crossTurnMatch = other
    ? other.every((f, i) => Math.abs(f - (observed[i] ?? 0)) <= 20)
    : false;
  return {
    pass: frequencyOk && durationOk && !crossTurnMatch,
    expected,
    observed,
    durationMs: duration,
    marginDb: margins,
    crossTurnMatch,
  };
}
