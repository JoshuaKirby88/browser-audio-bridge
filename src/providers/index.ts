import { Context, Effect, Layer } from "effect";
import type { ArtifactStore } from "../artifacts/store.js";
import type {
  AnswerReceipt,
  AudioArtifact,
  HarnessError,
  SynthesisError,
  TurnId,
  UnknownFixtureAudioError,
} from "../domain.js";
import { errors } from "../domain.js";
import { signatureForText, toneWav } from "../audio/wav.js";
import type { AnswerAudioInput, SpeakingSession } from "../session/harness.js";
import { importSynthesizedArtifact } from "../session/provider-port.js";

export interface SynthesisRequest {
  readonly text: string;
  readonly voice?: string;
  readonly speed?: number;
  readonly turnId?: TurnId;
  readonly otherFrequencies?: readonly number[];
}
export interface Transcript {
  readonly text: string;
  readonly confidence?: number;
  readonly sourceSha256: string;
}
export interface SpeechSynthesizerService {
  readonly synthesize: (
    request: SynthesisRequest,
  ) => Effect.Effect<AudioArtifact, SynthesisError>;
}
export interface SpeechRecognizerService {
  readonly transcribe: (
    audio: AudioArtifact,
  ) => Effect.Effect<Transcript, UnknownFixtureAudioError>;
}
export class SpeechSynthesizer extends Context.Tag("SpeechSynthesizer")<
  SpeechSynthesizer,
  SpeechSynthesizerService
>() {}
export class SpeechRecognizer extends Context.Tag("SpeechRecognizer")<
  SpeechRecognizer,
  SpeechRecognizerService
>() {}

export function makeToneSpeechSynthesizer(
  store: ArtifactStore,
): SpeechSynthesizerService {
  return SpeechSynthesizer.of({
    synthesize: (request) => {
      if (!request.text.trim())
        return Effect.fail(errors.provider("text must not be empty"));
      const signature = signatureForText(
        `${request.text}|${request.voice ?? "default"}|${request.speed ?? 1}`,
      );
      return Effect.tryPromise({
        try: () =>
          store.putAudio(toneWav(signature), request.turnId, {
            role: "synthesized-answer",
            text: request.text,
            signature: [...signature],
            voice: request.voice ?? "default",
            speed: request.speed ?? 1,
          }),
        catch: () => errors.provider("deterministic synthesis failed"),
      });
    },
  });
}
export function ToneSpeechSynthesizerLive(store: ArtifactStore) {
  return Layer.succeed(SpeechSynthesizer, makeToneSpeechSynthesizer(store));
}
export function makeManifestSpeechRecognizer(
  manifest: ReadonlyMap<string, string>,
): SpeechRecognizerService {
  return SpeechRecognizer.of({
    transcribe: (audio) => {
      const text = manifest.get(audio.sha256);
      return text
        ? Effect.succeed({ text, confidence: 1, sourceSha256: audio.sha256 })
        : Effect.fail(
            errors.unknownFixture(`no transcript for ${audio.sha256}`),
          );
    },
  });
}
export function ManifestSpeechRecognizerLive(
  manifest: ReadonlyMap<string, string>,
) {
  return Layer.succeed(
    SpeechRecognizer,
    makeManifestSpeechRecognizer(manifest),
  );
}

export function answerWithText(
  session: SpeakingSession,
  input: SynthesisRequest,
): Effect.Effect<AnswerReceipt, HarnessError, SpeechSynthesizer> {
  return Effect.flatMap(SpeechSynthesizer, (synth) =>
    Effect.flatMap(synth.synthesize(input), (providerArtifact) =>
      Effect.flatMap(
        importSynthesizedArtifact(session, providerArtifact),
        (artifact) =>
          session.answerWithAudio({
            artifact,
            text: input.text,
            otherFrequencies: input.otherFrequencies,
          } satisfies AnswerAudioInput),
      ),
    ),
  );
}
export function transcribeQuestion(
  audio: AudioArtifact,
): Effect.Effect<Transcript, UnknownFixtureAudioError, SpeechRecognizer> {
  return Effect.flatMap(SpeechRecognizer, (recognizer) =>
    recognizer.transcribe(audio),
  );
}
