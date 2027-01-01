import { isAbsolute } from "node:path";
import { Schema } from "effect";

const brandString = <B extends string>(name: B) =>
  Schema.String.pipe(Schema.minLength(1), Schema.brand(name));

export const SessionId = brandString("SessionId");
export type SessionId = typeof SessionId.Type;
export const TurnId = brandString("TurnId");
export type TurnId = typeof TurnId.Type;
export const QuestionId = brandString("QuestionId");
export type QuestionId = typeof QuestionId.Type;
export const ArtifactId = brandString("ArtifactId");
export type ArtifactId = typeof ArtifactId.Type;
export const OperationId = brandString("OperationId");
export type OperationId = typeof OperationId.Type;
export const Sha256 = Schema.String.pipe(
  Schema.pattern(/^[a-f0-9]{64}$/),
  Schema.brand("Sha256"),
);
export type Sha256 = typeof Sha256.Type;
export const AbsolutePath = Schema.String.pipe(
  Schema.filter(isAbsolute),
  Schema.brand("AbsolutePath"),
);
export type AbsolutePath = typeof AbsolutePath.Type;
export const HttpUrl = Schema.String.pipe(
  Schema.filter((s) => {
    try {
      return /^https?:$/.test(new URL(s).protocol);
    } catch {
      return false;
    }
  }),
  Schema.brand("HttpUrl"),
);
export type HttpUrl = typeof HttpUrl.Type;
export const PositiveDurationMs = Schema.Number.pipe(
  Schema.positive(),
  Schema.brand("PositiveDurationMs"),
);
export type PositiveDurationMs = typeof PositiveDurationMs.Type;
export const ProtocolVersion = Schema.Literal(1);
export type ProtocolVersion = typeof ProtocolVersion.Type;
export const RedactedString = Schema.String.pipe(
  Schema.brand("RedactedString"),
);

export const AudioArtifactSchema = Schema.Struct({
  kind: Schema.Literal("audio"),
  id: ArtifactId,
  sessionId: SessionId,
  turnId: Schema.optional(TurnId),
  path: AbsolutePath,
  uri: Schema.String,
  sha256: Sha256,
  bytes: Schema.Number,
  mimeType: Schema.String,
  format: Schema.Struct({
    encoding: Schema.Literal("pcm_s16le"),
    sampleRate: Schema.Literal(48000),
    channels: Schema.Literal(1),
  }),
  metadata: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  ),
});
export type AudioArtifact = typeof AudioArtifactSchema.Type;

export const ArtifactSchema = Schema.Union(
  AudioArtifactSchema,
  Schema.Struct({
    kind: Schema.Literal("screenshot", "json", "trace", "diagnostic"),
    id: ArtifactId,
    sessionId: SessionId,
    turnId: Schema.optional(TurnId),
    path: AbsolutePath,
    uri: Schema.String,
    sha256: Sha256,
    bytes: Schema.Number,
    mimeType: Schema.String,
  }),
);
export type Artifact = typeof ArtifactSchema.Type;

