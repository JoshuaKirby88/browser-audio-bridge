import { Cause, Context, Effect, Exit, Layer, Option, Scope } from "effect";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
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
import { AudioConnection } from "./audio-connection.js";
import type { BrowserMicrophone } from "./browser/virtual-microphone.js";
import { useBrowserAudio } from "./browser/portable.js";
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
import {
  MicrophonePlayback,
  validateMicrophoneDeadline,
} from "./microphone/playback.js";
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
  type PageLocator,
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
    locator?: PageLocator;
    disabled: boolean;
    present: boolean;
    visibleInViewport: boolean;
    enabled: boolean;
    actionable: boolean;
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

type SessionRoutes = Pick<
  PulseRoutes,
  | "outputSink"
  | "outputMonitor"
  | "microphoneSink"
  | "microphoneSource"
  | "moduleIds"
  | "release"
> & {
  backend?: "browser";
};
type SessionRecorder = Pick<RenderedOutputRecorder, "capture" | "close"> & {
  timeline?: RenderedOutputRecorder["timeline"];
  onLost?: (callback: (cause?: HarnessError) => void) => void;
  prepare?: (timeoutMs: number) => Promise<void>;
};
type SessionBrowser =
  | BlackboxBrowser
  | Pick<
      BlackboxBrowser,
      "diagnostics" | "setDiagnosticSink" | "isUsable" | "close"
    >;
