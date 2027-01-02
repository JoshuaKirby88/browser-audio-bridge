import { Context, Layer } from "effect";
import { spawn, type ChildProcess } from "node:child_process";
import { errors } from "../../domain.js";
import { encodePcm16Wav } from "../../audio/wav.js";
import { terminate } from "../process.js";
import { pulseClientEnvironment } from "../pulse/environment.js";
import { AudioTimeline, historyMs } from "./timeline.js";
import { bytesPerMs } from "./recording.js";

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
export interface PcmCaptureOptions {
  timeoutMs: number;
  thresholdDb: number;
  prerollMs: number;
  trailingSilenceMs: number;
  maxClipMs: number;
  fromNow?: boolean;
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
  pcmOffset = 0,
) {
  const threshold = Math.pow(10, options.thresholdDb / 20) * 32767;
  let { scan, activityStart, lastActive } = state;
  for (; scan + FRAME_BYTES <= pcmOffset + pcm.length; scan += FRAME_BYTES) {
    let sum = 0;
    for (let i = scan; i < scan + FRAME_BYTES; i += 2) {
      const value = pcm.readInt16LE(i - pcmOffset);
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
            pcmOffset + pcm.length,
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
// Keep enough history for the maximum clip, preroll and trailing silence.
export class PcmHistory {
  private endOffset = 0;
  private readonly bytes: Buffer;
  // Reserve the partial millisecond at the head of a stream as well.
  constructor(size = (historyMs + 1) * bytesPerMs) {
    this.bytes = Buffer.allocUnsafe(size);
  }
  get end() {
    return this.endOffset;
  }
  get start() {
    return Math.max(0, this.end - this.bytes.length);
  }
  append(chunk: Buffer) {
    const tail = chunk.subarray(Math.max(0, chunk.length - this.bytes.length));
    const position =
      (this.end + chunk.length - tail.length) % this.bytes.length;
    const first = Math.min(tail.length, this.bytes.length - position);
    tail.copy(this.bytes, position, 0, first);
    tail.copy(this.bytes, 0, first);
    this.endOffset += chunk.length;
  }
  read(start: number, end: number): Buffer {
    if (start < this.start || end > this.end || end < start)
      throw errors.clipLimit(
        "capture no longer fits the rolling audio history",
      );
    const bytes = Buffer.allocUnsafe(end - start);
    const position = start % this.bytes.length;
    const first = Math.min(bytes.length, this.bytes.length - position);
    this.bytes.copy(bytes, 0, position, position + first);
    this.bytes.copy(bytes, first, 0, bytes.length - first);
    return bytes;
  }
}
export class PcmOutputRecorder {
  private cursor = 0;
  private settled: Promise<void> | undefined;
  private readonly history = new PcmHistory();
  private closed = false;
  readonly timeline: AudioTimeline;
  constructor(private readonly checkSource: () => void) {
    this.timeline = new AudioTimeline(this.history, checkSource);
  }
  append(chunk: Buffer) {
    if (!this.closed) this.timeline.append(chunk);
  }
  async capture(options: PcmCaptureOptions): Promise<CapturedRegion> {
    if (this.settled)
      throw errors.output("an output capture wait is already active");
    let markSettled!: () => void;
    this.settled = new Promise((resolve) => {
      markSettled = resolve;
    });
    try {
      const deadline = Date.now() + options.timeoutMs;
      if (options.fromNow) this.cursor = Math.ceil(this.history.end / 2) * 2;
      else if (this.cursor < this.history.start)
        this.cursor = Math.ceil(this.history.start / 2) * 2;
      let state: ActivityCursor = {
        activityStart: -1,
        lastActive: -1,
        scan: this.cursor,
      };
      while (Date.now() < deadline) {
        if (this.closed) throw errors.output("speaker recorder stopped");
        this.checkSource();
        const endOffset = this.history.end;
        if (endOffset >= state.scan + FRAME_BYTES) {
          const base = state.scan;
          const pcm = this.history.read(base, endOffset);
          const scanned = scanPcmActivity(
            pcm,
            Math.max(this.cursor, Math.ceil(this.history.start / 2) * 2),
            state,
            options,
            base,
          );
          state = scanned.state;
          if (scanned.completed) {
            const { start, end, durationMs } = scanned.completed;
            this.cursor = end;
            return {
              wav: encodePcm16Wav(this.history.read(start, end), RATE, 1),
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
      this.settled = undefined;
      markSettled();
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([this.settled, this.timeline.close()]);
  }
}
export class RenderedOutputRecorder {
  private child?: ChildProcess;
  private stderr = "";
  private spawnError?: Error;
  private readonly pcm = new PcmOutputRecorder(() => {
    if (this.child?.exitCode !== null || this.child.signalCode !== null)
      throw errors.output("speaker recorder stopped", { stderr: this.stderr });
  });
  readonly timeline = this.pcm.timeline;
  constructor(readonly source: string) {}
  async start(): Promise<void> {
    this.child = spawn(
      "parec",
      [
        `--device=${this.source}`,
        "--format=s16le",
        "--latency-msec=50",
        "--rate=48000",
        "--channels=1",
        "--raw",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        env: pulseClientEnvironment(),
      },
    );
    this.child.stdout?.on("data", (chunk: Buffer) => this.pcm.append(chunk));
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
  capture(options: PcmCaptureOptions): Promise<CapturedRegion> {
    return this.pcm.capture(options);
  }
  async close(): Promise<void> {
    const settled = this.pcm.close();
    await terminate(this.child);
    await settled;
  }
}
export class RenderedOutputCapture extends Context.Tag("RenderedOutputCapture")<
  RenderedOutputCapture,
  { create: (source: string) => RenderedOutputRecorder }
>() {}
export const RenderedOutputCaptureLive = Layer.succeed(
  RenderedOutputCapture,
  RenderedOutputCapture.of({
    create: (source) => new RenderedOutputRecorder(source),
  }),
);
