import { Context, Layer, Schema } from "effect";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright";
import { ArtifactStore } from "./artifacts/store.js";
import { SensitiveDataRedactor } from "./artifacts/redactor.js";
import { ffmpegAvailable, normalizeAudio } from "./audio/codec.js";
import { analyzeSignature } from "./audio/oracle.js";
import {
  errors,
  type AudioArtifact,
  type Artifact,
  type FailureSummary,
  type OracleResult,
  type SessionId,
  type SessionReport,
  SessionReportSchema,
  type SubmissionResult,
  type TimelineEvent,
  type TurnId,
} from "./domain.js";

export interface BrowserResources {
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly page: Page;
}
export class BrowserController extends Context.Tag("BrowserController")<
  BrowserController,
  { readonly launch: () => Promise<BrowserResources> }
>() {}
export class ArtifactStoreFactory extends Context.Tag("ArtifactStoreFactory")<
  ArtifactStoreFactory,
  { readonly create: (root: string, sessionId: SessionId) => ArtifactStore }
>() {}
export class AudioCodec extends Context.Tag("AudioCodec")<
  AudioCodec,
  {
    readonly normalize: (input: Buffer) => Promise<Buffer>;
    readonly preflight: () => Promise<string>;
  }
>() {}
export class AudioOracle extends Context.Tag("AudioOracle")<
  AudioOracle,
  {
    readonly analyze: (
      input: Buffer,
      expected: readonly number[],
      other?: readonly number[],
    ) => OracleResult;
  }
>() {}
export class RedactorFactory extends Context.Tag("RedactorFactory")<
  RedactorFactory,
  { readonly create: () => SensitiveDataRedactor }
>() {}
export class SessionMicrophoneQueue {
  private current:
    { turnId: TurnId; artifact: AudioArtifact; consumed: boolean } | undefined;
  enqueue(turnId: TurnId, artifact: AudioArtifact) {
    if (this.current && !this.current.consumed)
      throw errors.protocol("an answer is already queued");
    this.current = { turnId, artifact, consumed: false };
  }
  pull(turnId: string) {
    if (!this.current || this.current.turnId !== turnId)
      throw errors.noAudio("no audio queued for current turn");
    if (this.current.consumed)
      throw errors.protocol("queued answer already consumed");
    this.current.consumed = true;
    return this.current;
  }
  clear() {
    this.current = undefined;
  }
  hasPending() {
    return Boolean(this.current && !this.current.consumed);
  }
}
export class MicrophoneQueueFactory extends Context.Tag(
  "MicrophoneQueueFactory",
)<
  MicrophoneQueueFactory,
  { readonly create: () => SessionMicrophoneQueue }
>() {}

export interface ReportInput {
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
export class ReportBuilder extends Context.Tag("ReportBuilder")<
  ReportBuilder,
  { readonly build: (input: ReportInput) => SessionReport }
>() {}

export const liveBoundaries = {
  browser: BrowserController.of({
    launch: async () => {
      let browser: Browser | undefined;
      try {
        browser = await chromium.launch({
          headless: true,
          args: [
            "--autoplay-policy=no-user-gesture-required",
            "--disable-features=AudioServiceOutOfProcess",
          ],
        });
        const context = await browser.newContext({
          permissions: ["microphone"],
        });
        const page = await context.newPage();
        return { browser, context, page };
      } catch (cause) {
        await browser?.close().catch(() => undefined);
        throw cause;
      }
    },
  }),
  artifacts: ArtifactStoreFactory.of({
    create: (root, sessionId) => new ArtifactStore(root, sessionId),
  }),
  codec: AudioCodec.of({
    normalize: normalizeAudio,
    preflight: ffmpegAvailable,
  }),
  oracle: AudioOracle.of({ analyze: analyzeSignature }),
  redactor: RedactorFactory.of({ create: () => new SensitiveDataRedactor() }),
  microphone: MicrophoneQueueFactory.of({
    create: () => new SessionMicrophoneQueue(),
  }),
  report: ReportBuilder.of({
    build: (input) =>
      Schema.decodeUnknownSync(SessionReportSchema)(input) as SessionReport,
  }),
};
export type LiveBoundaries = typeof liveBoundaries;
export const BrowserControllerLive = Layer.succeed(
  BrowserController,
  liveBoundaries.browser,
);
export const ArtifactStoreFactoryLive = Layer.succeed(
  ArtifactStoreFactory,
  liveBoundaries.artifacts,
);
export const AudioCodecLive = Layer.succeed(AudioCodec, liveBoundaries.codec);
export const AudioOracleLive = Layer.succeed(
  AudioOracle,
  liveBoundaries.oracle,
);
export const RedactorFactoryLive = Layer.succeed(
  RedactorFactory,
  liveBoundaries.redactor,
);
export const MicrophoneQueueFactoryLive = Layer.succeed(
  MicrophoneQueueFactory,
  liveBoundaries.microphone,
);
export const ReportBuilderLive = Layer.succeed(
  ReportBuilder,
  liveBoundaries.report,
);
