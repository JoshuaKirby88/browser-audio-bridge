import { Cause, Context, Effect, Exit, Layer, Option, Scope } from "effect";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ArtifactStore } from "../artifacts/store.js";
import type { SensitiveDataRedactor } from "../artifacts/redactor.js";
import {
  asId,
  errors,
  isHarnessError,
  type Artifact,
  type AudioArtifact,
  type HarnessError,
  type SessionId,
} from "../domain.js";
import type { PulseRoutes } from "./pulse/router.js";
import type { RenderedOutputRecorder } from "./output-capture/capture.js";
import type { SessionMicrophonePlayback } from "./microphone/playback.js";
import type { BlackboxBrowser } from "./browser/controller.js";
import {
  BlackboxArtifactFactory,
  BlackboxAudioCodec,
  BlackboxRedactorFactory,
  BlackboxReportBuilder,
  BlackboxRuntimeLive,
  type BlackboxRuntimeServices,
} from "./runtime.js";
import { BlackboxDependencyPreflight } from "./preflight.js";
import { PulseAudioRouter } from "./pulse/router.js";
import { RenderedOutputCapture } from "./output-capture/capture.js";
import { MicrophonePlayback } from "./microphone/playback.js";
import { BlackboxBrowserController } from "./browser/controller.js";
import {
  BlackboxOutputWaitEffectSchema,
  BlackboxStartSessionEffectSchema,
  decodeBlackboxExternal,
  type BlackboxEvent,
  type BlackboxEventTag,
  type BlackboxReport,
  type MicrophoneInput,
  type OutputWaitOptions,
  type PageAction,
  type PageCondition,
  type StartSessionOptions,
  type DecodedStartSessionOptions,
} from "./types.js";

export interface GenericPageObservation {
  url: string;
  title: string;
  visibleText: string;
  ariaSnapshot: string;
  interactiveElements: readonly {
    role: string;
    name: string;
    disabled: boolean;
  }[];
  screenshot: Artifact;
}
export interface ActionReceipt {
  operationId: string;
  action: PageAction;
  startedAt: string;
  endedAt: string;
}
export interface PlaybackReceipt {
  operationId: string;
  audio: AudioArtifact;
  startedAt: string;
  endedAt: string;
  durationMs: number;
}

type SessionLifecycle =
  | { readonly _tag: "starting" }
  | { readonly _tag: "running" }
  | { readonly _tag: "finishing" }
  | { readonly _tag: "finished" }
  | { readonly _tag: "failed"; readonly message: string };
type OperationState =
  | { readonly _tag: "idle" }
  | { readonly _tag: "active"; readonly operationId: string };

const activeResourceFinalizers = new Set<
  (reason: HarnessError) => Promise<void>
>();
export async function cancelAllBlackboxResources(
  reason: HarnessError,
): Promise<void> {
  const results = await Promise.allSettled(
    [...activeResourceFinalizers].map((finalize) => finalize(reason)),
  );
  const failures = results
    .filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    )
    .map((result) => structuredCause(result.reason));
  if (failures.length)
    throw errors.pulse("black-box resource cancellation failed", {
      suppressed: failures,
    });
}