const TimelineBase = {
  protocolVersion: ProtocolVersion,
  sessionId: SessionId,
  sequence: Schema.Number,
  timestampMs: Schema.Number,
};
const TurnEvent = { ...TimelineBase, turnId: TurnId };
const QuestionEvent = { ...TurnEvent, questionId: QuestionId };
const ArtifactEvent = { artifactId: ArtifactId, sha256: Sha256 };
const Detail = Schema.Record({ key: Schema.String, value: Schema.Unknown });
export const TimelineEventSchema = Schema.Union(
  Schema.Struct({ ...TimelineBase, tag: Schema.Literal("browser.ready") }),
  Schema.Struct({
    ...QuestionEvent,
    tag: Schema.Literal("question.declared"),
    detail: Schema.Struct({ sourceUrl: Schema.String }),
  }),
  Schema.Struct({
    ...QuestionEvent,
    ...ArtifactEvent,
    tag: Schema.Literal("question.sourceCaptured"),
  }),
  Schema.Struct({
    ...QuestionEvent,
    tag: Schema.Literal("question.playbackStarted"),
  }),
  Schema.Struct({
    ...QuestionEvent,
    tag: Schema.Literal("question.playbackEnded"),
  }),
  Schema.Struct({
    ...QuestionEvent,
    ...ArtifactEvent,
    tag: Schema.Literal("question.ready"),
  }),
  Schema.Struct({
    ...TurnEvent,
    ...ArtifactEvent,
    tag: Schema.Literal("answer.queued"),
    detail: Detail,
  }),
  Schema.Struct({
    ...TurnEvent,
    ...ArtifactEvent,
    tag: Schema.Literal("answer.dequeued"),
  }),
  Schema.Struct({
    ...TurnEvent,
    tag: Schema.Literal("answer.playbackStarted"),
    detail: Detail,
  }),
  Schema.Struct({
    ...TurnEvent,
    tag: Schema.Literal("answer.playbackEnded"),
    detail: Detail,
  }),
  Schema.Struct({
    ...QuestionEvent,
    ...ArtifactEvent,
    tag: Schema.Literal("submission.observed"),
    detail: Detail,
  }),
  Schema.Struct({
    ...TimelineBase,
    ...ArtifactEvent,
    tag: Schema.Literal("session.finished"),
  }),
  Schema.Struct({
    ...TimelineBase,
    tag: Schema.Literal("session.failed"),
    detail: Detail,
  }),
);
export type TimelineEvent = typeof TimelineEventSchema.Type;

export interface QuestionTurn {
  readonly turnId: TurnId;
  readonly questionId: QuestionId;
  readonly source: AudioArtifact;
  readonly transcript?: string;
}
export interface AnsweringTurn extends QuestionTurn {
  readonly answer: AudioArtifact;
}
export const QuestionTurnSchema = Schema.Struct({
  turnId: TurnId,
  questionId: QuestionId,
  source: AudioArtifactSchema,
  transcript: Schema.optional(Schema.String),
});
export const AnsweringTurnSchema = Schema.extend(
  QuestionTurnSchema,
  Schema.Struct({ answer: AudioArtifactSchema }),
);
export const SessionStateSchema = Schema.Union(
  Schema.Struct({ _tag: Schema.Literal("starting"), sessionId: SessionId }),
  Schema.Struct({
    _tag: Schema.Literal("awaitingQuestion"),
    sessionId: SessionId,
    nextTurn: Schema.Number.pipe(Schema.int(), Schema.positive()),
    completedTurns: Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
  }),
  Schema.Struct({
    _tag: Schema.Literal("questionReady"),
    sessionId: SessionId,
    turn: QuestionTurnSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("answering"),
    sessionId: SessionId,
    turn: AnsweringTurnSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("awaitingResult"),
    sessionId: SessionId,
    turn: AnsweringTurnSchema,
  }),
  Schema.Struct({
    _tag: Schema.Literal("finished"),
    sessionId: SessionId,
    reportId: ArtifactId,
  }),
  Schema.Struct({
    _tag: Schema.Literal("failed"),
    sessionId: SessionId,
    failure: Schema.Struct({ tag: Schema.String, message: Schema.String }),
  }),
);
export const QuestionDeclarationV1Schema = Schema.Struct({
  protocolVersion: ProtocolVersion,
  turnId: TurnId,
  questionId: QuestionId,
  sourceUrl: Schema.String.pipe(Schema.minLength(1)),
});
export const QuestionPlaybackEventV1Schema = Schema.Struct({
  protocolVersion: ProtocolVersion,
  turnId: TurnId,
  questionId: QuestionId,
  phase: Schema.Literal("started", "ended", "error"),
});
export const SubmissionEventV1Schema = Schema.Struct({
  protocolVersion: ProtocolVersion,
  turnId: TurnId,
  questionId: QuestionId,
  status: Schema.String.pipe(Schema.minLength(1)),
  uploadUrl: Schema.String.pipe(Schema.minLength(1)),
});
export const MicrophoneEventV1Schema = Schema.Struct({
  protocolVersion: ProtocolVersion,
  turnId: TurnId,
  phase: Schema.Literal("started", "ended", "error"),
  streamId: Schema.String.pipe(Schema.minLength(1)),
  trackId: Schema.String.pipe(Schema.minLength(1)),
});
export const FrequencySignatureSchema = Schema.Tuple(
  Schema.Number,
  Schema.Number,
  Schema.Number,
).pipe(
  Schema.filter((values) =>
    values.every((value) => [440, 554, 659, 784, 880, 988].includes(value)),
  ),
);
export type SessionState =
  | { readonly _tag: "starting"; readonly sessionId: SessionId }
  | {
      readonly _tag: "awaitingQuestion";
      readonly sessionId: SessionId;
      readonly nextTurn: number;
      readonly completedTurns: number;
    }
  | {
      readonly _tag: "questionReady";
      readonly sessionId: SessionId;
      readonly turn: QuestionTurn;
    }
  | {
      readonly _tag: "answering";
      readonly sessionId: SessionId;
      readonly turn: AnsweringTurn;
    }
  | {
      readonly _tag: "awaitingResult";
      readonly sessionId: SessionId;
      readonly turn: AnsweringTurn;
    }
  | {
      readonly _tag: "finished";
      readonly sessionId: SessionId;
      readonly reportId: ArtifactId;
    }
  | {
      readonly _tag: "failed";
      readonly sessionId: SessionId;
      readonly failure: FailureSummary;
    };

