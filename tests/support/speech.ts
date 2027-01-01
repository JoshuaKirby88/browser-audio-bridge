import { readFile } from "node:fs/promises";
import { pcmWav, SAMPLE_RATE } from "../../src/audio/wav.js";

const frameMs = 10;
const samplesPerFrame = (SAMPLE_RATE * frameMs) / 1000;

export async function loadSpeech() {
  const [prompt, opening, finalWord] = await Promise.all([
    readFile(new URL("./speech/prompt.wav", import.meta.url)),
    readFile(new URL("./speech/opening.wav", import.meta.url)),
    readFile(new URL("./speech/final-word.wav", import.meta.url)),
  ]);
  return { prompt, opening, finalWord };
}

export function pausedAnswer(opening: Int16Array, finalWord: Int16Array) {
  const finalWordSample = opening.length + Math.round(SAMPLE_RATE * 1.1);
  const samples = new Int16Array(finalWordSample + finalWord.length);
  samples.set(opening);
  samples.set(finalWord, finalWordSample);
  return {
    wav: pcmWav(samples),
    finalWordMs: (finalWordSample / SAMPLE_RATE) * 1000,
  };
}

function envelope(samples: Int16Array) {
  const levels = [];
  for (let start = 0; start < samples.length; start += samplesPerFrame) {
    let energy = 0;
    for (let i = 0; i < samplesPerFrame; i++)
      energy += (samples[start + i] ?? 0) ** 2;
    levels.push(Math.sqrt(energy / samplesPerFrame));
  }
  return levels;
}

/** Match known speech against an uploaded recording despite codec gain and startup padding. */
export function matchSpeech(
  reference: Int16Array,
  recording: Int16Array,
  earliestMs: number,
  latestMs: number,
) {
  const expected = envelope(reference);
  const actual = envelope(recording);
  const expectedEnergy = expected.reduce((sum, level) => sum + level ** 2, 0);
  let best = { score: 0, offsetMs: 0 };
  for (
    let offset = Math.max(0, Math.floor(earliestMs / frameMs));
    offset <= Math.ceil(latestMs / frameMs) && offset < actual.length;
    offset++
  ) {
    let dot = 0;
    let actualEnergy = 0;
    for (const [i, level] of expected.entries()) {
      const observed = actual[offset + i] ?? 0;
      dot += observed * level;
      actualEnergy += observed ** 2;
    }
    // Codec padding and digital silence cannot register as a match.
    if (actualEnergy < expectedEnergy / 10) continue;
    const score = dot / Math.sqrt(expectedEnergy * actualEnergy);
    if (score > best.score) best = { score, offsetMs: offset * frameMs };
  }
  return best;
}
