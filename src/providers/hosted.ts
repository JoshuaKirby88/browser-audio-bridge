import { readFile } from "node:fs/promises";
import { Schema } from "effect";
import { errors, type AudioArtifact } from "../domain.js";

const presets = {
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    key: "OPENROUTER_API_KEY",
    ttsModel: "mistralai/voxtral-mini-tts-2603",
    voice: "en_paul_neutral",
    sttModel: "openai/whisper-1",
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    key: "OPENAI_API_KEY",
    ttsModel: undefined,
    voice: undefined,
    sttModel: "gpt-transcribe",
  },
  compatible: {
    baseUrl: undefined,
    key: "BAB_SPEECH_API_KEY",
    ttsModel: undefined,
    voice: undefined,
    sttModel: undefined,
  },
} as const;

const MAX_AUDIO_BYTES = 24_000_000;
const MAX_TRANSCRIPT_BYTES = 1_000_000;
const decodeTranscript = Schema.decodeUnknownSync(
  Schema.Struct({ text: Schema.String }),
);
const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);

export interface HostedSpeech {
  readonly synthesisEnabled: boolean;
  readonly transcriptionEnabled: boolean;
  synthesize(text: string, signal: AbortSignal): Promise<Buffer>;
  transcribe(
    audio: AudioArtifact,
    signal: AbortSignal,
  ): Promise<{
    text: string;
    sourceSha256: string;
  }>;
}

export function hostedSpeechFromEnv(
  env = process.env,
): HostedSpeech | undefined {
  const selected = env.BAB_SPEECH_PROVIDER;
  if (!selected) return;
  if (
    selected !== "openrouter" &&
    selected !== "openai" &&
    selected !== "compatible"
  )
    throw errors.invalid(
      "BAB_SPEECH_PROVIDER must be openrouter, openai, or compatible",
    );

  const preset = presets[selected];
  const key = env.BAB_SPEECH_API_KEY?.trim() || env[preset.key]?.trim();
  if (!key)
    throw errors.invalid(
      `set ${preset.key} or BAB_SPEECH_API_KEY for hosted speech`,
    );
  const rawUrl = env.BAB_SPEECH_BASE_URL || preset.baseUrl;
  let base: URL;
  try {
    base = new URL(rawUrl ?? "");
  } catch {
    throw errors.invalid("set a valid BAB_SPEECH_BASE_URL for hosted speech");
  }
  if (
    !(
      base.protocol === "https:" ||
      (base.protocol === "http:" && loopback.has(base.hostname))
    ) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  )
    throw errors.invalid(
      "speech base URL must use HTTPS or loopback HTTP, without credentials, query, or fragment",
    );

  const ttsModel = env.BAB_TTS_MODEL ?? preset.ttsModel;
  const voice =
    env.BAB_TTS_VOICE ?? (env.BAB_TTS_MODEL ? undefined : preset.voice);
  const sttModel = env.BAB_STT_MODEL ?? preset.sttModel;
  if (ttsModel && !voice)
    throw errors.invalid("set BAB_TTS_VOICE for the selected speech model");
  if (!ttsModel && !sttModel)
    throw errors.invalid(
      "configure BAB_TTS_MODEL or BAB_STT_MODEL for hosted speech",
    );
  const timeout = Number(env.BAB_SPEECH_TIMEOUT_MS ?? 45_000);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 120_000)
    throw errors.invalid(
      "BAB_SPEECH_TIMEOUT_MS must be an integer from 1 to 120000",
    );

  async function request(
    endpoint: string,
    body: BodyInit,
    contentType: string | undefined,
    signal: AbortSignal,
  ) {
    const url = new URL(base);
    url.pathname = `${base.pathname.replace(/\/+$/, "")}/audio/${endpoint}`;
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        ...(contentType ? { "Content-Type": contentType } : {}),
      },
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new SpeechHttpError(response.status);
    }
    return response;
  }

  return {
    synthesisEnabled: Boolean(ttsModel),
    transcriptionEnabled: Boolean(sttModel),
    async synthesize(text, signal) {
      if (!ttsModel)
        throw errors.provider(
          "this installation has no speech synthesis model configured",
        );
      try {
        const response = await request(
          "speech",
          JSON.stringify({
            model: ttsModel,
            input: text,
            voice,
            response_format: "mp3",
          }),
          "application/json",
          signal,
        );
        const mime = response.headers
          .get("content-type")
          ?.split(";")[0]
          ?.trim();
        if (mime !== "audio/mpeg" && mime !== "audio/mp3") {
          await response.body?.cancel();
          throw new Error("expected an MP3 response from the speech provider");
        }
        return await readBounded(response, MAX_AUDIO_BYTES);
      } catch (cause) {
        throw hostedError(errors.provider, cause, selected, timeout, signal);
      }
    },
    async transcribe(audio, signal) {
      if (!sttModel)
        throw errors.transcription(
          "this installation has no transcription model configured",
        );
      if (audio.bytes > MAX_AUDIO_BYTES)
        throw errors.transcription("record a shorter clip for transcription", {
          maxBytes: MAX_AUDIO_BYTES,
        });
      try {
        const bytes = await readFile(audio.path, { signal });
        if (bytes.length > MAX_AUDIO_BYTES)
          throw new Error("the recording exceeds the transcription size limit");
        const form = new FormData();
        form.set("model", sttModel);
        form.set(
          "file",
          new Blob([new Uint8Array(bytes)], { type: "audio/wav" }),
          "recording.wav",
        );
        const response = await request(
          "transcriptions",
          form,
          undefined,
          signal,
        );
        const payload = await readBounded(response, MAX_TRANSCRIPT_BYTES);
        const transcript = decodeTranscript(
          JSON.parse(payload.toString("utf8")),
        );
        return { text: transcript.text, sourceSha256: audio.sha256 };
      } catch (cause) {
        throw hostedError(
          errors.transcription,
          cause,
          selected,
          timeout,
          signal,
        );
      }
    },
  };
}

class SpeechHttpError extends Error {
  constructor(readonly status: number) {
    super(`speech provider returned HTTP ${status}`);
  }
}

async function readBounded(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new Error("empty speech provider response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit)
        throw new Error("speech response exceeds its size limit");
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (size === 0) throw new Error("empty speech provider response");
  return Buffer.concat(chunks, size);
}

function hostedError<E>(
  build: (message: string, context: Record<string, unknown>) => E,
  cause: unknown,
  provider: string,
  timeoutMs: number,
  signal: AbortSignal,
): E {
  // Provider error bodies and raw network exceptions can contain credentials or user text.
  if (cause instanceof SpeechHttpError)
    return build(cause.message, { provider, status: cause.status });
  if (signal.aborted) return build("speech request cancelled", { provider });
  if (cause instanceof Error && cause.name === "TimeoutError")
    return build("speech request timed out", { provider, timeoutMs });
  return build("speech request failed or returned an invalid response", {
    provider,
  });
}
