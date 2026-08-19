import {
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Option,
  Schema,
  Scope,
} from "effect";
import { type Browser, type BrowserContext, type Page } from "playwright";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { ArtifactStore } from "../artifacts/store.js";
import { parseCanonicalWav } from "../audio/wav.js";
import { CONTROLLED_SITE_INIT_SCRIPT } from "./init-script.js";
import {
  ArtifactStoreFactory,
  AudioCodec,
  AudioOracle,
  BrowserController,
  MicrophoneQueueFactory,
  RedactorFactory,
  ReportBuilder,
  ArtifactStoreFactoryLive,
  AudioCodecLive,
  AudioOracleLive,
  BrowserControllerLive,
  MicrophoneQueueFactoryLive,
  RedactorFactoryLive,
  ReportBuilderLive,
  liveBoundaries,
  type LiveBoundaries,
} from "../services.js";
import {
  asId,
  errors,
  type HarnessError,
  isHarnessError,
  MicrophoneEventV1Schema,
  QuestionDeclarationV1Schema,
  QuestionPlaybackEventV1Schema,
  SubmissionEventV1Schema,
  TimelineEventSchema,
  FrequencySignatureSchema,
  AbsolutePath,
  AudioArtifactSchema,
  HttpUrl,
  type AnswerReceipt,
  type Artifact,
  type AudioArtifact,
  type PageObservation,
  type QuestionId,
  type QuestionTurn,
  type SessionId,
  type SessionReport,
  type SessionState,
  type SubmissionResult,
  type TimelineEvent,
  type TurnId,
} from "../domain.js";
import { assertTimeline, reduce } from "./reducer.js";
import { registerProviderSessionPort } from "../session/provider-port.js";

export interface StartSessionOptions {
  readonly url: string;
  readonly artifactRoot: string;
  readonly timeoutMs?: number | undefined;
  readonly expectedSignatures?: readonly (readonly number[])[] | undefined;
}
const StartSessionOptionsSchema = Schema.Struct({
  url: HttpUrl,
  artifactRoot: AbsolutePath,
  timeoutMs: Schema.optional(Schema.Number.pipe(Schema.positive())),
  expectedSignatures: Schema.optional(Schema.Array(FrequencySignatureSchema)),
});
export interface WaitOptions {
  readonly timeoutMs?: number | undefined;
}
export interface AnswerAudioInput {
  readonly path?: string | undefined;
  readonly artifact?: AudioArtifact | undefined;
  readonly text?: string | undefined;
  readonly expectedFrequencies?: readonly number[] | undefined;
  readonly otherFrequencies?: readonly number[] | undefined;
}
export interface SpeakingSession {
  readonly id: SessionId;
  readonly observe: () => Effect.Effect<PageObservation, HarnessError>;
  readonly waitForQuestion: (
    options?: WaitOptions,
  ) => Effect.Effect<QuestionTurn, HarnessError>;
  readonly answerWithAudio: (
    input: AnswerAudioInput,
  ) => Effect.Effect<AnswerReceipt, HarnessError>;
  readonly waitForResult: (
    options?: WaitOptions,
  ) => Effect.Effect<SubmissionResult, HarnessError>;
  readonly finish: () => Effect.Effect<SessionReport, HarnessError>;
}

const attempt = <A>(f: () => Promise<A>) =>
  Effect.async<A, HarnessError>((resume) => {
    f().then(
      (value) => resume(Effect.succeed(value)),
      (cause) =>
        resume(isHarnessError(cause) ? Effect.fail(cause) : Effect.die(cause)),
    );
  });
export class SpeakingHarness extends Context.Tag("SpeakingHarness")<
  SpeakingHarness,
  {
    readonly start: (
      options: StartSessionOptions,
    ) => Effect.Effect<SpeakingSession, HarnessError, Scope.Scope>;
  }
