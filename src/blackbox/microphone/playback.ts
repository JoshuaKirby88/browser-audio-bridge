import { Context, Layer } from "effect";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { errors } from "../../domain.js";
import { terminate, type ProcessEvidence } from "../process.js";
import { pulseClientEnvironment } from "../pulse/environment.js";

export interface PlaybackEvidence {
  startedAt: string;
  endedAt: string;
  durationMs: number;
  inputSha256: string;
  sink: string;
  process: ProcessEvidence;
}
export const MAX_MICROPHONE_CLIP_MS = 120_000;
export const PLAYBACK_CLEANUP_BUDGET_MS = 2_100;
export function paplayArguments(sink: string, wavPath: string): string[] {
  return [`--device=${sink}`, "--latency-msec=50", wavPath];
}

export function validateMicrophoneDeadline(
  durationMs: number,
  options: { prerollMs: number; timeoutMs: number },
) {
  if (
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    durationMs > MAX_MICROPHONE_CLIP_MS ||
    durationMs + options.prerollMs + PLAYBACK_CLEANUP_BUDGET_MS >
      options.timeoutMs
  ) {
    throw errors.invalid(
      "microphone clip cannot complete within its deadline",
      {
        clipDurationMs: durationMs,
        prerollMs: options.prerollMs,
        timeoutMs: options.timeoutMs,
        maxClipDurationMs: MAX_MICROPHONE_CLIP_MS,
        cleanupBudgetMs: PLAYBACK_CLEANUP_BUDGET_MS,
        suggestion: "supply a shorter clip or a larger timeout",
      },
    );
  }
}

export class SessionMicrophonePlayback {
  private active: ChildProcess | undefined;
  private busy = false;
  private cancelled = false;
  private settled: Promise<void> | undefined;
  private markSettled: (() => void) | undefined;
  constructor(readonly sink: string) {}
  async play(
    canonicalWavPath: string,
    sha256: string,
    durationMs: number,
    options: { prerollMs: number; timeoutMs: number },
    onStarted: (startedAt: string) => void,
    signal?: AbortSignal,
  ): Promise<PlaybackEvidence> {
    if (this.busy)
      throw errors.microphoneBusy("microphone playback is already active");
    validateMicrophoneDeadline(durationMs, options);
    this.busy = true;
    const deadline = Date.now() + options.timeoutMs;
    this.settled = new Promise((resolve) => {
      this.markSettled = resolve;
    });
    try {
      try {
        await delay(options.prerollMs, undefined, { signal });
      } catch (error) {
        if (!signal?.aborted) throw error;
      }
      if (this.cancelled || signal?.aborted)
        throw errors.closed("microphone playback was cancelled");
      const args = paplayArguments(this.sink, canonicalWavPath),
        startedAt = new Date().toISOString();
      const child = spawn("paplay", args, {
        stdio: ["ignore", "ignore", "pipe"],
        detached: true,
        env: pulseClientEnvironment(),
      });
      this.active = child;
      onStarted(startedAt);
      const stderr: Buffer[] = [];
      child.stderr?.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
      const abort = () => {
        void terminate(child).catch(() => {});
      };
      signal?.addEventListener("abort", abort, { once: true });
      try {
        const result = await new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolve, reject) => {
          let timedOut = false,
            settled = false;
          const remainingMs = Math.max(
            1,
            deadline - Date.now() - PLAYBACK_CLEANUP_BUDGET_MS,
          );
          const timeout = setTimeout(() => {
            timedOut = true;
            void terminate(child).catch((cause) => {
              if (settled) return;
              settled = true;
              reject(
                errors.microphonePlayback(
                  "microphone playback timed out and could not be terminated",
                  { timeoutMs: options.timeoutMs, cause: String(cause) },
                ),
              );
            });
          }, remainingMs);
          child.once("error", (cause) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            reject(
              errors.dependency("paplay could not start", {
                check: "paplay",
                suggestion: "install PulseAudio client utilities",
                cause: String(cause),
              }),
            );
          });
          child.once("exit", (code, signal) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            if (timedOut)
              reject(errors.timeout("microphone playback", options.timeoutMs));
            else resolve({ code, signal });
          });
        });
        if (signal?.aborted)
          throw errors.closed("microphone playback was cancelled");
        const endedAt = new Date().toISOString();
        const process: ProcessEvidence = {
          command: "paplay",
          args,
          exitCode: result.code,
          signal: result.signal,
          stderr: Buffer.concat(stderr).toString().slice(-4000),
          startedAt,
          endedAt,
        };
        if (result.code !== 0)
          throw errors.microphonePlayback(
            "real-time microphone playback failed",
            { process },
          );
        return {
          startedAt,
          endedAt,
          durationMs,
          inputSha256: sha256,
          sink: this.sink,
          process,
        };
      } finally {
        signal?.removeEventListener("abort", abort);
        if (this.active === child) this.active = undefined;
      }
    } finally {
      this.busy = false;
      this.markSettled?.();
      this.markSettled = undefined;
    }
  }
  async close(): Promise<void> {
    this.cancelled = true;
    const child = this.active;
    if (child) {
      await terminate(child);
      if (this.active === child) this.active = undefined;
    }
    await this.settled;
    this.settled = undefined;
    this.busy = false;
  }
}
export class MicrophonePlayback extends Context.Tag("MicrophonePlayback")<
  MicrophonePlayback,
  { create: (sink: string) => SessionMicrophonePlayback }
>() {}
export const MicrophonePlaybackLive = Layer.succeed(
  MicrophonePlayback,
  MicrophonePlayback.of({
    create: (sink) => new SessionMicrophonePlayback(sink),
  }),
);
