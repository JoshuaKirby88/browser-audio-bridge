import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Schema } from "effect";
import { ArtifactId, errors, SessionId, type HarnessError } from "../domain.js";
import {
  BrowserAudioSession,
  runBlackboxEffect,
  startDecodedBlackboxSession,
} from "./session.js";
import {
  BlackboxActionReceiptEffectSchema,
  BlackboxAudioArtifactEffectSchema,
  BlackboxMicrophoneInputEffectSchema,
  BlackboxObservationEffectSchema,
  BlackboxOutputWaitInputEffectSchema,
  BlackboxPageActionEffectSchema,
  BlackboxPageConditionEffectSchema,
  BlackboxPlaybackReceiptEffectSchema,
  BlackboxReportEffectSchema,
  BlackboxSessionStartedEffectSchema,
  BlackboxStartSessionEffectSchema,
  BlackboxTranscriptEffectSchema,
  TimeoutMs,
  decodeBlackboxExternal,
} from "./types.js";
import { ArtifactStore } from "../artifacts/store.js";
import { asId } from "../domain.js";
import {
  makeToneSpeechSynthesizer,
  type SpeechRecognizerService,
  type SpeechSynthesizerService,
} from "../providers/index.js";

const id = { id: Schema.optional(Schema.String) };
const command = <M extends string, P extends Schema.Schema.Any>(
  method: M,
  params: P,
) => Schema.Struct({ ...id, method: Schema.Literal(method), params });
const sessionReference = Schema.Struct({ sessionId: SessionId });
const actionEnvelope = Schema.Struct({
  sessionId: SessionId,
  action: BlackboxPageActionEffectSchema,
});
const waitEnvelope = Schema.Struct({
  sessionId: SessionId,
  condition: BlackboxPageConditionEffectSchema,
  timeoutMs: Schema.optional(TimeoutMs),
});
const outputEnvelope = Schema.Struct({
  sessionId: SessionId,
  options: Schema.optional(BlackboxOutputWaitInputEffectSchema),
});
const microphoneEnvelope = Schema.Struct({
  sessionId: SessionId,
  input: BlackboxMicrophoneInputEffectSchema,
});
const speechEnvelope = Schema.Struct({
  sessionId: SessionId,
  text: Schema.String.pipe(Schema.trimmed(), Schema.minLength(1)),
});
const artifactEnvelope = Schema.Struct({
  sessionId: SessionId,
  artifactId: ArtifactId,
});

export const BlackboxCommandEffectSchema = Schema.Union(
  command("start", BlackboxStartSessionEffectSchema),
  command("start_session", BlackboxStartSessionEffectSchema),
  command("observe", sessionReference),
  command("observe_page", sessionReference),
  command("act", actionEnvelope),
  command("act_on_page", actionEnvelope),
  command("waitForPage", waitEnvelope),
  command("wait_for_page", waitEnvelope),
  command("captureNextOutput", outputEnvelope),
  command("capture_site_audio", outputEnvelope),
  command("playMicrophone", microphoneEnvelope),
  command("inject_microphone_audio", microphoneEnvelope),
  command("speak_into_microphone", speechEnvelope),
  command("transcribe_audio", artifactEnvelope),
  command("finish", sessionReference),
  command("finish_session", sessionReference),
);
export type BlackboxCommand = typeof BlackboxCommandEffectSchema.Type;

export function decodeBlackboxCommand(input: unknown): BlackboxCommand {
  try {
    return decodeBlackboxExternal(BlackboxCommandEffectSchema, input);
  } catch (cause) {
    throw errors.invalid("invalid black-box command", { cause: String(cause) });
  }
}

export const BlackboxOutputEffectSchemas = {
  start_session: BlackboxSessionStartedEffectSchema,
  observe_page: BlackboxObservationEffectSchema,
  act_on_page: BlackboxActionReceiptEffectSchema,
  wait_for_page: BlackboxObservationEffectSchema,
  capture_site_audio: BlackboxAudioArtifactEffectSchema,
  inject_microphone_audio: BlackboxPlaybackReceiptEffectSchema,
  speak_into_microphone: BlackboxPlaybackReceiptEffectSchema,
  transcribe_audio: BlackboxTranscriptEffectSchema,
  finish_session: BlackboxReportEffectSchema,
} as const;
export type BlackboxToolName = keyof typeof BlackboxOutputEffectSchemas;