>() {}
const SpeakingHarnessFromBoundaries = Layer.effect(
  SpeakingHarness,
  Effect.gen(function* () {
    const boundaries: LiveBoundaries = {
      browser: yield* BrowserController,
      artifacts: yield* ArtifactStoreFactory,
      codec: yield* AudioCodec,
      oracle: yield* AudioOracle,
      redactor: yield* RedactorFactory,
      microphone: yield* MicrophoneQueueFactory,
      report: yield* ReportBuilder,
    };
    return SpeakingHarness.of({
      start: (options: StartSessionOptions) =>
        Effect.acquireRelease(
          attempt(async () => await LiveSession.start(options, boundaries)),
          (session) => Effect.promise(() => session.abort()),
        ).pipe(Effect.map((session) => session.publicSession())),
    });
  }),
);
export const SpeakingHarnessLive = SpeakingHarnessFromBoundaries.pipe(
  Layer.provide(
    Layer.mergeAll(
      BrowserControllerLive,
      ArtifactStoreFactoryLive,
      AudioCodecLive,
      AudioOracleLive,
      RedactorFactoryLive,
      MicrophoneQueueFactoryLive,
      ReportBuilderLive,
    ),
  ),
);

type Declaration = typeof QuestionDeclarationV1Schema.Type;
type Submission = typeof SubmissionEventV1Schema.Type;
type MicEvent = typeof MicrophoneEventV1Schema.Type;

