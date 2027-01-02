import { Schema } from "effect";
import {
  AbsolutePath,
  ArtifactId,
  ArtifactSchema,
  AudioArtifactSchema,
  HttpUrl,
  OperationId,
  SessionId,
} from "../domain.js";

const nonEmpty = Schema.String.pipe(Schema.trimmed(), Schema.minLength(1));
const boundedInteger = (minimum: number, maximum: number) =>
  Schema.Number.pipe(Schema.int(), Schema.between(minimum, maximum));
export const TimeoutMs = boundedInteger(1, 120_000).pipe(
  Schema.brand("BlackboxTimeoutMs"),
);
export const PrerollMs = boundedInteger(0, 5_000).pipe(
  Schema.brand("BlackboxPrerollMs"),
);
export const ClipDurationMs = boundedInteger(1, 120_000).pipe(
  Schema.brand("BlackboxClipDurationMs"),
);

export const BlackboxPageLocatorEffectSchema = Schema.Union(
  Schema.Struct({
    by: Schema.Literal("role"),
    role: nonEmpty,
    name: Schema.optional(Schema.String),
  }),
  ...(["label", "text", "placeholder", "css"] as const).map((by) =>
    Schema.Struct({ by: Schema.Literal(by), value: nonEmpty }),
  ),
);
export type PageLocator = typeof BlackboxPageLocatorEffectSchema.Encoded;

export const BlackboxViewportEffectSchema = Schema.Struct({
  width: boundedInteger(1, 7680),
  height: boundedInteger(1, 4320),
});

export const BlackboxPageActionEffectSchema = Schema.Union(
  Schema.Struct({
    type: Schema.Literal("click"),
    locator: BlackboxPageLocatorEffectSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("fill"),
    locator: BlackboxPageLocatorEffectSchema,
    value: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("press"),
    locator: BlackboxPageLocatorEffectSchema,
    key: nonEmpty,
  }),
  Schema.Struct({
    type: Schema.Literal("selectOption"),
    locator: BlackboxPageLocatorEffectSchema,
    value: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("check"),
    locator: BlackboxPageLocatorEffectSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("uncheck"),
    locator: BlackboxPageLocatorEffectSchema,
  }),
  Schema.Struct({ type: Schema.Literal("navigate"), url: HttpUrl }),
  Schema.Struct({
    type: Schema.Literal("setViewport"),
    viewport: BlackboxViewportEffectSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("scroll"),
    deltaX: Schema.Number.pipe(Schema.finite()),
    deltaY: Schema.Number.pipe(Schema.finite()),
    locator: Schema.optional(BlackboxPageLocatorEffectSchema),
  }),
);
export type PageAction = typeof BlackboxPageActionEffectSchema.Encoded;

export const BlackboxPageConditionEffectSchema = Schema.Union(
  Schema.Struct({ type: Schema.Literal("url"), value: nonEmpty }),
  Schema.Struct({
    type: Schema.Literal(
      "visible",
      "hidden",
      "enabled",
      "disabled",
      "visibleInViewport",
      "actionable",
    ),
    locator: BlackboxPageLocatorEffectSchema,
  }),
  Schema.Struct({
    type: Schema.Literal("textPresent", "textAbsent"),
    value: nonEmpty,
  }),
  Schema.Struct({ type: Schema.Literal("networkIdle") }),
);
export type PageCondition = typeof BlackboxPageConditionEffectSchema.Encoded;

export const BlackboxStartSessionEffectSchema = Schema.Struct({
  url: HttpUrl,
  artifactRoot: AbsolutePath,
  listenEnabled: Schema.optional(Schema.Boolean),
  microphoneEnabled: Schema.optional(Schema.Boolean),
  audioBackend: Schema.optional(Schema.Literal("pulse", "browser")),
  browserTarget: Schema.optional(
    Schema.Struct({
      endpoint: nonEmpty,
      targetId: Schema.optional(nonEmpty),
    }),
  ),
  timeoutMs: Schema.optional(TimeoutMs),
  additionalMicrophoneOrigins: Schema.optional(Schema.Array(HttpUrl)),
  viewport: Schema.optional(BlackboxViewportEffectSchema),
});
export type StartSessionOptions =
  typeof BlackboxStartSessionEffectSchema.Encoded;
