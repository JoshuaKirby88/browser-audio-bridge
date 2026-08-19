import { Context, Layer } from "effect";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile, rm, stat } from "node:fs/promises";
import { openSync, closeSync } from "node:fs";
import { errors } from "../../domain.js";
import { encodePcm16Wav } from "../../audio/wav.js";
import { terminate } from "../process.js";
import { pulseClientEnvironment } from "../pulse/environment.js";

const RATE = 48000,
  FRAME_MS = 50,
  FRAME_BYTES = (RATE * 2 * FRAME_MS) / 1000;
export interface CapturedRegion {
  wav: Buffer;
  startMs: number;
  endMs: number;
  durationMs: number;
  thresholdDb: number;
}
export interface ActivityCursor {
  readonly scan: number;
  readonly activityStart: number;
  readonly lastActive: number;
}
export function scanPcmActivity(
  pcm: Buffer,
  cursor: number,
  state: ActivityCursor,
  options: {
    thresholdDb: number;
    prerollMs: number;
    trailingSilenceMs: number;
    maxClipMs: number;
  },
) {
  const threshold = Math.pow(10, options.thresholdDb / 20) * 32767;
  let { scan, activityStart, lastActive } = state;
  for (; scan + FRAME_BYTES <= pcm.length; scan += FRAME_BYTES) {
    let sum = 0;
    for (let i = scan; i < scan + FRAME_BYTES; i += 2) {
      const value = pcm.readInt16LE(i);
      sum += value * value;
    }
    const active = Math.sqrt(sum / (FRAME_BYTES / 2)) >= threshold;
    if (active) {
      if (activityStart < 0) activityStart = scan;
      lastActive = scan + FRAME_BYTES;
    }
    if (activityStart >= 0) {
      if ((lastActive - activityStart) / 96 > options.maxClipMs)
        throw errors.clipLimit(
          "rendered output exceeded maximum clip duration",
          {
            maxClipMs: options.maxClipMs,
          },
        );
      if (
        !active &&
        scan + FRAME_BYTES - lastActive >= options.trailingSilenceMs * 96
      ) {
        const start = Math.max(cursor, activityStart - options.prerollMs * 96),
          end = Math.min(
            pcm.length,
            lastActive + options.trailingSilenceMs * 96,
          );
        return {
          state: { scan: scan + FRAME_BYTES, activityStart, lastActive },
          completed: { start, end, durationMs: (end - start) / 96 },
        };
      }
    }
  }
  return { state: { scan, activityStart, lastActive } };
}
export class RenderedOutputRecorder {
  private child?: ChildProcess;
  private stderr = "";
  private spawnError?: Error;
  private cursor = 0;
  private waiting = false;
  private settled: Promise<void> | undefined;
  private markSettled: (() => void) | undefined;
  constructor(
    readonly source: string,
    readonly spoolPath: string,
  ) {}
  async start(): Promise<void> {
    const fd = openSync(this.spoolPath, "wx", 0o600);
    this.child = spawn(
      "parec",
      [
        `--device=${this.source}`,
        "--format=s16le",
        "--rate=48000",
        "--channels=1",
        "--raw",
      ],
      {
        stdio: ["ignore", fd, "pipe"],
        detached: true,
        env: pulseClientEnvironment(),
      },
    );
    closeSync(fd);
    this.child.stderr?.on(
      "data",
      (c) => (this.stderr = (this.stderr + String(c)).slice(-4000)),
    );
    this.child.on("error", (e) => {
      this.spawnError = e;
      this.stderr = String(e);
    });
    await new Promise((r) => setTimeout(r, 250));
    if (this.spawnError)
      throw errors.dependency("parec could not start", {
        check: "parec",
        suggestion: "install PulseAudio client utilities",
        cause: this.spawnError.message,
      });
    if (this.child.exitCode !== null)
      throw errors.output("continuous Pulse speaker recorder exited", {
        exitCode: this.child.exitCode,
        stderr: this.stderr,
      });
  }
  async capture(options: {
    timeoutMs: number;
    thresholdDb: number;
    prerollMs: number;
    trailingSilenceMs: number;
    maxClipMs: number;
  }): Promise<CapturedRegion> {
    if (this.waiting)
      throw errors.output("an output capture wait is already active");
    this.waiting = true;
    this.settled = new Promise((resolve) => {
      this.markSettled = resolve;
    });
    try {
      const deadline = Date.now() + options.timeoutMs;
      let state: ActivityCursor = {
        activityStart: -1,
        lastActive: -1,
        scan: this.cursor,
      };
      while (Date.now() < deadline) {
        if (this.child?.exitCode !== null)
          throw errors.output("speaker recorder stopped", {
            stderr: this.stderr,
          });
        const size = (await stat(this.spoolPath).catch(() => ({ size: 0 })))
          .size;
        if (size >= state.scan + FRAME_BYTES) {
          const pcm = await readFile(this.spoolPath);
          const scanned = scanPcmActivity(pcm, this.cursor, state, options);
          state = scanned.state;
          if (scanned.completed) {
            const { start, end, durationMs } = scanned.completed;
            this.cursor = end;
            return {
              wav: encodePcm16Wav(pcm.subarray(start, end), RATE, 1),
              startMs: start / 96,
              endMs: end / 96,
              durationMs,
              thresholdDb: options.thresholdDb,
            };
          }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw errors.noOutput("no rendered output activity before timeout", {
        timeoutMs: options.timeoutMs,
        thresholdDb: options.thresholdDb,
      });
    } finally {
      this.waiting = false;
      this.markSettled?.();
      this.markSettled = undefined;
    }
  }
  async close(): Promise<void> {
    await terminate(this.child);
    await this.settled;
    this.settled = undefined;
    await rm(this.spoolPath, { force: true });
  }
}
export class RenderedOutputCapture extends Context.Tag("RenderedOutputCapture")<
  RenderedOutputCapture,
  { create: (source: string, spool: string) => RenderedOutputRecorder }
>() {}
export const RenderedOutputCaptureLive = Layer.succeed(
  RenderedOutputCapture,
  RenderedOutputCapture.of({
    create: (s, p) => new RenderedOutputRecorder(s, p),
  }),
);
