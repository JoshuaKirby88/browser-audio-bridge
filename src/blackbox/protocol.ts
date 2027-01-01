import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Effect, Schema } from "effect";
import { hostedSpeechFromEnv, type HostedSpeech } from "../providers/hosted.js";
import { normalizeAudio } from "../audio/codec.js";
import {
  ArtifactId,
  errors,
  SessionId,
  OperationId,
  type HarnessError,
} from "../domain.js";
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
  BlackboxRecordingEffectSchema,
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
const observationEnvelope = Schema.Struct({
  sessionId: SessionId,
  includeUnavailable: Schema.optional(Schema.Boolean),
});
const captureReference = Schema.Struct({
  sessionId: SessionId,
  operationId: OperationId,
});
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
  text: Schema.String.pipe(
    Schema.trimmed(),
    Schema.minLength(1),
    Schema.maxLength(4096),
  ),
  recording: Schema.optional(BlackboxRecordingEffectSchema),
});
const artifactEnvelope = Schema.Struct({
  sessionId: SessionId,
  artifactId: ArtifactId,
});

const { artifactRoot: ArtifactRoot, ...startFields } =
  BlackboxStartSessionEffectSchema.fields;
const startEnvelope = Schema.Struct({
  ...startFields,
  artifactRoot: Schema.optional(ArtifactRoot),
});

export const BlackboxToolInputSchemas = {
  start_session: startEnvelope,
  observe_page: observationEnvelope,
  act_on_page: actionEnvelope,
  wait_for_page: waitEnvelope,
  start_capture: outputEnvelope,
  await_capture: captureReference,
  capture_site_audio: outputEnvelope,
  inject_microphone_audio: microphoneEnvelope,
  speak_into_microphone: speechEnvelope,
  transcribe_audio: artifactEnvelope,
  finish_session: sessionReference,
} as const;
export const BlackboxCommandEffectSchema = Schema.Union(
  command("start", startEnvelope),
  command("start_session", startEnvelope),
  command("observe", observationEnvelope),
  command("observe_page", observationEnvelope),
  command("act", actionEnvelope),
  command("act_on_page", actionEnvelope),
  command("waitForPage", waitEnvelope),
  command("wait_for_page", waitEnvelope),
  command("captureNextOutput", outputEnvelope),
  command("capture_site_audio", outputEnvelope),
  command("start_capture", outputEnvelope),
  command("await_capture", captureReference),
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
  start_capture: Schema.Struct({ operationId: OperationId }),
  await_capture: BlackboxAudioArtifactEffectSchema,
  inject_microphone_audio: BlackboxPlaybackReceiptEffectSchema,
  speak_into_microphone: BlackboxPlaybackReceiptEffectSchema,
  transcribe_audio: BlackboxTranscriptEffectSchema,
  finish_session: BlackboxReportEffectSchema,
} as const;
export type BlackboxToolName = keyof typeof BlackboxOutputEffectSchemas;