export type DecodedStartSessionOptions =
  typeof BlackboxStartSessionEffectSchema.Type;

export const BlackboxOutputWaitEffectSchema = Schema.Struct({
  timeoutMs: TimeoutMs,
  thresholdDb: Schema.Number.pipe(
    Schema.filter((value) => value >= -96 && value <= 0),
  ),
  prerollMs: boundedInteger(0, 2_000),
  trailingSilenceMs: boundedInteger(1, 5_000),
  maxClipMs: ClipDurationMs,
});
export const BlackboxOutputWaitInputEffectSchema = Schema.partial(
  BlackboxOutputWaitEffectSchema,
).pipe(
  Schema.extend(Schema.Struct({ fromNow: Schema.optional(Schema.Boolean) })),
);
export type OutputWaitOptions =
  typeof BlackboxOutputWaitInputEffectSchema.Encoded;

export const BlackboxRecordingEffectSchema = Schema.Struct({
  start: BlackboxPageLocatorEffectSchema,
  stop: BlackboxPageLocatorEffectSchema,
  ready: Schema.optional(BlackboxPageConditionEffectSchema),
  postrollMs: Schema.optional(boundedInteger(0, 2000)),
});

export const BlackboxMicrophoneInputEffectSchema = Schema.Struct({
  path: Schema.optional(AbsolutePath),
  artifactId: Schema.optional(ArtifactId),
  recording: Schema.optional(BlackboxRecordingEffectSchema),
  prerollMs: Schema.optional(PrerollMs),
  timeoutMs: Schema.optional(TimeoutMs),
}).pipe(
  Schema.filter((value) => Boolean(value.path) !== Boolean(value.artifactId), {
    message: () => "provide exactly one of path or artifactId",
  }),
);
export type MicrophoneInput =
  typeof BlackboxMicrophoneInputEffectSchema.Encoded;

export const BlackboxLifecycleEffectSchema = Schema.Union(
  ...(["starting", "running", "finishing", "finished"] as const).map((_tag) =>
    Schema.Struct({ _tag: Schema.Literal(_tag) }),
  ),
  Schema.Struct({ _tag: Schema.Literal("failed"), message: Schema.String }),
);
export const BlackboxOperationStateEffectSchema = Schema.Union(
  Schema.Struct({ _tag: Schema.Literal("idle") }),
  Schema.Struct({ _tag: Schema.Literal("active"), operationId: OperationId }),
);