export class BrowserAudioSession {
  readonly startedAt = new Date().toISOString();
  readonly events: BlackboxEvent[] = [];
  private sequence = 0;
  private lifecycle: SessionLifecycle = { _tag: "starting" };
  private actionState: OperationState = { _tag: "idle" };
  private outputState: OperationState = { _tag: "idle" };
  private microphoneState: OperationState = { _tag: "idle" };
  private cancellation: Promise<void> | undefined;
  private readonly resourceFinalizer = (reason: HarnessError) =>
    this.cancel(reason);
  private operation = 0;
  private lastTimestamp = 0;
  private constructor(
    readonly id: SessionId,
    private readonly store: ArtifactStore,
    private readonly routes: PulseRoutes,
    private readonly recorder: RenderedOutputRecorder,
    private readonly microphone: SessionMicrophonePlayback,
    private readonly controlledBrowser: BlackboxBrowser,
    private readonly defaultTimeout: number,
    private readonly redactor: SensitiveDataRedactor,
    private readonly codec: BlackboxRuntimeServices["codec"],
    private readonly reports: BlackboxRuntimeServices["reports"],
  ) {}
  static async start(
    raw: unknown,
    services: BlackboxRuntimeServices,
  ): Promise<BrowserAudioSession> {
    let input: DecodedStartSessionOptions;
    try {
      const decoded = decodeBlackboxExternal(
        BlackboxStartSessionEffectSchema,
        raw,
      );
      input = {
        url: decoded.url,
        artifactRoot: decoded.artifactRoot,
        ...(decoded.timeoutMs !== undefined
          ? { timeoutMs: decoded.timeoutMs }
          : {}),
        ...(decoded.additionalMicrophoneOrigins
          ? {
              additionalMicrophoneOrigins: [
                ...decoded.additionalMicrophoneOrigins,
              ],
            }
          : {}),
      };
    } catch (cause) {
      throw errors.invalid("invalid black-box session options", {
        cause: String(cause),
      });
    }
    return this.startDecoded(input, services);
  }
  static async startDecoded(
    input: DecodedStartSessionOptions,
    services: BlackboxRuntimeServices,
    onStarting?: (cancel: (reason: unknown) => Promise<void>) => void,
  ): Promise<BrowserAudioSession> {
    await services.preflight.check();
    const id = asId.session(`session-${randomUUID()}`),
      store = services.artifacts.create(resolve(input.artifactRoot), id);
    let routes: PulseRoutes | undefined,
      recorder: RenderedOutputRecorder | undefined,
      browser: BlackboxBrowser | undefined,
      session: BrowserAudioSession | undefined;
    let cancellationReason: HarnessError | undefined;
    let cleanupPromise: Promise<void> | undefined;
    let startupFinished!: () => void;
    const startupDone = new Promise<void>((resolveDone) => {
      startupFinished = resolveDone;
    });
    const cleanup = () => {
      cleanupPromise ??= (async () => {
        const suppressed: unknown[] = [];
        await browser?.close().catch((error) => suppressed.push(error));
        await recorder?.close().catch((error) => suppressed.push(error));
        await routes?.release().catch((error) => suppressed.push(error));
        if (suppressed.length)
          throw errors.pulse("startup teardown failed", {
            suppressed: suppressed.map(structuredCause),
          });
      })();
      return cleanupPromise;
    };
    const startupFinalizer = async (reason: HarnessError) => {
      cancellationReason ??= reason;
      let firstFailure: unknown;
      await cleanup().catch((cause) => {
        firstFailure = cause;
      });
      await startupDone;
      cleanupPromise = undefined;
      try {
        await cleanup();
      } catch (cause) {
        attachSuppressed(cause, firstFailure ? [firstFailure] : []);
        throw cause;
      }
    };
    const checkCancellation = () => {
      if (cancellationReason) throw cancellationReason;
    };
    activeResourceFinalizers.add(startupFinalizer);
    onStarting?.((reason) =>
      startupFinalizer(asHarnessError(reason, () => errors.closed())),
    );
    try {
      await store.initialize();
      checkCancellation();
      routes = await services.pulse.createSessionRoutes(id);
      checkCancellation();
      recorder = services.output.create(
        routes.outputMonitor,
        `${store.sessionDir}/.speaker.raw`,
      );
      await recorder.start();
      checkCancellation();
      const target = new URL(input.url),
        origins = [
          target.origin,
          ...(input.additionalMicrophoneOrigins ?? []).map(
            (x) => new URL(x).origin,
          ),
        ];
      browser = await services.browser.launch(routes, [...new Set(origins)]);
      checkCancellation();
      const createdSession = new BrowserAudioSession(
        id,
        store,
        routes,
        recorder,
        services.microphone.create(routes.microphoneSink),
        browser,
        input.timeoutMs ?? 30_000,
        services.redactors.create(),
        services.codec,
        services.reports,
      );
      session = createdSession;
      browser.setDiagnosticSink((tag, message) =>
        createdSession.emit(tag as BlackboxEventTag, undefined, { message }),
      );
      createdSession.emit("session.started", undefined, {
        url: createdSession.redactor.redactUrl(input.url),
        mode: "blackbox",
      });
      createdSession.emit("pulse.routesCreated", undefined, {
        outputSink: routes.outputSink,
        outputMonitor: routes.outputMonitor,
        microphoneSink: routes.microphoneSink,
        microphoneSource: routes.microphoneSource,
        moduleIds: routes.moduleIds,
      });
      createdSession.emit("output.captureStarted", undefined, {
        source: routes.outputMonitor,
      });
      createdSession.emit("browser.ready", undefined, {
        microphoneOrigins: [...new Set(origins)],
        mutedDefaultArgumentRemoved: true,
      });
      createdSession.lifecycle = { _tag: "running" };
      activeResourceFinalizers.add(createdSession.resourceFinalizer);
      try {
        await browser.page.goto(input.url, {
          waitUntil: "domcontentloaded",
          timeout: createdSession.defaultTimeout,
        });
      } catch (cause) {
        throw errors.navigation("navigation failed", {
          url: input.url,
          cause: String(cause),
        });
      }
      checkCancellation();
      return createdSession;
    } catch (cause) {
      const suppressed: unknown[] = [];
      if (session) {
        await session.cancel(cause).catch((error) => suppressed.push(error));
      } else {
        await persistStartupFailure({
          id,
          store,
          redactor: services.redactors.create(),
          cause,
          ...(routes ? { routes } : {}),
        }).catch((error) => suppressed.push(error));
        cleanupPromise = undefined;
        await cleanup().catch((error) => suppressed.push(error));
      }
      attachSuppressed(cause, suppressed);
      throw cause;
    } finally {
      activeResourceFinalizers.delete(startupFinalizer);
      startupFinished();
    }
  }
  private op() {
    return asId.operation(`op-${++this.operation}-${randomUUID()}`);
  }
  private emit(
    tag: BlackboxEventTag,
    operationId?: import("../domain.js").OperationId,
    detail?: Record<string, unknown>,
  ) {
    const timestampMs = Math.max(performance.now(), this.lastTimestamp + 0.001);
    this.lastTimestamp = timestampMs;
    this.events.push({
      version: 1,
      tag,
      sessionId: this.id,
      ...(operationId ? { operationId } : {}),
      sequence: ++this.sequence,
      timestampMs,
      ...(detail ? { detail } : {}),
    });
  }
  private ensure() {
    if (this.lifecycle._tag !== "running") throw errors.closed();
  }
  observe(): Effect.Effect<GenericPageObservation, HarnessError> {
    return Effect.tryPromise({
      try: async () => {
        this.ensure();
        const operationId = this.op();
        try {
          const p = this.controlledBrowser.page,
            bytes = await p.screenshot({ type: "png" }),
            screenshot = await this.store.put(
              "screenshot",
              bytes,
              "image/png",
              undefined,
              { role: `observation-${operationId}` },
            );
          const interactiveElements = await p
            .locator("button, a[href], input, select, textarea, [role]")
            .evaluateAll((nodes) =>
              nodes.slice(0, 200).map((el) => ({
                role: el.getAttribute("role") || el.tagName.toLowerCase(),
                name:
                  el.getAttribute("aria-label") ||
                  (el as HTMLElement).innerText ||
                  (el as HTMLInputElement).value ||
                  "",
                disabled:
                  (el as HTMLButtonElement).disabled ||
                  el.getAttribute("aria-disabled") === "true",
              })),
            );
          const observation = {
            url: this.redactor.redactUrl(p.url()),
            title: await p.title(),
            visibleText: (await p.locator("body").innerText()).slice(0, 50_000),
            ariaSnapshot: (await p.locator("body").ariaSnapshot()).slice(
              0,
              50_000,
            ),
            interactiveElements,
            screenshot,
          };
          this.emit("page.observed", operationId, {
            url: observation.url,
            title: observation.title,
            screenshot: evidence(screenshot),
          });
          return observation;
        } catch (cause) {
          throw errors.observation("page observation failed", {
            cause: String(cause),
          });
        }
      },
      catch: (cause) =>
        asHarnessError(cause, () =>
          errors.observation("page observation failed", {
            cause: String(cause),
          }),
        ),
    }).pipe(
      Effect.tapError((error) => Effect.promise(() => this.cancel(error))),
    );
  }
  act(raw: PageAction): Effect.Effect<ActionReceipt, HarnessError> {
    return Effect.tryPromise({
      try: async () => {
        this.ensure();
        const action = raw;
        const operationId = this.op(),
          startedAt = new Date().toISOString();
        if (this.actionState._tag === "active")
          throw errors.action("a page action is already active", {
            operationId: this.actionState.operationId,
          });
        this.actionState = { _tag: "active", operationId };
        try {
          const evidenceAction = redactPageAction(this.redactor, action);
          this.emit("page.actionStarted", operationId, {
            action: evidenceAction,
          });
          await this.controlledBrowser.act(action, this.defaultTimeout);
          const endedAt = new Date().toISOString();
          this.emit("page.actionCompleted", operationId, {
            action: evidenceAction,
          });
          return {
            operationId,
            action: evidenceAction as PageAction,
            startedAt,
            endedAt,
          };
        } finally {
          if (
            this.actionState._tag === "active" &&
            this.actionState.operationId === operationId
          )
            this.actionState = { _tag: "idle" };
        }
      },
      catch: (cause) =>
        asHarnessError(cause, () =>
          errors.action("page action failed", { cause: String(cause) }),
        ),
    }).pipe(
      Effect.tapError((error) => Effect.promise(() => this.cancel(error))),
    );
  }
  waitForPage(
    raw: PageCondition,
    options: { timeoutMs?: number } = {},
  ): Effect.Effect<GenericPageObservation, HarnessError> {
    return Effect.tryPromise({
      try: async () => {
        this.ensure();
        const condition = raw;
        const operationId = this.op();
        await this.controlledBrowser.wait(
          condition,
          options.timeoutMs ?? this.defaultTimeout,
        );
        this.emit("page.conditionSatisfied", operationId, {
          condition:
            condition.type === "url"
              ? {
                  ...condition,
                  value: this.redactor.redactUrl(condition.value),
                }
              : condition,
        });
        return await runBlackboxEffect(this.observe());
      },
      catch: (cause) =>
        asHarnessError(cause, () =>
          errors.condition("page condition failed", {
            cause: String(cause),
          }),
        ),
    }).pipe(
      Effect.tapError((error) => Effect.promise(() => this.cancel(error))),
    );
  }
  captureNextOutput(
    raw: OutputWaitOptions = {},
  ): Effect.Effect<AudioArtifact, HarnessError> {
    return Effect.tryPromise({
      try: async () => {
        this.ensure();
        const options = {
            timeoutMs: 30_000,
            thresholdDb: -40,
            prerollMs: 250,
            trailingSilenceMs: 500,
            maxClipMs: 30_000,
            ...(raw ?? {}),
          } as typeof BlackboxOutputWaitEffectSchema.Type,
          operationId = this.op();
        if (this.outputState._tag === "active")
          throw errors.output("an output capture wait is already active", {
            operationId: this.outputState.operationId,
          });
        this.outputState = { _tag: "active", operationId };
        try {
          const region = await this.recorder.capture(options);
          this.emit("output.activityStarted", operationId, {
            offsetMs: region.startMs,
            thresholdDb: region.thresholdDb,
          });
          this.emit("output.activityEnded", operationId, {
            offsetMs: region.endMs,
          });
          const artifact = await this.store.putAudio(region.wav, undefined, {
            role: `rendered-output-${operationId}`,
            operationId,
            startMs: region.startMs,
            endMs: region.endMs,
            durationMs: region.durationMs,
          });
          this.emit(
            "output.clipCaptured",
            operationId,
            evidence(artifact, {
              startMs: region.startMs,
              endMs: region.endMs,
              durationMs: region.durationMs,
            }),
          );
          return artifact;
        } finally {
          if (
            this.outputState._tag === "active" &&
            this.outputState.operationId === operationId
          )
            this.outputState = { _tag: "idle" };
        }
      },
      catch: (cause) =>
        asHarnessError(cause, () =>
          errors.output("speaker capture failed", { cause: String(cause) }),
        ),
    }).pipe(
      Effect.tapError((error) => Effect.promise(() => this.cancel(error))),
    );
  }
  playMicrophone(
    raw: MicrophoneInput,
  ): Effect.Effect<PlaybackReceipt, HarnessError> {
    return Effect.tryPromise({
      try: async () => {
        this.ensure();
        const input = {
          prerollMs: 250,
          timeoutMs: 60_000,
          ...raw,
        } as Required<Pick<MicrophoneInput, "prerollMs" | "timeoutMs">> &
          MicrophoneInput;
        const operationId = this.op();
        if (this.microphoneState._tag === "active")
          throw errors.microphoneBusy("microphone playback is already active", {
            operationId: this.microphoneState.operationId,
          });
        this.microphoneState = { _tag: "active", operationId };
        try {
          let bytes: Buffer;
          if (input.path) bytes = await readFile(resolve(input.path));
          else {
            const artifact = this.store.artifacts.find(
              (a) => a.id === input.artifactId,
            );
            if (!artifact)
              throw errors.invalid("unknown session artifact", {
                artifactId: input.artifactId,
              });
            bytes = await this.store.read(artifact);
          }
          const normalized = await this.codec.normalize(bytes),
            artifact = await this.store.putAudio(normalized, undefined, {
              role: `microphone-input-${operationId}`,
              operationId,
            });
          const played = await this.microphone.play(
            artifact.path,
            artifact.sha256,
            this.codec.durationMs(normalized),
            { prerollMs: input.prerollMs!, timeoutMs: input.timeoutMs! },
            (startedAt) =>
              this.emit(
                "microphone.playbackStarted",
                operationId,
                evidence(artifact, {
                  sink: this.routes.microphoneSink,
                  startedAt,
                }),
              ),
          );
          this.emit(
            "microphone.playbackEnded",
            operationId,
            evidence(artifact, {
              durationMs: played.durationMs,
              startedAt: played.startedAt,
              endedAt: played.endedAt,
              process: played.process,
            }),
          );
          return {
            operationId,
            audio: artifact,
            startedAt: played.startedAt,
            endedAt: played.endedAt,
            durationMs: played.durationMs,
          };
        } finally {
          if (
            this.microphoneState._tag === "active" &&
            this.microphoneState.operationId === operationId
          )
            this.microphoneState = { _tag: "idle" };
        }
      },
      catch: (cause) =>
        asHarnessError(cause, () =>
          errors.microphonePlayback("microphone playback failed", {
            cause: String(cause),
          }),
        ),
    }).pipe(
      Effect.tapError((error) => Effect.promise(() => this.cancel(error))),
    );
  }
  finish(): Effect.Effect<BlackboxReport, HarnessError> {
    return Effect.tryPromise({
      try: async () => {
        this.ensure();
        this.lifecycle = { _tag: "finishing" };
        try {
          await this.closeResources();
          this.emit("session.finished");
          const report = this.report("finished");
          await this.store.put(
            "json",
            Buffer.from(JSON.stringify(report, null, 2)),
            "application/json",
            undefined,
            { role: "session-report" },
          );
          this.lifecycle = { _tag: "finished" };
          activeResourceFinalizers.delete(this.resourceFinalizer);
          return report;
        } catch (cause) {
          this.emit("session.failed", undefined, {
            error: cause instanceof Error ? cause.name : "Error",
            message: this.redactor.redactText(
              cause instanceof Error ? cause.message : String(cause),
            ),
          });
          this.lifecycle = { _tag: "failed", message: String(cause) };
          activeResourceFinalizers.delete(this.resourceFinalizer);
          await this.store
            .put(
              "json",
              Buffer.from(JSON.stringify(this.report("failed"), null, 2)),
              "application/json",
              undefined,
              { role: "failed-report" },
            )
            .catch(() => undefined);
          throw cause;
        }
      },
      catch: (cause) =>
        asHarnessError(cause, () =>
          errors.report("session finish failed", { cause: String(cause) }),
        ),
    });
  }
  async cancel(reason: unknown = errors.closed()): Promise<void> {
    if (this.lifecycle._tag === "finished" || this.lifecycle._tag === "failed")
      return this.cancellation;
    this.cancellation ??= this.cancelOnce(reason);
    return this.cancellation;
  }
  private async cancelOnce(reason: unknown): Promise<void> {
    const suppressed: unknown[] = [];
    await this.closeResources().catch((error) => suppressed.push(error));
    this.emit("session.failed", undefined, {
      error: reason instanceof Error ? reason.name : "Error",
      message: this.redactor.redactText(
        reason instanceof Error ? reason.message : String(reason),
      ),
      ...(suppressed.length
        ? {
            suppressed: suppressed.map((cause) => {
              const value = structuredCause(cause);
              return {
                ...value,
                message: this.redactor.redactText(value.message),
              };
            }),
          }
        : {}),
    });
    this.lifecycle = { _tag: "failed", message: String(reason) };
    activeResourceFinalizers.delete(this.resourceFinalizer);
    await this.store
      .put(
        "json",
        Buffer.from(JSON.stringify(this.report("failed"), null, 2)),
        "application/json",
        undefined,
        { role: "failed-report" },
      )
      .catch(() => undefined);
  }
  getArtifact(id: string): Artifact {
    const a = this.store.artifacts.find((x) => x.id === id);
    if (!a) throw errors.invalid("unknown session artifact", { id });
    return a;
  }
  private report(status: "finished" | "failed"): BlackboxReport {
    return this.reports.build({
      version: 1,
      mode: "blackbox",
      sessionId: this.id,
      status,
      startedAt: this.startedAt,
      finishedAt: new Date().toISOString(),
      events: [...this.events],
      artifacts: [...this.store.artifacts],
      diagnostics: this.controlledBrowser.diagnostics,
      routes: {
        outputSink: this.routes.outputSink,
        microphoneSink: this.routes.microphoneSink,
        moduleIds: this.routes.moduleIds,
      },
    });
  }
  private async closeResources() {
    const failures: unknown[] = [];
    await this.microphone.close().catch((e) => failures.push(e));
    await this.controlledBrowser.close().catch((e) => failures.push(e));
    await this.recorder.close().catch((e) => failures.push(e));
    await this.routes.release().catch((e) => failures.push(e));
    if (failures.length)
      throw errors.pulse("session teardown failed", {
        failures: failures.map(structuredCause),
      });
  }
}
export function redactPageAction(
  redactor: SensitiveDataRedactor,
  action: PageAction,
): Record<string, unknown> {
  if (action.type === "fill") return { ...action, value: "[REDACTED]" };
  if (action.type === "navigate")
    return { ...action, url: redactor.redactUrl(action.url) };
  return action;
}
function structuredCause(cause: unknown) {
  return cause instanceof Error
    ? {
        name: cause.name,
        message: cause.message,
        tag: (cause as { _tag?: string })._tag,
        exitCode: (cause as { exitCode?: number }).exitCode,
        context: (cause as { context?: Record<string, unknown> }).context,
      }
    : { name: "Error", message: String(cause) };
}
function attachSuppressed(cause: unknown, suppressed: readonly unknown[]) {
  if (!suppressed.length || !cause || typeof cause !== "object") return;
  const record = cause as { context?: Record<string, unknown> };
  if (record.context)
    record.context.suppressed = suppressed.map(structuredCause);
}
function evidence(a: Artifact, extra: Record<string, unknown> = {}) {
  return {
    artifactId: a.id,
    sha256: a.sha256,
    bytes: a.bytes,
    mimeType: a.mimeType,
    ...extra,
  };
}
async function persistStartupFailure(input: {
  id: SessionId;
  store: ArtifactStore;
  redactor: SensitiveDataRedactor;
  cause: unknown;
  routes?: PulseRoutes;
}) {
  const now = new Date().toISOString();
  const message = input.redactor.redactText(
    input.cause instanceof Error ? input.cause.message : String(input.cause),
  );
  const events: BlackboxEvent[] = [
    {
      version: 1,
      tag: "session.started",
      sessionId: input.id,
      sequence: 1,
      timestampMs: performance.now(),
      detail: { mode: "blackbox", phase: "starting" },
    },
    {
      version: 1,
      tag: "session.failed",
      sessionId: input.id,
      sequence: 2,
      timestampMs: performance.now() + 0.001,
      detail: {
        error: input.cause instanceof Error ? input.cause.name : "Error",
        message,
      },
    },
  ];
  const report: BlackboxReport = {
    version: 1,
    mode: "blackbox",
    sessionId: input.id,
    status: "failed",
    startedAt: now,
    finishedAt: new Date().toISOString(),
    events,
    artifacts: [...input.store.artifacts],
    diagnostics: { console: [], pageErrors: [], networkFailures: [] },
    routes: {
      outputSink: input.routes?.outputSink ?? "unavailable",
      microphoneSink: input.routes?.microphoneSink ?? "unavailable",
      moduleIds: input.routes?.moduleIds ?? [],
    },
  };
  await input.store.put(
    "json",
    Buffer.from(JSON.stringify(report, null, 2)),
    "application/json",
    undefined,
    { role: "failed-report" },
  );
}
export async function startBlackboxSession(
  options: unknown,
): Promise<BrowserAudioSession> {
  let decoded: DecodedStartSessionOptions;
  try {
    decoded = decodeBlackboxExternal(BlackboxStartSessionEffectSchema, options);
  } catch (cause) {
    throw errors.invalid("invalid black-box session options", {
      cause: String(cause),
    });
  }
  return startDecodedBlackboxSession(decoded);
}
export async function startDecodedBlackboxSession(
  options: DecodedStartSessionOptions,
  onStarting?: (cancel: (reason: unknown) => Promise<void>) => void,
): Promise<BrowserAudioSession> {
  return runBlackboxEffect(
    Effect.gen(function* () {
      const preflight = yield* BlackboxDependencyPreflight;
      const pulse = yield* PulseAudioRouter;
      const output = yield* RenderedOutputCapture;
      const microphone = yield* MicrophonePlayback;
      const browser = yield* BlackboxBrowserController;
      const artifacts = yield* BlackboxArtifactFactory;
      const codec = yield* BlackboxAudioCodec;
      const redactors = yield* BlackboxRedactorFactory;
      const reports = yield* BlackboxReportBuilder;
      return yield* Effect.tryPromise({
        try: () =>
          BrowserAudioSession.startDecoded(
            options,
            {
              preflight,
              pulse,
              output,
              microphone,
              browser,
              artifacts,
              codec,
              redactors,
              reports,
            },
            onStarting,
          ),
        catch: (cause) =>
          asHarnessError(cause, () =>
            errors.browser("black-box session startup failed", {
              cause: String(cause),
            }),
          ),
      });
    }).pipe(Effect.provide(BlackboxRuntimeLive)),
  );
}
export function runBlackboxEffect<A>(
  effect: Effect.Effect<A, HarnessError>,
): Promise<A> {
  return Effect.runPromiseExit(effect).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    const failure = Cause.failureOption(exit.cause);
    if (Option.isSome(failure)) throw failure.value;
    throw Cause.squash(exit.cause);
  });
}
export class BrowserAudioHarness extends Context.Tag("BrowserAudioHarness")<
  BrowserAudioHarness,
  {
    start: (
      options: StartSessionOptions,
    ) => Effect.Effect<BrowserAudioSession, HarnessError, Scope.Scope>;
  }