export class LiveSession implements SpeakingSession {
  readonly id: SessionId;
  private state: SessionState;
  private browser!: Browser;
  private context!: BrowserContext;
  private page!: Page;
  private store: ArtifactStore;
  private readonly startedAt = new Date().toISOString();
  private sequence = 0;
  private lastTime = 0;
  private events: TimelineEvent[] = [];
  private console: string[] = [];
  private networkFailures: string[] = [];
  private declarations = new Map<string, Declaration>();
  private sources = new Map<string, AudioArtifact>();
  private captureTasks = new Set<Promise<void>>();
  private captureFailures = new Map<string, HarnessError>();
  private playbackStarted = new Set<string>();
  private playbackEnded = new Set<string>();
  private microphoneQueue;
  private micEnded = new Map<string, MicEvent>();
  private micStarted = new Map<string, MicEvent>();
  private submissions = new Map<string, Submission>();
  private results: SubmissionResult[] = [];
  private closed = false;
  private startupSettled = false;
  private startupCancellation: HarnessError | undefined;
  private readonly startupDone: Promise<void>;
  private resolveStartup!: () => void;
  private failureTask: Promise<void> | undefined;
  private redactor;
  private constructor(
    private readonly options: StartSessionOptions,
    private readonly boundaries: LiveBoundaries,
  ) {
    this.id = asId.session(`session-${randomUUID()}`);
    this.state = { _tag: "starting", sessionId: this.id };
    this.store = boundaries.artifacts.create(options.artifactRoot, this.id);
    this.redactor = boundaries.redactor.create();
    this.microphoneQueue = boundaries.microphone.create();
    this.startupDone = new Promise((resolveStartup) => {
      this.resolveStartup = resolveStartup;
    });
    registerProviderSessionPort(this, {
      createAnswerArtifact: (bytes, metadata) =>
        this.createAnswerArtifact(bytes, metadata),
      importSynthesizedArtifact: (artifact) =>
        this.importSynthesizedArtifact(artifact),
    });
  }
  static async start(
    options: StartSessionOptions,
    boundaries = liveBoundaries,
    onCreated?: (session: LiveSession) => void,
  ): Promise<LiveSession> {
    let decoded: StartSessionOptions;
    try {
      decoded = Schema.decodeUnknownSync(StartSessionOptionsSchema)(options);
    } catch {
      throw errors.invalid("invalid start session options");
    }
    if (Number(process.versions.node.split(".")[0]) < 22)
      throw errors.dependency("Node.js 22 or newer is required");
    await boundaries.codec.preflight();
    const self = new LiveSession(decoded, boundaries);
    // Register cancellation before initialization can expose the session
    // directory. Signal handlers can now always persist/clean startup state.
    onCreated?.(self);
    try {
      await self.store.initialize();
      self.throwIfStartupCancelled();
      await self.launch();
      self.throwIfStartupCancelled();
      return self;
    } catch (cause) {
      const failure = self.startupCancellation ?? cause;
      await self.fail(failure);
      throw failure;
    } finally {
      self.startupSettled = true;
      self.resolveStartup();
    }
  }
  private async createAnswerArtifact(
    bytes: Buffer,
    metadata: Record<string, unknown> = {},
  ): Promise<AudioArtifact> {
    if (this.state._tag !== "questionReady")
      throw errors.protocol(
        "answer artifact can only be created for a ready turn",
      );
    return this.store.putAudio(
      await this.boundaries.codec.normalize(bytes),
      this.state.turn.turnId,
      {
        role: "answer",
        ...metadata,
      },
    );
  }
  private async importSynthesizedArtifact(
    artifact: AudioArtifact,
  ): Promise<AudioArtifact> {
    let decoded: AudioArtifact;
    try {
      decoded = Schema.decodeUnknownSync(AudioArtifactSchema)(artifact);
    } catch {
      throw errors.invalid("synthesizer returned an invalid audio artifact");
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(decoded.path);
    } catch {
      throw errors.audio("synthesized audio artifact is unreadable");
    }
    const sha = createHash("sha256").update(bytes).digest("hex");
    if (sha !== decoded.sha256)
      throw errors.correlation(
        "synthesized audio checksum does not match its artifact",
      );
    return this.createAnswerArtifact(bytes, decoded.metadata ?? {});
  }
  publicSession(): SpeakingSession {
    const session: SpeakingSession = Object.freeze({
      id: this.id,
      observe: this.observe,
      waitForQuestion: this.waitForQuestion,
      answerWithAudio: this.answerWithAudio,
      waitForResult: this.waitForResult,
      finish: this.finish,
    });
    registerProviderSessionPort(session, {
      createAnswerArtifact: (bytes, metadata) =>
        this.createAnswerArtifact(bytes, metadata),
      importSynthesizedArtifact: (artifact) =>
        this.importSynthesizedArtifact(artifact),
    });
    return session;
  }
  getArtifact(artifactId: string): AudioArtifact {
    const artifact = this.store.artifacts.find(
      (candidate) => candidate.id === artifactId,
    );
    if (!artifact || artifact.kind !== "audio")
      throw errors.invalid("unknown audio artifact reference");
    return artifact;
  }
  private emit(
    tag: TimelineEvent["tag"],
    fields: {
      turnId?: TurnId;
      questionId?: QuestionId;
      artifact?: Artifact;
      detail?: Record<string, unknown> | undefined;
    } = {},
  ) {
    const now = Math.max(this.lastTime, performance.now());
    this.lastTime = now;
    const event = {
      protocolVersion: 1,
      tag,
      sessionId: this.id,
      ...(fields.turnId ? { turnId: fields.turnId } : {}),
      ...(fields.questionId ? { questionId: fields.questionId } : {}),
      sequence: ++this.sequence,
      timestampMs: now,
      ...(fields.artifact
        ? { artifactId: fields.artifact.id, sha256: fields.artifact.sha256 }
        : {}),
      ...(fields.detail ? { detail: fields.detail } : {}),
    };
    this.events.push(Schema.decodeUnknownSync(TimelineEventSchema)(event));
  }
  private decode<A, I>(
    schema: Schema.Schema<A, I>,
    payload: unknown,
    label: string,
  ): A {
    if (
      !payload ||
      (payload as { protocolVersion?: unknown }).protocolVersion !== 1
    )
      throw errors.version("expected bridge protocol v1");
    try {
      return Schema.decodeUnknownSync(schema)(payload);
    } catch {
      throw errors.protocol(`malformed ${label} payload`);
    }
  }
  private ensureCurrent(turnId: string) {
    const expected =
      this.state._tag === "awaitingQuestion"
        ? `turn-${this.state.nextTurn}`
        : "turn" in this.state
          ? this.state.turn.turnId
          : undefined;
    if (turnId !== expected)
      throw errors.correlation(`expected ${expected}, received ${turnId}`);
  }
  private async launch() {
    try {
      ({
        browser: this.browser,
        context: this.context,
        page: this.page,
      } = await this.boundaries.browser.launch());
    } catch (cause) {
      if (isHarnessError(cause)) throw cause;
      throw errors.browser(`Chromium launch failed: ${String(cause)}`);
    }
    await this.page.exposeBinding(
      "__babDeclare",
      async (_source, input: unknown) => {
        const payload = this.decode(
          QuestionDeclarationV1Schema,
          input,
          "question declaration",
        );
        this.ensureCurrent(payload.turnId);
        if (this.declarations.has(payload.turnId))
          throw errors.protocol("duplicate question declaration");
        this.declarations.set(payload.turnId, payload);
        this.emit("question.declared", {
          turnId: asId.turn(payload.turnId),
          questionId: asId.question(payload.questionId),
          detail: { sourceUrl: payload.sourceUrl },
        });
      },
    );
    await this.page.exposeBinding(
      "__babPlayback",
      async (_source, input: unknown) => {
        const payload = this.decode(
          QuestionPlaybackEventV1Schema,
          input,
          "question playback",
        );
        this.ensureCurrent(payload.turnId);
        const declaration = this.declarations.get(payload.turnId);
        if (!declaration || declaration.questionId !== payload.questionId)
          throw errors.correlation("playback does not match declaration");
        if (payload.phase === "error")
          throw errors.playback("question playback failed");
        if (payload.phase === "started") {
          if (this.playbackStarted.has(payload.turnId))
            throw errors.protocol("duplicate playback start");
          if (this.playbackEnded.has(payload.turnId))
            throw errors.protocol("playback start after end");
          this.playbackStarted.add(payload.turnId);
        } else {
          if (!this.playbackStarted.has(payload.turnId))
            throw errors.protocol("playback ended before start");
          if (this.playbackEnded.has(payload.turnId))
            throw errors.protocol("duplicate playback end");
          this.playbackEnded.add(payload.turnId);
        }
        const tag =
          payload.phase === "started"
            ? "question.playbackStarted"
            : "question.playbackEnded";
        this.emit(tag, {
          turnId: asId.turn(payload.turnId),
          questionId: asId.question(payload.questionId),
        });
      },
    );
    await this.page.exposeBinding(
      "__babPull",
      async (_source, turnId: string) => {
        this.ensureCurrent(turnId);
        const queued = this.microphoneQueue.pull(turnId);
        this.emit("answer.dequeued", {
          turnId: queued.turnId,
          artifact: queued.artifact,
        });
        return {
          turnId,
          base64: (await this.store.read(queued.artifact)).toString("base64"),
        };
      },
    );
    await this.page.exposeBinding(
      "__babMicEvent",
      async (_source, input: unknown) => {
        const payload = this.decode(
          MicrophoneEventV1Schema,
          input,
          "microphone event",
        );
        this.ensureCurrent(payload.turnId);
        if (payload.phase === "error")
          throw errors.injection("microphone playback failed");
        if (payload.phase === "started") {
          if (this.micStarted.has(payload.turnId))
            throw errors.protocol("duplicate microphone start");
          this.micStarted.set(payload.turnId, payload);
        } else {
          const started = this.micStarted.get(payload.turnId);
          if (!started) throw errors.protocol("microphone ended before start");
          if (this.micEnded.has(payload.turnId))
            throw errors.protocol("duplicate microphone end");
          if (
            started.streamId !== payload.streamId ||
            started.trackId !== payload.trackId
          )
            throw errors.correlation(
              "microphone end does not match the started stream and track",
            );
        }
        this.emit(
          payload.phase === "started"
            ? "answer.playbackStarted"
            : "answer.playbackEnded",
          {
            turnId: asId.turn(payload.turnId),
            detail: { streamId: payload.streamId, trackId: payload.trackId },
          },
        );
        if (payload.phase === "ended")
          this.micEnded.set(payload.turnId, payload);
      },
    );
    await this.page.exposeBinding(
      "__babSubmission",
      async (_source, input: unknown) => {
        const payload = this.decode(
          SubmissionEventV1Schema,
          input,
          "submission",
        );
        this.ensureCurrent(payload.turnId);
        const declaration = this.declarations.get(payload.turnId);
        if (!declaration || declaration.questionId !== payload.questionId)
          throw errors.correlation("submission does not match declaration");
        if (this.submissions.has(payload.turnId))
          throw errors.protocol("duplicate submission");
        this.submissions.set(payload.turnId, payload);
        await this.waitUntil("submissionAcknowledgement", () =>
          this.state._tag === "awaitingQuestion" ? true : undefined,
        );
      },
    );
    await this.page.addInitScript({ content: CONTROLLED_SITE_INIT_SCRIPT });
    this.page.on("console", (msg) => {
      if (msg.type() === "error")
        this.console.push(this.redactor.redactText(msg.text()));
    });
    this.page.on("pageerror", (e) =>
      this.console.push(this.redactor.redactText(e.message)),
    );
    this.page.on("requestfailed", (req) =>
      this.networkFailures.push(this.redactor.redactUrl(req.url())),
    );
    this.page.on("response", (response) => {
      const task = (async () => {
        const type = response.headers()["content-type"];
        if (type?.startsWith("audio/")) {
          const matching = [...this.declarations.values()].filter(
            (declaration) =>
              new URL(declaration.sourceUrl, this.options.url).toString() ===
              response.url(),
          );
          if (matching.length === 0) return;
          if (matching.length !== 1)
            throw errors.question("ambiguous declared question source");
          const declaration = matching[0]!;
          const turnId = asId.turn(declaration.turnId);
          if (this.sources.has(turnId))
            throw errors.question("duplicate question source response");
          const bytes = await response.body();
          const artifact = await this.store.putAudio(
            await this.boundaries.codec.normalize(bytes),
            turnId,
            {
              role: "question-source",
              url: this.redactor.redactUrl(response.url()),
            },
          );
          this.sources.set(turnId, artifact);
          this.emit("question.sourceCaptured", {
            turnId,
            questionId: asId.question(declaration.questionId),
            artifact,
          });
        }
      })()
        .catch((cause) => {
          const failure = isHarnessError(cause)
            ? cause
            : errors.question("question source capture failed");
          const turnId = [...this.declarations.values()].find(
            (d) =>
              new URL(d.sourceUrl, this.options.url).toString() ===
              response.url(),
          )?.turnId;
          if (turnId) this.captureFailures.set(turnId, failure);
        })
        .finally(() => this.captureTasks.delete(task));
      this.captureTasks.add(task);
    });
    this.emit("browser.ready");
    this.state = reduce(this.state, { tag: "browser.ready" });
    try {
      await this.page.goto(this.options.url, {
        waitUntil: "domcontentloaded",
        timeout: this.options.timeoutMs ?? 20_000,
      });
    } catch (cause) {
      throw errors.navigation(`navigation failed: ${String(cause)}`);
    }
    if (
      !(await this.page.evaluate(() =>
        Boolean((window as any).__BAB_INIT_INSTALLED__),
      ))
    )
      throw errors.protocol(
        "init script was not installed before application code",
      );
  }
  private async waitUntil<T>(
    operation: string,
    read: () => T | undefined,
    timeoutMs = this.options.timeoutMs ?? 20_000,
  ): Promise<T> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const value = read();
      if (value !== undefined) return value;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw errors.timeout(operation, timeoutMs);
  }
  private operation<A>(f: () => Promise<A>): Effect.Effect<A, HarnessError> {
    return attempt(f).pipe(
      Effect.tapError((error) => Effect.promise(() => this.fail(error))),
    );
  }
  observe = () =>
    this.operation(async () => {
      this.assertOpen();
      try {
        const png = await this.page.screenshot({ fullPage: true });
        const screenshot = await this.store.put("screenshot", png, "image/png");
        return {
          url: this.page.url(),
          title: await this.page.title(),
          text: (await this.page.locator("body").innerText()).slice(0, 20_000),
          screenshot,
        };
      } catch (cause) {
        if (isHarnessError(cause)) throw cause;
        throw errors.observation("page observation failed");
      }
    });
  waitForQuestion = (options?: WaitOptions) =>
    this.operation(async () => {
      this.assertOpen();
      if (this.state._tag !== "awaitingQuestion")
        throw errors.protocol(`cannot wait for question in ${this.state._tag}`);
      const turnId = asId.turn(`turn-${this.state.nextTurn}`);
      const ready = await this.waitUntil(
        "waitForQuestion",
        () => {
          const failure = this.captureFailures.get(turnId);
          if (failure) throw failure;
          const declaration = this.declarations.get(turnId),
            source = this.sources.get(turnId);
          return declaration && source && this.playbackEnded.has(turnId)
            ? { declaration, source }
            : undefined;
        },
        options?.timeoutMs,
      );
      const turn: QuestionTurn = {
        turnId,
        questionId: asId.question(ready.declaration.questionId),
        source: ready.source,
      };
      this.emit("question.ready", {
        turnId,
        questionId: turn.questionId,
        artifact: turn.source,
      });
      this.state = reduce(this.state, { tag: "question.ready", turn });
      return turn;
    });
  answerWithAudio = (input: AnswerAudioInput) =>
    this.operation(async () => {
      this.assertOpen();
      if (this.state._tag !== "questionReady")
        throw errors.protocol(`cannot answer in ${this.state._tag}`);
      const turn = this.state.turn;
      let artifact: AudioArtifact;
      if (input.artifact) {
        artifact = input.artifact;
        if (artifact.sessionId !== this.id)
          throw errors.correlation(
            "answer artifact belongs to another session",
          );
        if (artifact.turnId !== turn.turnId)
          throw errors.correlation("answer artifact belongs to another turn");
        if (
          !resolve(artifact.path).startsWith(
            `${resolve(this.store.sessionDir)}/`,
          )
        )
          throw errors.correlation(
            "answer artifact path is outside this session",
          );
        const bytes = await this.store.read(artifact);
        parseCanonicalWav(bytes);
        const sha = createHash("sha256").update(bytes).digest("hex");
        if (sha !== artifact.sha256)
          throw errors.correlation(
            "answer artifact checksum does not match its reference",
          );
      } else if (input.path) {
        let bytes: Buffer;
        try {
          bytes = await readFile(resolve(input.path));
        } catch {
          throw errors.audio("answer audio path is unreadable");
        }
        artifact = await this.store.putAudio(
          await this.boundaries.codec.normalize(bytes),
          turn.turnId,
          { role: "answer", ...(input.text ? { text: input.text } : {}) },
        );
      } else throw errors.invalid("answer requires path or artifact reference");
      const metadataSignature = artifact.metadata?.signature;
      const expectedInput = input.expectedFrequencies ?? metadataSignature;
      let expected: readonly [number, number, number];
      try {
        expected = Schema.decodeUnknownSync(FrequencySignatureSchema)(
          expectedInput,
        );
      } catch {
        throw errors.invalid(
          "answer requires a valid three-frequency signature",
        );
      }
      let other: readonly [number, number, number] | undefined;
      if (input.otherFrequencies) {
        try {
          other = Schema.decodeUnknownSync(FrequencySignatureSchema)(
            input.otherFrequencies,
          );
        } catch {
          throw errors.invalid(
            "other signature must contain three supported frequencies",
          );
        }
      }
      this.microphoneQueue.enqueue(turn.turnId, artifact);
      this.emit("answer.queued", {
        turnId: turn.turnId,
        artifact,
        detail: {
          expectedFrequencies: expected,
          ...(other ? { otherFrequencies: other } : {}),
        },
      });
      this.state = reduce(this.state, {
        tag: "answer.queued",
        turn: { ...turn, answer: artifact },
      });
      try {
        await this.page.locator("#record").click();
      } catch {
        throw errors.injection("site recording control could not be activated");
      }
      await this.waitUntil("microphonePlayback", () =>
        this.micEnded.get(turn.turnId),
      );
      this.state = reduce(this.state, { tag: "answer.playbackEnded" });
      return { turnId: turn.turnId, audio: artifact };
    });
  waitForResult = (options?: WaitOptions) =>
    this.operation(async () => {
      this.assertOpen();
      if (this.state._tag !== "awaitingResult")
        throw errors.protocol(`cannot wait for result in ${this.state._tag}`);
      const turn = this.state.turn;
      const submission = await this.waitUntil(
        "waitForResult",
        () => this.submissions.get(turn.turnId),
        options?.timeoutMs,
      );
      const uploadUrl = new URL(submission.uploadUrl, this.options.url);
      if (uploadUrl.origin !== new URL(this.options.url).origin)
        throw errors.submission(
          "submission artifact URL must use the configured origin",
        );
      const response = await this.context.request.get(uploadUrl.toString());
      if (!response.ok())
        throw errors.submission(
          `uploaded recording unavailable: ${response.status()}`,
        );
      const upload = await this.store.putAudio(
        await this.boundaries.codec.normalize(
          Buffer.from(await response.body()),
        ),
        turn.turnId,
        { role: "site-upload" },
      );
      const queuedEvent = [...this.events]
        .reverse()
        .find(
          (e): e is Extract<TimelineEvent, { readonly tag: "answer.queued" }> =>
            e.tag === "answer.queued" && e.turnId === turn.turnId,
        );
      const detail = queuedEvent?.detail ?? {};
      const expected =
        (detail.expectedFrequencies as number[] | undefined) ??
        this.options.expectedSignatures?.[this.results.length];
      let validatedExpected: readonly [number, number, number];
      try {
        validatedExpected = Schema.decodeUnknownSync(FrequencySignatureSchema)(
          expected,
        );
      } catch {
        throw errors.mismatch(
          "no valid expected answer signature was recorded",
        );
      }
      const other =
        (detail.otherFrequencies as number[] | undefined) ??
        this.options.expectedSignatures?.find(
          (_, i) => i !== this.results.length,
        );
      const oracle = this.boundaries.oracle.analyze(
        await this.store.read(upload),
        validatedExpected,
        other,
      );
      if (!oracle.pass)
        throw errors.mismatch(
          `uploaded audio does not match turn ${turn.turnId}`,
          { oracle },
        );
      const result: SubmissionResult = {
        turnId: turn.turnId,
        status: submission.status,
        upload,
        oracle,
      };
      this.results.push(result);
      this.emit("submission.observed", {
        turnId: turn.turnId,
        questionId: turn.questionId,
        artifact: upload,
        detail: { status: submission.status, oracle },
      });
      this.state = reduce(this.state, {
        tag: "submission.observed",
        completedTurns: this.results.length,
      });
      this.microphoneQueue.clear();
      return result;
    });
  finish = () =>
    this.operation(async () => {
      this.assertOpen();
      if (this.state._tag !== "awaitingQuestion" || this.results.length === 0)
        throw errors.protocol(`cannot finish in ${this.state._tag}`);
      await this.captureTrace();
      const draft = await this.persistReport(
        "finished",
        undefined,
        "session-manifest",
      );
      this.state = reduce(this.state, {
        tag: "session.finished",
        reportId: draft.reportArtifact.id,
      });
      this.emit("session.finished", { artifact: draft.reportArtifact });
      const { report } = await this.persistReport("finished");
      await this.closeBrowser();
      return report;
    });
  async abort() {
    if (!this.closed)
      await this.fail(errors.closed("session scope closed before finish"));
  }
  async cancel(error: HarnessError) {
    this.startupCancellation ??= error;
    if (!this.startupSettled) await this.startupDone;
    if (!this.closed) await this.fail(error);
  }
  private throwIfStartupCancelled() {
    if (this.startupCancellation) throw this.startupCancellation;
  }
  private assertOpen() {
    if (
      this.closed ||
      this.state._tag === "failed" ||
      this.state._tag === "finished"
    )
      throw errors.closed();
  }
  private async fail(cause: unknown) {
    this.failureTask ??= this.failOnce(cause);
    await this.failureTask;
  }
  private async failOnce(cause: unknown) {
    const error = isHarnessError(cause) ? cause : errors.browser(String(cause));
    if (this.state._tag !== "failed" && this.state._tag !== "finished") {
      try {
        const safeMessage = this.redactor.redactText(error.message);
        this.state = reduce(this.state, {
          tag: "session.failed",
          failure: { tag: error._tag, message: safeMessage },
        });
        this.emit("session.failed", {
          detail: { tag: error._tag, message: safeMessage },
        });
        await this.captureTrace();
        const failure = {
          tag: error._tag,
          message: safeMessage,
        };
        await this.persistReport("failed", failure, "session-manifest");
        await this.persistReport("failed", failure);
      } catch (cleanupCause) {
        this.attachSuppressed(error, "report", cleanupCause);
        this.console.push(
          this.redactor.redactText(
            `suppressed report cleanup failure: ${cleanupCause instanceof Error ? cleanupCause.message : String(cleanupCause)}`,
          ),
        );
      }
    }
    try {
      await this.closeBrowser();
    } catch (cleanupCause) {
      this.attachSuppressed(error, "browser", cleanupCause);
      this.console.push(
        this.redactor.redactText(
          `suppressed browser cleanup failure: ${cleanupCause instanceof Error ? cleanupCause.message : String(cleanupCause)}`,
        ),
      );
    }
  }
  private attachSuppressed(
    error: HarnessError,
    operation: string,
    cause: unknown,
  ) {
    const context = error.context as Record<string, unknown>;
    const suppressed = Array.isArray(context.suppressed)
      ? context.suppressed
      : [];
    const structured = isHarnessError(cause)
      ? {
          tag: cause._tag,
          message: this.redactor.redactText(cause.message),
          context: cause.context,
        }
      : {
          tag: cause instanceof Error ? cause.name : "Error",
          message: this.redactor.redactText(
            cause instanceof Error ? cause.message : String(cause),
          ),
        };
    suppressed.push({
      operation,
      ...structured,
    });
    context.suppressed = suppressed;
  }
  private async persistReport(
    status: "finished" | "failed",
    failure?: { tag: string; message: string },
    role = "session-report",
  ) {
    await Promise.allSettled([...this.captureTasks]);
    assertTimeline(this.events);
    const base = this.boundaries.report.build({
      protocolVersion: 1 as const,
      sessionId: this.id,
      status,
      startedAt: this.startedAt,
      finishedAt: new Date().toISOString(),
      events: this.events,
      artifacts: [...this.store.artifacts],
      turns: this.results,
      diagnostics: {
        console: this.console,
        networkFailures: this.networkFailures,
      },
      ...(failure ? { failure } : {}),
    });
    let reportArtifact: Artifact;
    try {
      reportArtifact = await this.store.put(
        "json",
        Buffer.from(JSON.stringify(base, null, 2)),
        "application/json",
        undefined,
        { role },
      );
    } catch (cause) {
      throw errors.report(
        `report persistence failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    return {
      report: this.boundaries.report.build({
        ...base,
        artifacts: [...this.store.artifacts],
      }),
      reportArtifact,
    };
  }
  private async captureTrace() {
    const trace = {
      protocolVersion: 1,
      sessionId: this.id,
      events: this.events,
      diagnostics: {
        console: this.console,
        networkFailures: this.networkFailures,
      },
    };
    await this.store.put(
      "trace",
      Buffer.from(JSON.stringify(trace)),
      "application/json",
    );
  }
  private async closeBrowser() {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.context?.close();
    } finally {
      await this.browser?.close();
    }
  }
}

export async function startSession(
  options: StartSessionOptions,
  onCreated?: (session: LiveSession) => void,
): Promise<LiveSession> {
  return LiveSession.start(
    { ...options, artifactRoot: resolve(options.artifactRoot) },
    liveBoundaries,
    onCreated,
  );
}
export async function runSessionEffect<A>(
  effect: Effect.Effect<A, HarnessError>,
): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = Cause.failureOption(exit.cause);
  if (Option.isSome(failure)) throw failure.value;
  throw Cause.squash(exit.cause);
}
