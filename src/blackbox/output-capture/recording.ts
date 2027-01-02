import { randomUUID } from "node:crypto";
import { open, rename, unlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { encodePcm16Wav, SAMPLE_RATE } from "../../audio/wav.js";
import { errors } from "../../domain.js";

export const bytesPerMs = (SAMPLE_RATE * 2) / 1000;
const maxRiffData = 0xffffffff - 36;
const maxBufferedBytes = 4 * 1024 * 1024;

// The audio clock cannot wait on disk. Queue writes in order and fail visibly
// on overload rather than dropping samples or growing an unbounded backlog.
export class WavRecording {
  private writes = Promise.resolve();
  private queued = 0;
  private written = 0;
  private failure: string | undefined;
  private constructor(
    private readonly file: FileHandle,
    private readonly path: string,
    readonly startMs: number,
  ) {}

  static async open(directory: string, nowMs: () => number) {
    const path = join(directory, `recording-${randomUUID()}.wav`);
    const file = await open(path + ".tmp", "wx", 0o600);
    return new WavRecording(file, path, nowMs());
  }

  get error() {
    return this.failure;
  }

  append(pcm: Buffer) {
    if (this.failure) return;
    if (this.written + this.queued + pcm.length > maxRiffData) {
      this.failure = "recording reached the WAV size limit";
      return;
    }
    if (this.queued + pcm.length > maxBufferedBytes) {
      this.failure = "disk could not keep up with recording";
      return;
    }
    const expectedOffset = this.written + this.queued;
    this.queued += pcm.length;
    this.writes = this.writes.then(async () => {
      try {
        if (this.written !== expectedOffset) return;
        await this.writeAt(pcm, 44 + this.written);
        this.written += pcm.length;
      } catch (cause) {
        this.failure = `recording write failed: ${String(cause)}`;
      } finally {
        this.queued -= pcm.length;
      }
    });
  }

  private async writeAt(buffer: Buffer, position: number) {
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesWritten } = await this.file.write(
        buffer,
        offset,
        buffer.length - offset,
        position + offset,
      );
      if (!bytesWritten) throw new Error("no progress writing recording");
      offset += bytesWritten;
    }
  }

  async finish() {
    try {
      await this.writes;
      const header = encodePcm16Wav(Buffer.alloc(0));
      header.writeUInt32LE(36 + this.written, 4);
      header.writeUInt32LE(this.written, 40);
      await this.file.truncate(44 + this.written);
      await this.writeAt(header, 0);
      await this.file.sync();
      await this.file.close();
      await rename(this.path + ".tmp", this.path);
    } catch (cause) {
      await this.file.close().catch(() => {});
      await unlink(this.path + ".tmp").catch(() => {});
      throw errors.artifact(`could not finalize recording: ${String(cause)}`);
    }
    const durationMs = this.written / bytesPerMs;
    const result = {
      path: this.path,
      startMs: this.startMs,
      endMs: this.startMs + durationMs,
      durationMs,
    };
    if (this.failure) throw errors.artifact(this.failure, { partial: result });
    return result;
  }
}