export interface FailureSummary {
  readonly tag: string;
  readonly message: string;
}
export interface PageObservation {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly screenshot: Artifact;
}
export interface AnswerReceipt {
  readonly turnId: TurnId;
  readonly audio: AudioArtifact;
}
export interface SubmissionResult {
  readonly turnId: TurnId;
  readonly status: string;
  readonly upload: AudioArtifact;
  readonly oracle: OracleResult;
}
export interface OracleResult {
  readonly pass: boolean;
  readonly expected: readonly number[];
  readonly observed: readonly number[];
  readonly durationMs: number;
  readonly marginDb: readonly number[];
  readonly crossTurnMatch: boolean;
}
export interface SessionReport {
  readonly protocolVersion: 1;
  readonly sessionId: SessionId;
  readonly status: "finished" | "failed";
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly events: readonly TimelineEvent[];
  readonly artifacts: readonly Artifact[];
  readonly turns: readonly SubmissionResult[];
  readonly diagnostics: {
    readonly console: readonly string[];
    readonly networkFailures: readonly string[];
  };
  readonly failure?: FailureSummary;
}

export const OracleResultSchema = Schema.Struct({
  pass: Schema.Boolean,
  expected: Schema.Array(Schema.Number),
  observed: Schema.Array(Schema.Number),
  durationMs: Schema.Number,
  marginDb: Schema.Array(Schema.Number),
  crossTurnMatch: Schema.Boolean,
});
export const SubmissionResultSchema = Schema.Struct({
  turnId: TurnId,
  status: Schema.String,
  upload: AudioArtifactSchema,
  oracle: OracleResultSchema,
});
export const PageObservationSchema = Schema.Struct({
  url: Schema.String,
  title: Schema.String,
  text: Schema.String,
  screenshot: ArtifactSchema,
});
export const SessionReportSchema = Schema.Struct({
  protocolVersion: ProtocolVersion,
  sessionId: SessionId,
  status: Schema.Literal("finished", "failed"),
  startedAt: Schema.String,
  finishedAt: Schema.String,
  events: Schema.Array(TimelineEventSchema),
  artifacts: Schema.Array(ArtifactSchema),
  turns: Schema.Array(SubmissionResultSchema),
  diagnostics: Schema.Struct({
    console: Schema.Array(Schema.String),
    networkFailures: Schema.Array(Schema.String),
  }),
  failure: Schema.optional(
    Schema.Struct({ tag: Schema.String, message: Schema.String }),
  ),
});

