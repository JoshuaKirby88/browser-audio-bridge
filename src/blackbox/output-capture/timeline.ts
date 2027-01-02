import { setTimeout as delay } from "node:timers/promises";
import { encodePcm16Wav } from "../../audio/wav.js";
import { errors } from "../../domain.js";
import type { PcmHistory } from "./capture.js";
import { bytesPerMs, WavRecording } from "./recording.js";

export const historyMs = 130_000;
const maxRanges = 12;

interface Range {
  fromMs?: number | undefined;
  toMs?: number | undefined;
}
export interface ListenOptions extends Range {
  lastMs?: number | undefined;
  nextMs?: number | undefined;
  waitMs?: number | undefined;
}
export interface StatusOptions extends Range {
  thresholdDb?: number | undefined;
}

function checkMs(
  name: string,
  value: number | undefined,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
) {
  if (
    value !== undefined &&
    (!Number.isSafeInteger(value) || value < min || value > max)
  )
    throw errors.invalid(`invalid ${name}`, { min, max });
}

export class AudioTimeline {
  private readonly subscribers = new Set<(pcm: Buffer) => void>();
  // One peak per millisecond lets an agent zoom in or change its threshold
  // without rescanning all the PCM, or committing to a silence threshold up front.
  private readonly peaks = new Uint16Array(historyMs);
  private closed = false;
  private opening: Promise<WavRecording> | undefined;
  private recording: WavRecording | undefined;
  private finishing:
    Promise<Awaited<ReturnType<WavRecording["finish"]>>> | undefined;

  constructor(
    private readonly history: PcmHistory,
    private readonly checkSource: () => void,
  ) {}

  private get startMs() {
    return Math.max(
      this.endMs - historyMs,
      Math.ceil(this.history.start / bytesPerMs),
    );
  }
  private get endMs() {
    return Math.floor(this.history.end / bytesPerMs);
  }

  append(chunk: Buffer) {
    if (this.closed) return;
    // Process batches incrementally so the ring never advances past frames
    // that still have to reach a recording or a live subscriber.
    const batch = 1000 * bytesPerMs;
    for (let start = 0; start < chunk.length; start += batch)
      this.appendBatch(chunk.subarray(start, start + batch));
  }

  private appendBatch(chunk: Buffer) {
    const previousMs = this.endMs;
    this.history.append(chunk);
    const endMs = this.endMs;
    if (previousMs === endMs) return;
    const pcm = this.history.read(previousMs * bytesPerMs, endMs * bytesPerMs);
    for (let ms = previousMs, offset = 0; ms < endMs; ms++) {
      let peak = 0;
      const end = offset + bytesPerMs;
      for (; offset < end; offset += 2)
        peak = Math.max(peak, Math.abs(pcm.readInt16LE(offset)));
      this.peaks[ms % historyMs] = peak;
    }
    this.recording?.append(pcm);
    for (const receive of this.subscribers) receive(pcm);
  }

  private ensureOpen() {
    this.checkSource();
    if (this.closed) throw errors.closed("audio timeline closed");
  }

  subscribe(receive: (pcm: Buffer) => void): () => void {
    this.ensureOpen();
    this.subscribers.add(receive);
    return () => this.subscribers.delete(receive);
  }

  private checkAvailable(fromMs: number) {
    if (fromMs < this.startMs)
      throw errors.clipLimit("audio expired from rolling history", {
        fromMs,
        startMs: this.startMs,
        endMs: this.endMs,
      });
  }

  status({
    fromMs = this.startMs,
    toMs = this.endMs,
    thresholdDb = -50,
  }: StatusOptions = {}) {
    this.ensureOpen();
    checkMs("fromMs", fromMs);
    checkMs("toMs", toMs);
    this.checkAvailable(fromMs);
    if (fromMs > toMs || toMs > this.endMs)
      throw errors.invalid("activity range outside available audio", {
        startMs: this.startMs,
        endMs: this.endMs,
      });
    if (!Number.isFinite(thresholdDb) || thresholdDb < -100 || thresholdDb > 0)
      throw errors.invalid("thresholdDb must be between -100 and 0");
    const threshold = 32767 * 10 ** (thresholdDb / 20);
    let resolutionMs = 10;
    let activeMs: [number, number][] = [];
    // Coarsen only if needed. An occupied bucket always survives, including
    // a brief click surrounded by silence. No samples are changed or removed.
    do {
      if (activeMs.length > maxRanges) resolutionMs *= 2;
      activeMs = [];
      for (let start = fromMs; start < toMs; start += resolutionMs) {
        const end = Math.min(start + resolutionMs, toMs);
        for (let ms = start; ms < end; ms++) {
          if (this.peaks[ms % historyMs]! < threshold) continue;
          const previous = activeMs.at(-1);
          if (previous && previous[1] === start) previous[1] = end;
          else activeMs.push([start, end]);
          break;
        }
        if (activeMs.length > maxRanges) break;
      }
    } while (activeMs.length > maxRanges);
    return {
      startMs: this.startMs,
      endMs: this.endMs,
      recording: !!this.recording && !this.recording.error,
      ...(this.recording && { recordingStartMs: this.recording.startMs }),
      ...(this.recording?.error && { recordingError: this.recording.error }),
      activity: { fromMs, toMs, thresholdDb, resolutionMs, activeMs },
    };
  }

