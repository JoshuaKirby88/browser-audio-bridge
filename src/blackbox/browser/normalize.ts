import { encodePcm16Wav, parseCanonicalWav } from "../../audio/wav.js";
import { errors } from "../../domain.js";

export async function normalizeBrowserWav(
  input: Buffer,
  runIsolated: (
    decode: (encoded: string) => Promise<string>,
    encoded: string,
  ) => Promise<string>,
): Promise<Buffer> {
  try {
    parseCanonicalWav(input);
    return input;
  } catch {
    if (
      input.toString("ascii", 0, 4) !== "RIFF" ||
      input.toString("ascii", 8, 12) !== "WAVE"
    )
      throw errors.audio("browser microphone input must be a WAV file");
  }
  // Use Chromium's resampler outside of the target page's JavaScript environment.
  try {
    const pcm = await runIsolated(async (encoded) => {
      const input = Uint8Array.from(atob(encoded), (character) =>
        character.charCodeAt(0),
      );
      const offline = new OfflineAudioContext(1, 1, 48000);
      const audio = await offline.decodeAudioData(input.buffer);
      if (audio.duration > 120)
        throw new Error("WAV is longer than 120 seconds");
      const output = new Uint8Array(audio.length * 2);
      const samples = new Int16Array(output.buffer);
      const channels = Array.from(
        { length: audio.numberOfChannels },
        (_, index) => audio.getChannelData(index),
      );
      for (let i = 0; i < samples.length; i++) {
        const sample =
          channels.reduce((sum, channel) => sum + (channel[i] ?? 0), 0) /
          channels.length;
        samples[i] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
      }
      let binary = "";
      for (let i = 0; i < output.length; i += 8192)
        binary += String.fromCharCode(...output.subarray(i, i + 8192));
      return btoa(binary);
    }, input.toString("base64"));
    return encodePcm16Wav(Buffer.from(pcm, "base64"));
  } catch (cause) {
    throw errors.conversion("Chromium could not decode the WAV", {
      cause: String(cause),
    });
  }
}