>() {}
export const BrowserAudioHarnessLive = Layer.effect(
  BrowserAudioHarness,
  Effect.gen(function* () {
    const preflight = yield* BlackboxDependencyPreflight;
    const pulse = yield* PulseAudioRouter;
    const output = yield* RenderedOutputCapture;
    const microphone = yield* MicrophonePlayback;
    const browser = yield* BlackboxBrowserController;
    const artifacts = yield* BlackboxArtifactFactory;
    const codec = yield* BlackboxAudioCodec;
    const redactors = yield* BlackboxRedactorFactory;
    const reports = yield* BlackboxReportBuilder;
    const services = {
      preflight,
      pulse,
      output,
      microphone,
      browser,
      artifacts,
      codec,
      redactors,
      reports,
    };
    return BrowserAudioHarness.of({
      start: (options) =>
        Effect.acquireRelease(
          Effect.tryPromise({
            try: () => BrowserAudioSession.start(options, services),
            catch: (cause) =>
              asHarnessError(cause, () =>
                errors.browser("black-box session startup failed", {
                  cause: String(cause),
                }),
              ),
          }),
          (session) => Effect.promise(() => session.cancel()),
        ),
    });
  }),
).pipe(Layer.provide(BlackboxRuntimeLive));

function asHarnessError(
  cause: unknown,
  fallback: () => HarnessError,
): HarnessError {
  return isHarnessError(cause) ? cause : fallback();
}
