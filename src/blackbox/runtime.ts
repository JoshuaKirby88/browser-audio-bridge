import { Context, Effect, Layer } from "effect";
import { ArtifactStore } from "../artifacts/store.js";
import { SensitiveDataRedactor } from "../artifacts/redactor.js";
import { normalizeAudio } from "../audio/codec.js";
import { durationMs } from "../audio/wav.js";
import { analyzeSignature } from "../audio/oracle.js";
import type { SessionId } from "../domain.js";
import {
  BlackboxBrowserControllerLive,
  BlackboxBrowserController,
} from "./browser/controller.js";
import {
  MicrophonePlaybackLive,
  MicrophonePlayback,
} from "./microphone/playback.js";
import {
  RenderedOutputCaptureLive,
  RenderedOutputCapture,
} from "./output-capture/capture.js";
import { PulseAudioRouterLive, PulseAudioRouter } from "./pulse/router.js";
import {
  BlackboxDependencyPreflight,
  BlackboxDependencyPreflightLive,
} from "./preflight.js";

export class BlackboxArtifactFactory extends Context.Tag(
  "BlackboxArtifactFactory",
)<
  BlackboxArtifactFactory,
  { create: (root: string, sessionId: SessionId) => ArtifactStore }
>() {}

export class BlackboxAudioCodec extends Context.Tag("BlackboxAudioCodec")<
  BlackboxAudioCodec,
  { normalize: typeof normalizeAudio; durationMs: typeof durationMs }
>() {}

export class BlackboxRedactorFactory extends Context.Tag(
  "BlackboxRedactorFactory",
)<BlackboxRedactorFactory, { create: () => SensitiveDataRedactor }>() {}

export class BlackboxReportBuilder extends Context.Tag("BlackboxReportBuilder")<
  BlackboxReportBuilder,
  { build: <A>(value: A) => A }
>() {}

export class BlackboxAudioOracle extends Context.Tag("BlackboxAudioOracle")<
  BlackboxAudioOracle,
  { analyze: typeof analyzeSignature }
>() {}

export const BlackboxArtifactFactoryLive = Layer.succeed(
  BlackboxArtifactFactory,
  BlackboxArtifactFactory.of({
    create: (root, sessionId) => new ArtifactStore(root, sessionId),
  }),
);
export const BlackboxAudioCodecLive = Layer.succeed(
  BlackboxAudioCodec,
  BlackboxAudioCodec.of({ normalize: normalizeAudio, durationMs }),
);
export const BlackboxRedactorFactoryLive = Layer.succeed(
  BlackboxRedactorFactory,
  BlackboxRedactorFactory.of({ create: () => new SensitiveDataRedactor() }),
);
export const BlackboxReportBuilderLive = Layer.succeed(
  BlackboxReportBuilder,
  BlackboxReportBuilder.of({ build: (value) => value }),
);
export const BlackboxAudioOracleLive = Layer.succeed(
  BlackboxAudioOracle,
  BlackboxAudioOracle.of({ analyze: analyzeSignature }),
);

export const BlackboxRuntimeLive = Layer.mergeAll(
  BlackboxDependencyPreflightLive,
  PulseAudioRouterLive,
  RenderedOutputCaptureLive,
  MicrophonePlaybackLive,
  BlackboxBrowserControllerLive,
  BlackboxArtifactFactoryLive,
  BlackboxAudioCodecLive,
  BlackboxRedactorFactoryLive,
  BlackboxReportBuilderLive,
  BlackboxAudioOracleLive,
);

export function runBlackboxOracle(
  wav: Buffer,
  expected: readonly number[],
  rejected?: readonly number[],
) {
  return Effect.runSync(
    Effect.gen(function* () {
      const oracle = yield* BlackboxAudioOracle;
      return rejected
        ? oracle.analyze(wav, expected, rejected)
        : oracle.analyze(wav, expected);
    }).pipe(Effect.provide(BlackboxAudioOracleLive)),
  );
}

export interface BlackboxRuntimeServices {
  readonly preflight: Context.Tag.Service<BlackboxDependencyPreflight>;
  readonly pulse: Context.Tag.Service<PulseAudioRouter>;
  readonly output: Context.Tag.Service<RenderedOutputCapture>;
  readonly microphone: Context.Tag.Service<MicrophonePlayback>;
  readonly browser: Context.Tag.Service<BlackboxBrowserController>;
  readonly artifacts: Context.Tag.Service<BlackboxArtifactFactory>;
  readonly codec: Context.Tag.Service<BlackboxAudioCodec>;
  readonly redactors: Context.Tag.Service<BlackboxRedactorFactory>;
  readonly reports: Context.Tag.Service<BlackboxReportBuilder>;
}