const errorFields = {
  message: Schema.String,
  exitCode: Schema.Number,
  context: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
};
export class InvalidInputError extends Schema.TaggedError<InvalidInputError>()(
  "InvalidInputError",
  errorFields,
) {}
export class DependencyUnavailableError extends Schema.TaggedError<DependencyUnavailableError>()(
  "DependencyUnavailableError",
  errorFields,
) {}
export class BrowserLaunchError extends Schema.TaggedError<BrowserLaunchError>()(
  "BrowserLaunchError",
  errorFields,
) {}
export class NavigationError extends Schema.TaggedError<NavigationError>()(
  "NavigationError",
  errorFields,
) {}
export class PageObservationError extends Schema.TaggedError<PageObservationError>()(
  "PageObservationError",
  errorFields,
) {}
export class ProtocolVersionError extends Schema.TaggedError<ProtocolVersionError>()(
  "ProtocolVersionError",
  errorFields,
) {}
export class ProtocolViolationError extends Schema.TaggedError<ProtocolViolationError>()(
  "ProtocolViolationError",
  errorFields,
) {}
export class TurnCorrelationError extends Schema.TaggedError<TurnCorrelationError>()(
  "TurnCorrelationError",
  errorFields,
) {}
export class QuestionCaptureError extends Schema.TaggedError<QuestionCaptureError>()(
  "QuestionCaptureError",
  errorFields,
) {}
export class QuestionPlaybackError extends Schema.TaggedError<QuestionPlaybackError>()(
  "QuestionPlaybackError",
  errorFields,
) {}
export class NoQueuedAudioError extends Schema.TaggedError<NoQueuedAudioError>()(
  "NoQueuedAudioError",
  errorFields,
) {}
export class AudioValidationError extends Schema.TaggedError<AudioValidationError>()(
  "AudioValidationError",
  errorFields,
) {}
export class AudioConversionError extends Schema.TaggedError<AudioConversionError>()(
  "AudioConversionError",
  errorFields,
) {}
export class AudioInjectionError extends Schema.TaggedError<AudioInjectionError>()(
  "AudioInjectionError",
  errorFields,
) {}
export class SubmissionError extends Schema.TaggedError<SubmissionError>()(
  "SubmissionError",
  errorFields,
) {}
export class AudioMismatchError extends Schema.TaggedError<AudioMismatchError>()(
  "AudioMismatchError",
  errorFields,
) {}
export class ArtifactStoreError extends Schema.TaggedError<ArtifactStoreError>()(
  "ArtifactStoreError",
  errorFields,
) {}
export class ReportWriteError extends Schema.TaggedError<ReportWriteError>()(
  "ReportWriteError",
  errorFields,
) {}
export class SynthesisError extends Schema.TaggedError<SynthesisError>()(
  "SynthesisError",
  errorFields,
) {}
export class TranscriptionError extends Schema.TaggedError<TranscriptionError>()(
  "TranscriptionError",
  errorFields,
) {}
export class UnknownFixtureAudioError extends Schema.TaggedError<UnknownFixtureAudioError>()(
  "UnknownFixtureAudioError",
  errorFields,
) {}
export class OperationTimeoutError extends Schema.TaggedError<OperationTimeoutError>()(
  "OperationTimeoutError",
  errorFields,
) {}
export class SessionClosedError extends Schema.TaggedError<SessionClosedError>()(
  "SessionClosedError",
  errorFields,
) {}
export class InterruptedError extends Schema.TaggedError<InterruptedError>()(
  "InterruptedError",
  errorFields,
) {}
export class PulseRouteError extends Schema.TaggedError<PulseRouteError>()(
  "PulseRouteError",
  errorFields,
) {}
export class PageActionError extends Schema.TaggedError<PageActionError>()(
  "PageActionError",
  errorFields,
) {}
export class LocatorNotFoundError extends Schema.TaggedError<LocatorNotFoundError>()(
  "LocatorNotFoundError",
  errorFields,
) {}
export class LocatorAmbiguousError extends Schema.TaggedError<LocatorAmbiguousError>()(
  "LocatorAmbiguousError",
  errorFields,
) {}
export class PageConditionError extends Schema.TaggedError<PageConditionError>()(
  "PageConditionError",
  errorFields,
) {}
export class OutputCaptureError extends Schema.TaggedError<OutputCaptureError>()(
  "OutputCaptureError",
  errorFields,
) {}
export class NoOutputAudioError extends Schema.TaggedError<NoOutputAudioError>()(
  "NoOutputAudioError",
  errorFields,
) {}
export class AudioClipLimitError extends Schema.TaggedError<AudioClipLimitError>()(
  "AudioClipLimitError",
  errorFields,
) {}
export class MicrophoneBusyError extends Schema.TaggedError<MicrophoneBusyError>()(
  "MicrophoneBusyError",
  errorFields,
) {}
export class MicrophonePlaybackError extends Schema.TaggedError<MicrophonePlaybackError>()(
  "MicrophonePlaybackError",
  errorFields,
) {}
export class SessionModeError extends Schema.TaggedError<SessionModeError>()(
  "SessionModeError",
  errorFields,
) {}
export type HarnessError =
  | InvalidInputError
  | DependencyUnavailableError
  | BrowserLaunchError
  | NavigationError
  | PageObservationError
  | ProtocolVersionError
  | ProtocolViolationError
  | TurnCorrelationError
  | QuestionCaptureError
  | QuestionPlaybackError
  | NoQueuedAudioError
  | AudioValidationError
  | AudioConversionError
  | AudioInjectionError
  | SubmissionError
  | AudioMismatchError
  | ArtifactStoreError
  | ReportWriteError
  | SynthesisError
  | TranscriptionError
  | UnknownFixtureAudioError
  | OperationTimeoutError
  | SessionClosedError
  | InterruptedError
  | PulseRouteError
  | PageActionError
  | LocatorNotFoundError
  | LocatorAmbiguousError
  | PageConditionError
  | OutputCaptureError
  | NoOutputAudioError
  | AudioClipLimitError
  | MicrophoneBusyError
  | MicrophonePlaybackError
  | SessionModeError;