export class BlackboxSessionDispatcher {
  private sessions = new Map<string, BrowserAudioSession>();
  private captures = new Map<
    string,
    {
      operationId: string;
      awaiting: boolean;
      result: Promise<
        { ok: true; value: unknown } | { ok: false; error: unknown }
      >;
    }
  >();
  private temporary = new Set<string>();
  private readonly pendingStarts = new Set<Promise<unknown>>();
  private readonly shutdown = new AbortController();
  private closePromise?: Promise<void>;
  private readonly offlineProviders: boolean;
  private readonly providers: BlackboxProviderServices;
  private providerSynthesizer: Promise<SpeechSynthesizerService> | undefined;
  constructor(
    configuration: boolean | BlackboxProviderServices = false,
    offline = false,
  ) {
    this.offlineProviders = configuration === true || offline;
    this.providers = typeof configuration === "object" ? configuration : {};
  }
  async dispatch(raw: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.shutdown.signal.aborted || signal?.aborted)
      throw errors.closed("client disconnected or cancelled the request");
    const decoded = decodeBlackboxCommand(raw);
    try {
      return await this.dispatchDecoded(decoded, signal);
    } catch (cause) {
      const sessionId =
        "sessionId" in decoded.params ? decoded.params.sessionId : undefined;
      const session = sessionId ? this.sessions.get(sessionId) : undefined;
      if (session?.isClosed) {
        this.sessions.delete(session.id);
        this.captures.delete(session.id);
        await this.cleanupTemporaryIfIdle();
      }
      throw cause;
    }
  }
  private async dispatchDecoded(
    command: BlackboxCommand,
    requestSignal?: AbortSignal,
  ): Promise<unknown> {
    switch (command.method) {
      case "start":
      case "start_session": {
        const operation = this.start(command.params, requestSignal);
        this.pendingStarts.add(operation);
        try {
          return await operation;
        } finally {
          this.pendingStarts.delete(operation);
        }
      }
      case "observe":
      case "observe_page":
        return validateOutput(
          "observe_page",
          await runBlackboxEffect(
            this.get(command.params.sessionId).observe(command.params),
          ),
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
      case "start_capture": {
        const session = this.get(command.params.sessionId);
        if (this.captures.has(session.id))
          throw errors.output(
            "await the existing capture before starting another",
          );
        const operationId = asId.operation(`op-${randomUUID()}`);
        const result = runBlackboxEffect(
          session.captureNextOutput(command.params.options, operationId),
        ).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        this.captures.set(session.id, { operationId, result, awaiting: false });
        return validateOutput("start_capture", { operationId });
      }
      case "await_capture": {
        const session = this.get(command.params.sessionId);
        const capture = this.captures.get(session.id);
        if (!capture || capture.operationId !== command.params.operationId)
          throw errors.invalid("unknown capture operation", {
            operationId: command.params.operationId,
          });
        if (capture.awaiting)
          throw errors.output("this capture is already being awaited");
        capture.awaiting = true;
        const result = await capture.result;
        this.captures.delete(session.id);
        if (!result.ok) throw result.error;
        return validateOutput("await_capture", result.value);
      }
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
              undefined,
              requestSignal,
            ),
          ),
        );
      case "speak_into_microphone": {
        const session = this.get(command.params.sessionId);
        const { text, recording } = command.params;
        if (this.providers.hosted) {
          const hosted = this.providers.hosted;
          const signal = this.workSignal(session, requestSignal);
          return validateOutput(
            "speak_into_microphone",
            await runBlackboxEffect(
              session.playMicrophone(
                recording ? { recording } : {},
                async () => {
                  const audio = await hosted.synthesize(text, signal);
                  signal.throwIfAborted();
                  try {
                    const wav = await normalizeAudio(
                      audio,
                      15_000,
                      undefined,
                      "mp3",
                    );
                    signal.throwIfAborted();
                    return wav;
                  } catch {
                    throw errors.provider(
                      signal.aborted
                        ? "speech request cancelled"
                        : "speech provider returned an unreadable MP3",
                    );
                  }
                },
                signal,
              ),
            ),
          );
        }
        const synthesizer = await this.getSynthesizer();
        if (!synthesizer)
          throw errors.provider(
            "speech synthesizer is not configured; set BAB_SPEECH_PROVIDER",
          );
        const artifact = await runBlackboxEffect(
          synthesizer.synthesize({ text: command.params.text }),
        );
        return validateOutput(
          "speak_into_microphone",
          await runBlackboxEffect(
            session.playMicrophone({
              path: artifact.path,
              ...(command.params.recording
                ? { recording: command.params.recording }
                : {}),
            }),
          ),
        );
      }
      case "transcribe_audio": {
        const session = this.get(command.params.sessionId);
        const artifact = session.getArtifact(command.params.artifactId);
        if (artifact.kind !== "audio")
          throw errors.audio("transcribe_audio requires an audio artifact", {
            artifactId: artifact.id,
            kind: artifact.kind,
          });
        if (this.providers.hosted)
          return validateOutput(
            "transcribe_audio",
            await this.providers.hosted.transcribe(
              artifact,
              this.workSignal(session, requestSignal),
            ),
          );
        const recognizer =
          this.providers.recognizer ??
          (this.offlineProviders ? hashRecognizer : undefined);
        if (!recognizer)
          throw errors.transcription(
            "speech recognizer is not configured; set BAB_SPEECH_PROVIDER",
          );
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
        this.captures.delete(session.id);
        await this.cleanupTemporaryIfIdle();
        return validateOutput("finish_session", report);
      }
    }
  }
  private async start(
    params: typeof startEnvelope.Type,
    requestSignal?: AbortSignal,
  ) {
    const signal = requestSignal
      ? AbortSignal.any([requestSignal, this.shutdown.signal])
      : this.shutdown.signal;
    const artifactRoot =
      params.artifactRoot ??
      ((this.providers.artifactRoot ??
        join(
          homedir(),
          ".local",
          "state",
          "browser-audio-bridge",
        )) as typeof ArtifactRoot.Type);
    let cancel: ((reason: unknown) => Promise<void>) | undefined;
    const cancelled = () => errors.closed("session startup cancelled");
    const stop = () => {
      void cancel?.(cancelled()).catch(() => {});
    };
    try {
      const session = await startDecodedBlackboxSession(
        { ...params, artifactRoot },
        (finalizer) => {
          cancel = finalizer;
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        },
      );
      if (signal.aborted) {
        await session.cancel(cancelled());
        throw cancelled();
      }
      this.sessions.set(session.id, session);
      return validateOutput("start_session", { sessionId: session.id });
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
  private workSignal(session: BrowserAudioSession, signal?: AbortSignal) {
    const signals = [this.shutdown.signal, session.workSignal];
    if (signal) signals.push(signal);
    return AbortSignal.any(signals);
  }
  private get(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw errors.closed("unknown black-box session");
    return session;
  }
  close(reason: HarnessError = errors.closed("client disconnected")) {
    this.shutdown.abort(reason);
    this.closePromise ??= (async () => {
      const sessions = await Promise.allSettled(
        [...this.sessions.values()].map((session) => session.cancel(reason)),
      );
      await Promise.allSettled(this.pendingStarts);
      this.sessions.clear();
      this.captures.clear();
      await this.cleanupTemporary();
      const failed = sessions.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    })();
    return this.closePromise;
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
      return makeToneSpeechSynthesizer(store);
    })();
    return this.providerSynthesizer;
  }
  private async cleanupTemporaryIfIdle(): Promise<void> {
    if (this.sessions.size) return;
    await this.cleanupTemporary();
    this.providerSynthesizer = undefined;
  }
  private async cleanupTemporary(): Promise<void> {
    await Promise.all(
      [...this.temporary].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
    this.temporary.clear();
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
  readonly artifactRoot?: string;
  readonly hosted?: HostedSpeech;
  readonly synthesizer?: SpeechSynthesizerService;
  readonly recognizer?: SpeechRecognizerService;
}
export function blackboxDispatcherFromEnv(
  offlineProviders: boolean,
  env = process.env,
) {
  const artifactRoot = env.BAB_ARTIFACT_ROOT;
  if (artifactRoot && !isAbsolute(artifactRoot))
    throw errors.invalid("BAB_ARTIFACT_ROOT must be an absolute path");
  const hosted = offlineProviders ? undefined : hostedSpeechFromEnv(env);
  return new BlackboxSessionDispatcher(
    {
      ...(artifactRoot ? { artifactRoot } : {}),
      ...(hosted ? { hosted } : {}),
    },
    offlineProviders,
  );
}

const hashRecognizer: SpeechRecognizerService = {
  transcribe: (audio) =>
    Effect.succeed({
      text: `offline fixture audio ${audio.sha256.slice(0, 12)}`,
      confidence: 1,
      sourceSha256: audio.sha256,
    }),
};
