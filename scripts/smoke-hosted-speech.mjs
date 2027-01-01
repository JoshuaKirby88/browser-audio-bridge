import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeAudio } from "../dist/audio/codec.js";
import { ArtifactStore } from "../dist/artifacts/store.js";
import { asId } from "../dist/domain.js";
import { hostedSpeechFromEnv } from "../dist/providers/hosted.js";

if (!process.argv.includes("--live"))
  throw new Error(
    "Pass --live to send one synthetic phrase to the configured speech provider.",
  );
const speech = hostedSpeechFromEnv();
if (!speech?.synthesisEnabled || !speech.transcriptionEnabled)
  throw new Error(
    "Configure both hosted speech directions before running this check.",
  );

const phrase = "The audio bridge test starts at nine.";
const signal = globalThis.AbortSignal.timeout(110_000);
const root = await mkdtemp(join(tmpdir(), "bab-live-speech-"));
try {
  const store = new ArtifactStore(root, asId.session("live-speech"));
  await store.initialize();
  const mp3 = await speech.synthesize(phrase, signal);
  const wav = await normalizeAudio(mp3, 15_000, undefined, "mp3");
  const artifact = await store.putAudio(wav);
  const transcript = await speech.transcribe(artifact, signal);
  const words = transcript.text.toLowerCase().replace(/\W+/g, " ").trim();
  if (!/audio bridge test starts at (?:nine|9)\b/.test(words))
    throw new Error(
      "The provider returned both audio and text, but the transcript did not match the test phrase.",
    );
  process.stdout.write("Live hosted speech round trip passed.\n");
} finally {
  await rm(root, { recursive: true, force: true });
}