export const isHarnessError = (value: unknown): value is HarnessError =>
  value instanceof Error &&
  typeof (value as { exitCode?: unknown }).exitCode === "number" &&
  typeof (value as { _tag?: unknown })._tag === "string";
export const errors = {
  invalid: (m: string, c = {}) =>
    new InvalidInputError({ message: m, exitCode: 2, context: c }),
  dependency: (m: string, c = {}) =>
    new DependencyUnavailableError({ message: m, exitCode: 3, context: c }),
  browser: (m: string, c = {}) =>
    new BrowserLaunchError({ message: m, exitCode: 5, context: c }),
  navigation: (m: string, c = {}) =>
    new NavigationError({ message: m, exitCode: 5, context: c }),
  observation: (m: string, c = {}) =>
    new PageObservationError({ message: m, exitCode: 5, context: c }),
  protocol: (m: string, c = {}) =>
    new ProtocolViolationError({ message: m, exitCode: 5, context: c }),
  version: (m: string, c = {}) =>
    new ProtocolVersionError({ message: m, exitCode: 5, context: c }),
  correlation: (m: string, c = {}) =>
    new TurnCorrelationError({ message: m, exitCode: 5, context: c }),
  question: (m: string, c = {}) =>
    new QuestionCaptureError({ message: m, exitCode: 6, context: c }),
  playback: (m: string, c = {}) =>
    new QuestionPlaybackError({ message: m, exitCode: 6, context: c }),
  audio: (m: string, c = {}) =>
    new AudioValidationError({ message: m, exitCode: 8, context: c }),
  conversion: (m: string, c = {}) =>
    new AudioConversionError({ message: m, exitCode: 8, context: c }),
  injection: (m: string, c = {}) =>
    new AudioInjectionError({ message: m, exitCode: 9, context: c }),
  noAudio: (m: string, c = {}) =>
    new NoQueuedAudioError({ message: m, exitCode: 7, context: c }),
  submission: (m: string, c = {}) =>
    new SubmissionError({ message: m, exitCode: 8, context: c }),
  mismatch: (m: string, c = {}) =>
    new AudioMismatchError({ message: m, exitCode: 8, context: c }),
  artifact: (m: string, c = {}) =>
    new ArtifactStoreError({ message: m, exitCode: 10, context: c }),
  report: (m: string, c = {}) =>
    new ReportWriteError({ message: m, exitCode: 10, context: c }),
  provider: (m: string, c = {}) =>
    new SynthesisError({ message: m, exitCode: 11, context: c }),
  transcription: (m: string, c = {}) =>
    new TranscriptionError({ message: m, exitCode: 11, context: c }),
  unknownFixture: (m: string, c = {}) =>
    new UnknownFixtureAudioError({ message: m, exitCode: 11, context: c }),
  timeout: (op: string, durationMs: number) =>
    new OperationTimeoutError({
      message: `${op} exceeded ${durationMs}ms`,
      exitCode: 12,
      context: { operation: op, durationMs },
    }),
  closed: (m = "session is closed") =>
    new SessionClosedError({ message: m, exitCode: 13, context: {} }),
  interrupted: (signal: "SIGINT" | "SIGTERM") =>
    new InterruptedError({
      message: `interrupted by ${signal}`,
      exitCode: signal === "SIGINT" ? 130 : 143,
      context: { signal },
    }),
  pulse: (m: string, c = {}) =>
    new PulseRouteError({ message: m, exitCode: 4, context: c }),
  action: (m: string, c = {}) =>
    new PageActionError({ message: m, exitCode: 6, context: c }),
  locatorMissing: (m: string, c = {}) =>
    new LocatorNotFoundError({ message: m, exitCode: 6, context: c }),
  locatorAmbiguous: (m: string, c = {}) =>
    new LocatorAmbiguousError({ message: m, exitCode: 6, context: c }),
  condition: (m: string, c = {}) =>
    new PageConditionError({ message: m, exitCode: 6, context: c }),
  output: (m: string, c = {}) =>
    new OutputCaptureError({ message: m, exitCode: 7, context: c }),
  noOutput: (m: string, c = {}) =>
    new NoOutputAudioError({ message: m, exitCode: 7, context: c }),
  clipLimit: (m: string, c = {}) =>
    new AudioClipLimitError({ message: m, exitCode: 7, context: c }),
  microphoneBusy: (m: string, c = {}) =>
    new MicrophoneBusyError({ message: m, exitCode: 9, context: c }),
  microphonePlayback: (m: string, c = {}) =>
    new MicrophonePlaybackError({ message: m, exitCode: 9, context: c }),
  mode: (m: string, c = {}) =>
    new SessionModeError({ message: m, exitCode: 13, context: c }),
};

export const asId = {
  session: (s: string) => s as SessionId,
  turn: (s: string) => s as TurnId,
  question: (s: string) => s as QuestionId,
  artifact: (s: string) => s as ArtifactId,
  operation: (s: string) => s as OperationId,
  sha: (s: string) => s as Sha256,
  path: (s: string) => s as AbsolutePath,
};