const isoTimestamp = Schema.String.pipe(
  Schema.filter((value) => !Number.isNaN(Date.parse(value))),
);
export const BlackboxProcessEvidenceEffectSchema = Schema.Struct({
  command: nonEmpty,
  args: Schema.Array(Schema.String),
  exitCode: Schema.NullOr(Schema.Number.pipe(Schema.int())),
  signal: Schema.NullOr(
    Schema.Literal(
      "SIGABRT",
      "SIGALRM",
      "SIGBUS",
      "SIGCHLD",
      "SIGCONT",
      "SIGFPE",
      "SIGHUP",
      "SIGILL",
      "SIGINT",
      "SIGIO",
      "SIGIOT",
      "SIGKILL",
      "SIGPIPE",
      "SIGPOLL",
      "SIGPROF",
      "SIGPWR",
      "SIGQUIT",
      "SIGSEGV",
      "SIGSTKFLT",
      "SIGSTOP",
      "SIGSYS",
      "SIGTERM",
      "SIGTRAP",
      "SIGTSTP",
      "SIGTTIN",
      "SIGTTOU",
      "SIGURG",
      "SIGUSR1",
      "SIGUSR2",
      "SIGVTALRM",
      "SIGWINCH",
      "SIGXCPU",
      "SIGXFSZ",
      "SIGBREAK",
    ),
  ),
  stderr: Schema.String,
  startedAt: isoTimestamp,
  endedAt: isoTimestamp,
});
export const BlackboxPulseRoutesEffectSchema = Schema.Struct({
  backend: Schema.optional(Schema.Literal("browser")),
  outputSink: nonEmpty,
  microphoneSink: nonEmpty,
  moduleIds: Schema.Array(
    Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
  ),
});
export const BlackboxEventTagEffectSchema = Schema.Literal(
  "session.started",
  "pulse.routesCreated",
  "output.captureStarted",
  "browser.ready",
  "page.observed",
  "page.actionStarted",
  "page.actionCompleted",
  "page.conditionSatisfied",
  "output.activityStarted",
  "output.activityEnded",
  "output.clipCaptured",
  "microphone.playbackStarted",
  "microphone.playbackEnded",
  "diagnostic.browserConsole",
  "diagnostic.pageError",
  "diagnostic.requestFailed",
  "session.finished",
  "session.failed",
);
export type BlackboxEventTag = typeof BlackboxEventTagEffectSchema.Type;
export const BlackboxEventEffectSchema = Schema.Struct({
  version: Schema.Literal(1),
  tag: BlackboxEventTagEffectSchema,
  sessionId: SessionId,
  operationId: Schema.optional(OperationId),
  sequence: Schema.Number.pipe(Schema.int(), Schema.positive()),
  timestampMs: Schema.Number.pipe(Schema.nonNegative()),
  detail: Schema.optional(
    Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  ),
});
export type BlackboxEvent = typeof BlackboxEventEffectSchema.Type;
export const BlackboxReportEffectSchema = Schema.Struct({
  version: Schema.Literal(1),
  mode: Schema.Literal("blackbox"),
  sessionId: SessionId,
  status: Schema.Literal("finished", "failed"),
  startedAt: isoTimestamp,
  finishedAt: isoTimestamp,
  events: Schema.Array(BlackboxEventEffectSchema),
  artifacts: Schema.Array(ArtifactSchema),
  diagnostics: Schema.Struct({
    console: Schema.Array(Schema.String),
    pageErrors: Schema.Array(Schema.String),
    networkFailures: Schema.Array(Schema.String),
  }),
  routes: BlackboxPulseRoutesEffectSchema,
});
export type BlackboxReport = typeof BlackboxReportEffectSchema.Type;
export const BlackboxObservationEffectSchema = Schema.Struct({
  url: HttpUrl,
  title: Schema.String,
  visibleText: Schema.String,
  ariaSnapshot: Schema.String,
  interactiveElements: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      name: Schema.String,
      locator: Schema.optional(BlackboxPageLocatorEffectSchema),
      disabled: Schema.Boolean,
      present: Schema.Boolean,
      visibleInViewport: Schema.Boolean,
      enabled: Schema.Boolean,
      actionable: Schema.Boolean,
    }),
  ),
  screenshot: ArtifactSchema,
});
export const BlackboxActionReceiptEffectSchema = Schema.Struct({
  operationId: OperationId,
  action: BlackboxPageActionEffectSchema,
  startedAt: isoTimestamp,
  endedAt: isoTimestamp,
});
export const BlackboxPlaybackReceiptEffectSchema = Schema.Struct({
  operationId: OperationId,
  audio: AudioArtifactSchema,
  startedAt: isoTimestamp,
  endedAt: isoTimestamp,
  durationMs: Schema.Number.pipe(Schema.between(0.001, 120_000)),
});
export const BlackboxSessionStartedEffectSchema = Schema.Struct({
  sessionId: SessionId,
});
export const BlackboxAudioArtifactEffectSchema = AudioArtifactSchema;

export function decodeBlackboxExternal<A, I>(
  schema: Schema.Schema<A, I>,
  input: unknown,
): A {
  return Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(input);
}