type SessionMicrophone = {
  stream?: BrowserMicrophone["stream"];
  close(): Promise<void>;
  play(...args: Parameters<SessionMicrophonePlayback["play"]>): Promise<{
    startedAt: string;
    endedAt: string;
    durationMs: number;
    process?: Awaited<ReturnType<SessionMicrophonePlayback["play"]>>["process"];
  }>;
};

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
  private outputSettled: Promise<void> | undefined;
  private microphoneSettled: Promise<void> | undefined;
  private completion: Promise<BlackboxReport> | undefined;
  private recordingOperation: string | undefined;
  private microphoneState: OperationState = { _tag: "idle" };
  private cancellation: Promise<void> | undefined;
  private readonly resourceFinalizer = (reason: HarnessError) =>
    this.cancel(reason);
  private operation = 0;
  private lastTimestamp = 0;
  private constructor(
    readonly id: SessionId,
    private readonly store: ArtifactStore,
    private readonly routes: SessionRoutes,
    private readonly recorder: SessionRecorder,
    private readonly microphone: SessionMicrophone,
    private readonly browser: SessionBrowser,
    private readonly defaultTimeout: number,
    private readonly redactor: SensitiveDataRedactor,
    private readonly codec: BlackboxRuntimeServices["codec"],
    private readonly reports: BlackboxRuntimeServices["reports"],
    private readonly microphoneEnabled: boolean,
    private readonly listenEnabled: boolean,
  ) {}
  static async start(
    raw: unknown,
    services: BlackboxRuntimeServices,
  ): Promise<BrowserAudioSession> {
    return this.startDecoded(decodeStartSessionOptions(raw), services);
  }
  static async startDecoded(
    input: DecodedStartSessionOptions,
    services: BlackboxRuntimeServices,
    onStarting?: (cancel: (reason: unknown) => Promise<void>) => void,
  ): Promise<BrowserAudioSession> {
    if (
      input.browserTarget &&
      (input.audioBackend === "pulse" || input.viewport)
    )
      throw errors.invalid(
        "an existing tab uses browser audio and keeps its current viewport",
      );
    const portable =
      Boolean(input.browserTarget) || useBrowserAudio(input.audioBackend);
    if (!portable) await services.preflight.check();
    const id = asId.session(`session-${randomUUID()}`),
      store = services.artifacts.create(resolve(input.artifactRoot), id);
    let routes: SessionRoutes | undefined,
      recorder: SessionRecorder | undefined,
      browser: SessionBrowser | undefined,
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
      const target = new URL(input.url);
      const origins = [
        ...new Set([
          target.origin,
          ...(input.additionalMicrophoneOrigins ?? []).map(
            (url) => new URL(url).origin,
          ),
        ]),
      ];
      let microphone: SessionMicrophone;
      let codec = services.codec;
      if (portable) {
        const audio = input.browserTarget
          ? await (
              await import("./browser/attached.js")
            ).attachBrowserAudio(
              input.browserTarget,
              target,
              origins,
              input.microphoneEnabled,
            )
          : await (
              await import("./browser/portable.js")
            ).openPortableAudio(
              origins,
              input.microphoneEnabled,
              input.listenEnabled,
            );
        browser = audio.browser;
        recorder = audio.recorder;
        microphone = audio.microphone;
        codec = { ...codec, normalize: audio.normalize };
        routes = {
          backend: "browser",
          outputSink: "chromium-tab",
          outputMonitor: "chromium-tab",
          microphoneSink: "browser-test-microphone",
          microphoneSource: "browser-test-microphone",
          moduleIds: [],
          release: async () => {},
        };
      } else {
        routes = await services.pulse.createSessionRoutes(id);
        checkCancellation();
        const pulseRecorder = services.output.create(routes.outputMonitor);
        recorder = pulseRecorder;
        await pulseRecorder.start();
        checkCancellation();
        browser = await services.browser.launch(routes, origins);
        microphone = services.microphone.create(routes.microphoneSink);
      }
      checkCancellation();
      if (input.viewport && "page" in browser)
        await browser.page.setViewportSize(input.viewport);
      const createdSession = new BrowserAudioSession(
        id,
        store,
        routes,
        recorder,
        microphone,
        browser,
        input.timeoutMs ?? 30_000,
        services.redactors.create(),
        codec,
        services.reports,
        input.microphoneEnabled ?? true,
        input.listenEnabled ?? true,
      );
      session = createdSession;
      browser.setDiagnosticSink((tag, message) =>
        createdSession.emit(tag as BlackboxEventTag, undefined, { message }),
      );
      createdSession.emit("session.started", undefined, {
        url: createdSession.redactor.redactUrl(input.url),
        mode: "blackbox",
      });
      if (!portable)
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
        ...(input.browserTarget
          ? { attachedToExistingTab: true }
          : { mutedDefaultArgumentRemoved: true }),
      });
      createdSession.lifecycle = { _tag: "running" };
      activeResourceFinalizers.add(createdSession.resourceFinalizer);
      try {
        if ("page" in browser)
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
  private nextOperationId() {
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
  private ensureRunning() {
    if (this.lifecycle._tag !== "running") throw errors.closed();
  }
  get isClosed() {
    return this.lifecycle._tag !== "running";
  }
  private async recoverPageError(error: HarnessError) {
    if (!this.browser.isUsable()) await this.cancel(error);
  }
  private pageController(): BlackboxBrowser {
    if (!("page" in this.browser))
      throw errors.action("use your browser tools to control the attached tab");
    return this.browser;
  }
  observe(
    options: { includeUnavailable?: boolean | undefined } = {},
  ): Effect.Effect<GenericPageObservation, HarnessError> {
    return Effect.tryPromise({
      try: async () => {
        this.ensureRunning();
        const operationId = this.nextOperationId();
        try {
          const browser = this.pageController(),
            page = browser.page,
            bytes = await page.screenshot({ type: "png" }),
            screenshot = await this.store.put(
              "screenshot",
              bytes,
              "image/png",
              undefined,
              { role: `observation-${operationId}` },
            );
          const interactiveElements = await browser.interactiveElements(
            options.includeUnavailable,
          );
          const observation = {
            url: this.redactor.redactUrl(page.url()),
            title: await page.title(),
            visibleText: (await page.locator("body").innerText()).slice(
              0,
              50_000,
            ),
            ariaSnapshot: (await page.locator("body").ariaSnapshot()).slice(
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
      Effect.tapError((error) =>
        Effect.promise(() => this.recoverPageError(error)),
      ),
    );
  }
  act(raw: PageAction): Effect.Effect<ActionReceipt, HarnessError> {
    return this.pageAction(raw);
  }
  private pageAction(
    raw: PageAction,
    recordingOperation?: string,
  ): Effect.Effect<ActionReceipt, HarnessError> {
    return Effect.tryPromise({
      try: async () => {
        this.ensureRunning();
        if (
          this.recordingOperation &&
          this.recordingOperation !== recordingOperation
        )
          throw errors.action(
            "page actions are reserved for microphone recording",
            { operationId: this.recordingOperation },
          );
        const operationId = this.nextOperationId(),
          startedAt = new Date().toISOString();
        if (this.actionState._tag === "active")
          throw errors.action("a page action is already active", {
            operationId: this.actionState.operationId,
          });
        this.actionState = { _tag: "active", operationId };
        try {
          const evidenceAction = redactPageAction(this.redactor, raw);
          this.emit("page.actionStarted", operationId, {
            action: evidenceAction,
          });
          await this.pageController().act(raw, this.defaultTimeout);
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
      Effect.tapError((error) =>
        recordingOperation
          ? Effect.void
          : Effect.promise(() => this.recoverPageError(error)),
      ),
    );
  }
  waitForPage(
    raw: PageCondition,
    options: { timeoutMs?: number } = {},
  ): Effect.Effect<GenericPageObservation, HarnessError> {
    return Effect.tryPromise({
      try: async () => {
        this.ensureRunning();
        const operationId = this.nextOperationId();
        await this.pageController().wait(
          raw,
          options.timeoutMs ?? this.defaultTimeout,
        );
        this.emit("page.conditionSatisfied", operationId, {
          condition:
            raw.type === "url"
              ? {
                  ...raw,
                  value: this.redactor.redactUrl(raw.value),
                }
              : raw,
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
      Effect.tapError((error) =>
        Effect.promise(() => this.recoverPageError(error)),
      ),
    );
  }
  private connection: AudioConnection | undefined;

  async connectAudio(
    listen: boolean,
    live: boolean,
    onLost: (cause?: HarnessError) => void,
  ) {
    this.ensureRunning();
    this.recorder.onLost?.(onLost);
    if (listen) await this.recorder.prepare?.(this.defaultTimeout);
    this.ensureRunning();
    if (listen && !this.recorder.timeline)
      throw errors.output("audio timeline unavailable");
    this.connection = new AudioConnection(
      listen ? this.recorder.timeline : undefined,
      this.store,
      this.microphoneEnabled
        ? (input, signal, started) =>
            runBlackboxEffect(this.playMicrophone(input, signal, started))
        : undefined,
      this.microphoneEnabled
        ? this.microphone.stream?.bind(this.microphone)
        : undefined,
      live,
    );
    return this.connection.ready();
  }

  get audio() {
    this.ensureRunning();
    if (!this.connection)
      throw errors.invalid("use connect to open an audio connection first");
    return this.connection;
  }

  get preparesCapture(): boolean {
    return this.recorder.prepare !== undefined;
  }

  captureNextOutput(
    raw: OutputWaitOptions = {},
    captureOperationId?: import("../domain.js").OperationId,
    onReady?: () => void,
  ): Effect.Effect<AudioArtifact, HarnessError> {
    return Effect.tryPromise({
      try: async () => {
        this.ensureRunning();
        if (!this.listenEnabled) throw errors.invalid("tab listening disabled");
        const options = {
            timeoutMs: 30_000,
            thresholdDb: -40,
            prerollMs: 250,
            trailingSilenceMs: 500,
            maxClipMs: 30_000,
            ...(raw ?? {}),
          } as typeof BlackboxOutputWaitEffectSchema.Type,
          operationId = captureOperationId ?? this.nextOperationId();
        if (this.outputState._tag === "active")
          throw errors.output("an output capture wait is already active", {
            operationId: this.outputState.operationId,
          });
        this.outputState = { _tag: "active", operationId };
        let settleOutput!: () => void;
        this.outputSettled = new Promise<void>((resolve) => {
          settleOutput = resolve;
        });
        try {
          if (this.recorder.prepare)
            await this.recorder.prepare(options.timeoutMs);
          onReady?.();
          const region = await this.recorder.capture({
            ...options,
            fromNow: raw.fromNow === true,
          });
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
          settleOutput();
        }
      },
      catch: (cause) =>
        asHarnessError(cause, () =>
          errors.output("speaker capture failed", { cause: String(cause) }),
        ),
    }).pipe(
      Effect.tapError((error) =>
        this.lifecycle._tag !== "running" ||
        error._tag === "NoOutputAudioError" ||
        error._tag === "AudioClipLimitError" ||
        (error._tag === "OutputCaptureError" &&
          ("operationId" in error.context || error.context.retryable === true))
          ? Effect.void
          : Effect.promise(() => this.cancel(error)),
      ),
    );
  }
  playMicrophone(
    raw: MicrophoneInput,
    requestSignal?: AbortSignal,
    onStarted?: () => void,
  ): Effect.Effect<PlaybackReceipt, HarnessError> {
    return Effect.tryPromise({
      try: async () => {
        this.ensureRunning();
        if (!this.microphoneEnabled)
          throw errors.invalid("microphone disabled");
        const signal = requestSignal
          ? AbortSignal.any([requestSignal, this.work.signal])
          : this.work.signal;
        assertNotCancelled(signal);
        const input = {
          prerollMs: 250,
          timeoutMs: 60_000,
          ...raw,
        } as Required<Pick<MicrophoneInput, "prerollMs" | "timeoutMs">> &
          MicrophoneInput;
        if (input.recording) this.pageController();
        const operationId = this.nextOperationId();
        if (this.microphoneState._tag === "active")
          throw errors.microphoneBusy("microphone playback is already active", {
            operationId: this.microphoneState.operationId,
          });
        if (input.recording && this.actionState._tag === "active")
          throw errors.action("a page action is already active", {
            operationId: this.actionState.operationId,
          });
        this.microphoneState = { _tag: "active", operationId };
        let settleMicrophone!: () => void;
        this.microphoneSettled = new Promise<void>((resolve) => {
          settleMicrophone = resolve;
        });
        if (input.recording) this.recordingOperation = operationId;
        let recordingStarted = false;
        let primaryError: unknown;

        try {
          const bytes = await this.readMicrophoneInput(raw);
          this.ensureRunning();
          assertNotCancelled(signal);
          const normalized = await this.codec.normalize(bytes),
            artifact = await this.store.putAudio(normalized, undefined, {
              role: `microphone-input-${operationId}`,
              operationId,
            });
          validateMicrophoneDeadline(this.codec.durationMs(normalized), {
            prerollMs: input.prerollMs!,
            timeoutMs: input.timeoutMs!,
          });
          assertNotCancelled(signal);
          if (input.recording) {
            await runBlackboxEffect(
              this.pageAction(
                { type: "click", locator: input.recording.start },
                operationId,
              ),
            );
            recordingStarted = true;
            const stop = {
              type: "actionable",
              locator: input.recording.stop,
            } as const;
            const started = performance.now();
            if (input.recording.ready)
              await waitForPlayback(
                this.pageController().wait(
                  input.recording.ready,
                  this.defaultTimeout,
                ),
                signal,
              );
            await waitForPlayback(
              this.pageController().wait(
                stop,
                Math.max(
                  1,
                  this.defaultTimeout - (performance.now() - started),
                ),
              ),
              signal,
            );
          }
          const played = await this.microphone.play(
            artifact.path,
            artifact.sha256,
            this.codec.durationMs(normalized),
            { prerollMs: input.prerollMs!, timeoutMs: input.timeoutMs! },
            (startedAt) => {
              onStarted?.();
              this.emit(
                "microphone.playbackStarted",
                operationId,
                evidence(artifact, {
                  sink: this.routes.microphoneSink,
                  startedAt,
                }),
              );
            },
            signal,
          );
          assertNotCancelled(signal);
          this.emit(
            "microphone.playbackEnded",
            operationId,
            evidence(artifact, {
              durationMs: played.durationMs,
              startedAt: played.startedAt,
              endedAt: played.endedAt,
              ...(played.process ? { process: played.process } : {}),
            }),
          );
          return {
            operationId,
            audio: artifact,
            startedAt: played.startedAt,
            endedAt: played.endedAt,
            durationMs: played.durationMs,
          };
        } catch (cause) {
          primaryError = cause;
          throw cause;
        } finally {
          try {
            if (
              recordingStarted &&
              input.recording &&
              this.lifecycle._tag === "running" &&
              this.browser.isUsable()
            ) {
              await this.stopRecording(
                input.recording,
                operationId,
                primaryError,
              );
            }
          } finally {
            if (this.recordingOperation === operationId)
              this.recordingOperation = undefined;

            if (
              this.microphoneState._tag === "active" &&
              this.microphoneState.operationId === operationId
            )
              this.microphoneState = { _tag: "idle" };
            settleMicrophone();
          }
        }
      },
      catch: (cause) =>
        asHarnessError(cause, () =>
          errors.microphonePlayback("microphone playback failed", {
            cause: String(cause),
          }),
        ),
    }).pipe(
      Effect.tapError((error) =>
        [
          "InvalidInputError",
          "MicrophoneBusyError",
          "SessionClosedError",
          "AudioValidationError",
          "AudioConversionError",
          "PageActionError",
          "PageConditionError",
          "LocatorNotFoundError",
          "LocatorAmbiguousError",
        ].includes(error._tag)
          ? Effect.promise(() => this.recoverPageError(error))
          : Effect.promise(() => this.cancel(error)),
      ),
    );
  }
  private async stopRecording(
    recording: NonNullable<MicrophoneInput["recording"]>,
    operationId: string,
    primaryError: unknown,
  ) {
    try {
      if (!primaryError)
        await new Promise((resolve) =>
          setTimeout(resolve, recording.postrollMs ?? 500),
        );
      await runBlackboxEffect(
        this.pageAction(
          { type: "click", locator: recording.stop },
          operationId,
        ),
      );
    } catch (cause) {
      if (primaryError) attachSuppressed(primaryError, [cause]);
      else throw cause;
    }
  }
  finish(): Effect.Effect<BlackboxReport, HarnessError> {
    return Effect.tryPromise({
      try: async () => {
        this.ensureRunning();
        this.lifecycle = { _tag: "finishing" };
        this.completion = this.finishOnce();
        return this.completion;
      },
      catch: (cause) =>
        asHarnessError(cause, () =>
          errors.report("session finish failed", { cause: String(cause) }),
        ),
    });
  }
  private async finishOnce(): Promise<BlackboxReport> {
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
  }
  async cancel(reason: unknown = errors.closed()): Promise<void> {
    if (this.completion)
      return this.completion.then(
        () => {},
        () => {},
      );
    if (this.cancellation) return this.cancellation;
    if (this.isClosed) return;
    this.lifecycle = { _tag: "failed", message: String(reason) };
    this.cancellation = this.cancelOnce(reason);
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
  private async readMicrophoneInput(input: MicrophoneInput): Promise<Buffer> {
    if (input.path) {
      const handle = await open(
        resolve(input.path),
        constants.O_RDONLY | constants.O_NONBLOCK,
      );
      try {
        const stat = await handle.stat();
        const maxBytes = 24_000_000;
        if (!stat.isFile() || stat.size > maxBytes)
          throw errors.invalid(
            "microphone input must be a regular audio file under 24 MB",
          );
        const bytes = Buffer.allocUnsafe(stat.size);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== bytes.length)
          throw errors.invalid("microphone file changed while being read");
        return bytes;
      } finally {
        await handle.close();
      }
    }
    const artifact = this.getArtifact(input.artifactId ?? "");
    if (artifact.kind !== "audio")
      throw errors.invalid("microphone input must refer to an audio artifact");
    return this.store.read(artifact);
  }
  private readonly work = new AbortController();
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
      diagnostics: this.browser.diagnostics,
      routes: {
        ...(this.routes.backend ? { backend: this.routes.backend } : {}),
        outputSink: this.routes.outputSink,
        microphoneSink: this.routes.microphoneSink,
        moduleIds: this.routes.moduleIds,
      },
    });
  }
  private async closeResources() {
    this.work.abort();
    const failures: unknown[] = [];
    await this.connection?.close().catch((error) => failures.push(error));
    await this.microphone.close().catch((error) => failures.push(error));
    if (this.routes.backend === "browser")
      await this.recorder.close().catch((error) => failures.push(error));
    await this.browser.close().catch((error) => failures.push(error));
    if (!this.routes.backend)
      await this.recorder.close().catch((error) => failures.push(error));
    await this.outputSettled;
    await this.microphoneSettled;
    await this.store.flush();
    await this.routes.release().catch((error) => failures.push(error));
    if (failures.length)
      throw errors.pulse("session teardown failed", {
        failures: failures.map(structuredCause),
      });
  }
}
function assertNotCancelled(signal: AbortSignal) {
  if (signal.aborted) throw errors.closed("microphone playback was cancelled");
}

async function waitForPlayback<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let cancel!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    cancel = () => reject(errors.closed("microphone playback was cancelled"));
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener("abort", cancel);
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
  routes?: SessionRoutes;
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
      ...(input.routes?.backend ? { backend: input.routes.backend } : {}),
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
  return startDecodedBlackboxSession(decodeStartSessionOptions(options));
}
export async function startDecodedBlackboxSession(
  options: DecodedStartSessionOptions,
  onStarting?: (cancel: (reason: unknown) => Promise<void>) => void,
): Promise<BrowserAudioSession> {
  return runBlackboxEffect(
    Effect.gen(function* () {
      const services = yield* blackboxRuntimeServices;
      return yield* Effect.tryPromise({
        try: () =>
          BrowserAudioSession.startDecoded(options, services, onStarting),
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
    const services = yield* blackboxRuntimeServices;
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

const blackboxRuntimeServices = Effect.gen(function* () {
  return {
    preflight: yield* BlackboxDependencyPreflight,
    pulse: yield* PulseAudioRouter,
    output: yield* RenderedOutputCapture,
    microphone: yield* MicrophonePlayback,
    browser: yield* BlackboxBrowserController,
    artifacts: yield* BlackboxArtifactFactory,
    codec: yield* BlackboxAudioCodec,
    redactors: yield* BlackboxRedactorFactory,
    reports: yield* BlackboxReportBuilder,
  } satisfies BlackboxRuntimeServices;
});

function decodeStartSessionOptions(raw: unknown): DecodedStartSessionOptions {
  try {
    return decodeBlackboxExternal(BlackboxStartSessionEffectSchema, raw);
  } catch (cause) {
    throw errors.invalid("invalid black-box session options", {
      cause: String(cause),
    });
  }
}

function asHarnessError(
  cause: unknown,
  fallback: () => HarnessError,
): HarnessError {
  return isHarnessError(cause) ? cause : fallback();
}
