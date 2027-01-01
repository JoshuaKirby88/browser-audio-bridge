import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { errors } from "../domain.js";
import { parseCanonicalWav } from "./wav.js";

const run = promisify(execFile);
export type AudioProcessRunner = (
  executable: string,
  arguments_: readonly string[],
  options: { readonly timeout: number; readonly maxBuffer: number },
) => Promise<unknown>;
const runAudioProcess: AudioProcessRunner = async (
  executable,
  arguments_,
  options,
) => await run(executable, [...arguments_], options);
export async function ffmpegAvailable(): Promise<string> {
  try {
    const { stdout } = await run("ffmpeg", ["-version"], { timeout: 5000 });
    return stdout.split("\n")[0] ?? "ffmpeg";
  } catch {
    throw errors.dependency("ffmpeg executable is unavailable");
  }
}

export async function normalizeAudio(
  input: Buffer,
  timeoutMs = 15_000,
  runner: AudioProcessRunner = runAudioProcess,
  inputFormat?: "mp3",
): Promise<Buffer> {
  try {
    if (inputFormat) throw new Error("decode the declared input format");
    parseCanonicalWav(input);
    return input;
  } catch {
    /* convert */
  }
  const dir = await mkdtemp(join(tmpdir(), "browser-audio-codec-"));
  const source = join(dir, "input");
  const output = join(dir, "output.wav");
  try {
    await writeFile(source, input);
    await runner(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        ...(inputFormat ? ["-f", inputFormat] : []),
        "-protocol_whitelist",
        "file",
        "-i",
        source,
        "-ac",
        "1",
        "-ar",
        "48000",
        "-c:a",
        "pcm_s16le",
        output,
      ],
      { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
    );
    const bytes = await readFile(output);
    parseCanonicalWav(bytes);
    return bytes;
  } catch (cause) {
    if (
      cause &&
      typeof cause === "object" &&
      (cause as NodeJS.ErrnoException).code === "ENOENT"
    )
      throw errors.dependency("ffmpeg executable is unavailable", {
        check: "ffmpeg",
        suggestion: "install FFmpeg with pcm_s16le WAV support",
      });
    throw errors.conversion(
      `FFmpeg conversion failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