export class BlackboxSessionDispatcher {
  private sessions = new Map<string, BrowserAudioSession>();
  private temporary = new Set<string>();
  private readonly offlineProviders: boolean;
  private readonly providers: BlackboxProviderServices;
  private providerSynthesizer:
    Promise<{ root: string; service: SpeechSynthesizerService }> | undefined;
  constructor(configuration: boolean | BlackboxProviderServices = false) {
    this.offlineProviders = configuration === true;
    this.providers = typeof configuration === "object" ? configuration : {};
  }
  async dispatch(raw: unknown): Promise<unknown> {
    const decoded = decodeBlackboxCommand(raw);
    try {
      return await this.dispatchDecoded(decoded);
    } catch (cause) {
      const sessionId =
        "sessionId" in decoded.params ? decoded.params.sessionId : undefined;
      const session = sessionId ? this.sessions.get(sessionId) : undefined;
      if (session) {
        await session.cancel(cause);
        this.sessions.delete(session.id);
        await this.cleanupTemporaryIfIdle();
      }
      throw cause;
    }
  }
  private async dispatchDecoded(command: BlackboxCommand): Promise<unknown> {
    switch (command.method) {
      case "start":
      case "start_session": {
        const session = await startDecodedBlackboxSession(command.params);
        this.sessions.set(session.id, session);
        return validateOutput("start_session", { sessionId: session.id });
      }
      case "observe":
      case "observe_page":
        return validateOutput(
          "observe_page",
          await runBlackboxEffect(this.get(command.params.sessionId).observe()),
        );
      case "act":
      case "act_on_page":
        return validateOutput(
          "act_on_page",
          await runBlackboxEffect(
            this.get(command.params.sessionId).act(command.params.action),
          ),
        );
      case "waitForPage":
      case "wait_for_page":
        return validateOutput(
          "wait_for_page",
          await runBlackboxEffect(
            this.get(command.params.sessionId).waitForPage(
              command.params.condition,
              command.params.timeoutMs
                ? { timeoutMs: command.params.timeoutMs }
                : {},
            ),
          ),
        );
      case "captureNextOutput":
      case "capture_site_audio":
        return validateOutput(
          "capture_site_audio",
          await runBlackboxEffect(
            this.get(command.params.sessionId).captureNextOutput(
              command.params.options,
            ),
          ),
        );
      case "playMicrophone":
      case "inject_microphone_audio":
        return validateOutput(
          "inject_microphone_audio",
          await runBlackboxEffect(
            this.get(command.params.sessionId).playMicrophone(
              command.params.input,
            ),
          ),
        );
      case "speak_into_microphone": {
        const synthesizer = await this.getSynthesizer();
        if (!synthesizer)
          throw errors.provider("speech synthesizer is not configured");
        const artifact = await runBlackboxEffect(
          synthesizer.synthesize({ text: command.params.text }),
        );
        return validateOutput(
          "speak_into_microphone",
          await runBlackboxEffect(
            this.get(command.params.sessionId).playMicrophone({
              path: artifact.path,
            }),
          ),
        );
      }
      case "transcribe_audio": {
        const recognizer =
          this.providers.recognizer ??
          (this.offlineProviders ? hashRecognizer : undefined);
        if (!recognizer)
          throw errors.transcription("speech recognizer is not configured");
        const artifact = this.get(command.params.sessionId).getArtifact(
          command.params.artifactId,
        );
        if (artifact.kind !== "audio")
          throw errors.audio("transcribe_audio requires an audio artifact", {
            artifactId: artifact.id,
            kind: artifact.kind,
          });
        return validateOutput(
          "transcribe_audio",
          await runBlackboxEffect(recognizer.transcribe(artifact)),
        );
      }
      case "finish":
      case "finish_session": {
        const session = this.get(command.params.sessionId);
        const report = await runBlackboxEffect(session.finish());
        this.sessions.delete(session.id);
        await this.cleanupTemporaryIfIdle();
        return validateOutput("finish_session", report);
      }
    }
  }
  private get(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw errors.closed("unknown black-box session");
    return session;
  }
  async close(reason: HarnessError = errors.closed("client disconnected")) {
    await Promise.all([...this.sessions.values()].map((s) => s.cancel(reason)));
    this.sessions.clear();
    await Promise.all(
      [...this.temporary].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
    this.temporary.clear();
  }
  private async getSynthesizer(): Promise<
    SpeechSynthesizerService | undefined
  > {
    if (this.providers.synthesizer) return this.providers.synthesizer;
    if (!this.offlineProviders) return undefined;
    this.providerSynthesizer ??= (async () => {
      const root = await mkdtemp(join(tmpdir(), "bab-blackbox-provider-"));
      this.temporary.add(root);
      const store = new ArtifactStore(root, asId.session("provider"));
      await store.initialize();
      return { root, service: makeToneSpeechSynthesizer(store) };
    })();
    return (await this.providerSynthesizer).service;
  }
  private async cleanupTemporaryIfIdle(): Promise<void> {
    if (this.sessions.size) return;
    await Promise.all(
      [...this.temporary].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
    this.temporary.clear();
    this.providerSynthesizer = undefined;
  }
}

function validateOutput<N extends BlackboxToolName>(
  name: N,
  value: unknown,
): unknown {
  try {
    const schema = BlackboxOutputEffectSchemas[
      name
    ] as unknown as Schema.Schema<unknown, unknown>;
    return Schema.decodeUnknownSync(schema, {
      onExcessProperty: "error",
    })(value);
  } catch (cause) {
    throw errors.protocol(`${name} produced invalid output`, {
      tool: name,
      cause: String(cause),
    });
  }
}

export interface BlackboxProviderServices {
  readonly synthesizer?: SpeechSynthesizerService;
  readonly recognizer?: SpeechRecognizerService;
}
const hashRecognizer: SpeechRecognizerService = {
  transcribe: (audio) =>
    Effect.succeed({
      text: `offline fixture audio ${audio.sha256.slice(0, 12)}`,
      confidence: 1,
      sourceSha256: audio.sha256,
    }),
};
