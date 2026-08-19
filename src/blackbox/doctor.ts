import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { errors, isHarnessError } from "../domain.js";
import { parseCanonicalWav, toneWav } from "../audio/wav.js";
import { runBlackboxOracle } from "./runtime.js";
import { runProcess } from "./process.js";
import { createSessionRoutes, type PulseRoutes } from "./pulse/router.js";
import { RenderedOutputRecorder } from "./output-capture/capture.js";

type Recorder = Pick<RenderedOutputRecorder, "start" | "capture" | "close">;
export interface DoctorLoopbackDependencies {
  readonly createRoutes: (id: string) => Promise<PulseRoutes>;
  readonly createRecorder: (source: string, spool: string) => Recorder;
  readonly play: (sink: string, wavPath: string) => Promise<void>;
  readonly normalize: (
    recordedPath: string,
    normalizedPath: string,
  ) => Promise<Buffer>;
  readonly analyze: typeof runBlackboxOracle;
}

const liveDoctorDependencies: DoctorLoopbackDependencies = {
  createRoutes: createSessionRoutes,
  createRecorder: (source, spool) => new RenderedOutputRecorder(source, spool),
  play: async (sink, wavPath) => {
    await runProcess(
      "paplay",
      [`--device=${sink}`, "--latency-msec=50", wavPath],
      { timeoutMs: 8_000 },
    );
  },
  normalize: async (recordedPath, normalizedPath) => {
    await runProcess(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        recordedPath,
        "-ac",
        "1",
        "-ar",
        "48000",
        "-c:a",
        "pcm_s16le",
        normalizedPath,
      ],
      { timeoutMs: 8_000 },
    );
    const normalized = await readFile(normalizedPath);
    parseCanonicalWav(normalized);
    return normalized;
  },
  analyze: runBlackboxOracle,
};

export async function doctorLoopback(
  dependencies: DoctorLoopbackDependencies = liveDoctorDependencies,
) {
  const id = `doctor-${process.pid}-${Date.now()}`;
  const root = await mkdtemp(resolve(tmpdir(), "bab-loopback-"));
  let routes: PulseRoutes | undefined;
  let recorder: Recorder | undefined;
  let primary: unknown;
  let result:
    | {
        ok: true;
        durationMs: number;
        oracle: ReturnType<typeof runBlackboxOracle>;
      }
    | undefined;
  try {
    const createdRoutes = await dependencyProbe(
      "pulse-loopback-routes",
      "verify module-null-sink is available and the Pulse server permits module loading",
      () => dependencies.createRoutes(id),
    );
    routes = createdRoutes;
    const createdRecorder = dependencies.createRecorder(
      createdRoutes.outputMonitor,
      resolve(root, "capture.raw"),
    );
    recorder = createdRecorder;
    await dependencyProbe(
      "pulse-loopback-capture",
      "install parec and verify the Pulse monitor source can be recorded",
      () => createdRecorder.start(),
    );
    const waiting = createdRecorder.capture({
      timeoutMs: 8_000,
      thresholdDb: -40,
      prerollMs: 100,
      trailingSilenceMs: 300,
      maxClipMs: 5_000,
    });
    // A later playback failure must not leave a capture rejection unobserved.
    void waiting.catch(() => undefined);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 300));
    const signalPath = resolve(root, "loopback.wav");
    await writeFile(signalPath, toneWav([440, 554, 659]), { mode: 0o600 });
    await dependencyProbe(
      "pulse-loopback-playback",
      "install paplay and verify the Pulse sink accepts real-time WAV playback",
      () => dependencies.play(createdRoutes.outputSink, signalPath),
    );
    const clip = await dependencyProbe(
      "pulse-loopback-capture",
      "verify parec remains running and the monitor source produces audio",
      () => waiting,
    );
    const recordedPath = resolve(root, "recorded.wav");
    const normalizedPath = resolve(root, "recorded-normalized.wav");
    await writeFile(recordedPath, clip.wav, { mode: 0o600 });
    const normalized = await dependencyProbe(
      "ffmpeg-normalization",
      "install FFmpeg with mono pcm_s16le WAV conversion support",
      () => dependencies.normalize(recordedPath, normalizedPath),
    );
    const oracle = await dependencyProbe(
      "pulse-loopback-signal",
      "verify Pulse routing is not muted and preserves the deterministic test signal",
      async () => dependencies.analyze(normalized, [440, 554, 659]),
    );
    if (!oracle.pass)
      throw errors.dependency("Pulse loopback signal verification failed", {
        check: "pulse-loopback-signal",
        suggestion:
          "verify Pulse routing is not muted and preserves the deterministic test signal",
        oracle,
      });
    result = { ok: true, durationMs: clip.durationMs, oracle };
  } catch (cause) {
    primary = cause;
  }

  const cleanupFailures: unknown[] = [];
  await recorder?.close().catch((cause) => cleanupFailures.push(cause));
  await routes?.release().catch((cause) => cleanupFailures.push(cause));
  await rm(root, { recursive: true, force: true }).catch((cause) =>
    cleanupFailures.push(cause),
  );
  if (primary) {
    const failure = asDependencyFailure(
      "pulse-loopback",
      "run doctor after fixing the reported Pulse/FFmpeg dependency",
      primary,
    );
    if (!cleanupFailures.length) throw failure;
    throw errors.dependency(failure.message, {
      ...failure.context,
      suppressed: cleanupFailures.map(structuredCause),
    });
  }
  if (cleanupFailures.length)
    throw errors.dependency("Pulse loopback cleanup failed", {
      check: "pulse-loopback-cleanup",
      suggestion:
        "stop stale Pulse clients and unload only the module IDs reported by doctor",
      causes: cleanupFailures.map(structuredCause),
    });
  return result!;
}

async function dependencyProbe<A>(
  check: string,
  suggestion: string,
  operation: () => Promise<A>,
): Promise<A> {
  try {
    return await operation();
  } catch (cause) {
    throw asDependencyFailure(check, suggestion, cause);
  }
}

function asDependencyFailure(
  check: string,
  suggestion: string,
  cause: unknown,
) {
  if (isHarnessError(cause) && cause._tag === "DependencyUnavailableError") {
    return errors.dependency(cause.message, {
      ...cause.context,
      check: cause.context.check ?? check,
      suggestion: cause.context.suggestion ?? suggestion,
      cause: structuredCause(cause),
    });
  }
  return errors.dependency(`${check} probe failed`, {
    check,
    suggestion,
    cause: structuredCause(cause),
  });
}

function structuredCause(cause: unknown): Record<string, unknown> {
  return cause instanceof Error
    ? {
        name: cause.name,
        message: cause.message,
        tag: (cause as { _tag?: string })._tag,
        context: (cause as { context?: Record<string, unknown> }).context,
      }
    : { name: "Error", message: String(cause) };
}