  async listen(options: ListenOptions = {}, signal?: AbortSignal) {
    this.ensureOpen();
    const { lastMs, nextMs, fromMs, toMs } = options;
    checkMs("waitMs", options.waitMs, 0, 120_000);
    const waitMs = options.waitMs ?? (nextMs === undefined ? 0 : nextMs + 5000);
    checkMs("lastMs", lastMs, 1, historyMs);
    checkMs("nextMs", nextMs, 1, 120_000);
    checkMs("fromMs", fromMs);
    checkMs("toMs", toMs);
    if (toMs !== undefined && fromMs === undefined)
      throw errors.invalid("toMs requires fromMs");
    if (
      [lastMs, nextMs, fromMs].filter((value) => value !== undefined).length > 1
    )
      throw errors.invalid("use one of lastMs, nextMs or fromMs");
    const cursor = nextMs === undefined ? fromMs : this.endMs;
    const requestedEnd = nextMs === undefined ? toMs : this.endMs + nextMs;
    if (
      requestedEnd !== undefined &&
      cursor !== undefined &&
      (requestedEnd <= cursor || requestedEnd - cursor > historyMs)
    )
      throw errors.invalid(
        "listen range must be positive and at most 130000ms",
      );
    const deadline = performance.now() + waitMs;
    for (;;) {
      if (signal?.aborted) throw errors.closed("listen request cancelled");
      this.ensureOpen();
      const startMs = cursor ?? Math.max(0, this.endMs - (lastMs ?? 5000));
      const endMs = requestedEnd ?? this.endMs;
      this.checkAvailable(startMs);
      if (endMs > startMs && endMs <= this.endMs) {
        const pcm = this.history.read(startMs * bytesPerMs, endMs * bytesPerMs);
        return {
          wav: encodePcm16Wav(pcm),
          startMs,
          endMs,
          durationMs: endMs - startMs,
        };
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0)
        throw errors.noOutput("requested audio has not arrived", {
          startMs: this.startMs,
          endMs: this.endMs,
          waitMs,
        });
      await delay(Math.min(20, remaining));
    }
  }

  async startRecording(directory: string) {
    this.ensureOpen();
    if (this.recording || this.opening || this.finishing)
      throw errors.output("a recording is already in progress");
    this.opening = WavRecording.open(directory, () => this.endMs);
    try {
      this.recording = await this.opening;
    } catch (cause) {
      throw errors.artifact(`could not start recording: ${String(cause)}`);
    } finally {
      this.opening = undefined;
    }
    if (this.closed) throw errors.closed("audio timeline closed");
    return { startMs: this.recording.startMs };
  }

  get isRecording() {
    return !!this.recording;
  }

  async stopRecording() {
    const recording = this.recording;
    if (!recording) throw errors.output("no active recording");
    this.recording = undefined;
    // An explicit stop may arrive after a revoked share. Preserve the WAV,
    // but never present a partial capture as a successful full recording.
    let sourceFailure: string | undefined;
    if (!this.closed) {
      try {
        this.checkSource();
      } catch (cause) {
        sourceFailure = String(cause);
      }
    }
    this.finishing = recording.finish();
    try {
      const result = await this.finishing;
      if (sourceFailure)
        throw errors.output("audio source stopped during recording", {
          cause: sourceFailure,
          partial: result,
        });
      return result;
    } finally {
      this.finishing = undefined;
    }
  }

  async close() {
    this.closed = true;
    this.subscribers.clear();
    if (this.opening) await this.opening;
    if (this.recording) await this.stopRecording();
    else await this.finishing;
  }
}
