import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { PcmOutputRecorder } from "../../src/blackbox/output-capture/capture.js";
import { parseCanonicalWav } from "../../src/audio/wav.js";

function samples(ms: number, value = 0) {
  const pcm = Buffer.alloc(ms * 96);
  for (let offset = 0; offset < pcm.length; offset += 2)
    pcm.writeInt16LE(value, offset);
  return pcm;
}

const directories: string[] = [];
async function privateDir() {
  const directory = await mkdtemp(join(tmpdir(), "bab-record-"));
  directories.push(directory);
  return directory;
}
afterEach(async () => {
  for (const path of directories.splice(0))
    await rm(path, { recursive: true, force: true });
});

describe("continuous tab audio", () => {
  it("preserves long pauses, steady noise and quiet audio across reads", async () => {
    const output = new PcmOutputRecorder(() => {});
    const { timeline } = output;
    const pcm = Buffer.concat([
      samples(60, 5000),
      samples(3000),
      samples(123, -1500),
      samples(37, 50),
    ]);
    output.append(pcm);
    expect(timeline.status()).toEqual({
      startMs: 0,
      endMs: 3220,
      recording: false,
      activity: {
        fromMs: 0,
        toMs: 3220,
        thresholdDb: -50,
        resolutionMs: 10,
        activeMs: [
          [0, 60],
          [3060, 3190],
        ],
      },
    });
    expect(
      timeline.status({ fromMs: 3060, toMs: 3220, thresholdDb: -60 }).activity
        .activeMs,
    ).toEqual([[3060, 3220]]);
    const first = await timeline.listen({ fromMs: 0, toMs: 100 });
    const rest = await timeline.listen({ fromMs: first.endMs });
    expect(
      Buffer.concat([first.wav.subarray(44), rest.wav.subarray(44)]).equals(
        pcm,
      ),
    ).toBe(true);
    expect((await timeline.listen({})).wav.subarray(44).equals(pcm)).toBe(true);
    expect(
      (await timeline.listen({ lastMs: 37 })).wav
        .subarray(44)
        .equals(samples(37, 50)),
    ).toBe(true);
    expect(
      (await timeline.listen({ fromMs: 60, toMs: 3060 })).wav
        .subarray(44)
        .equals(samples(3000)),
    ).toBe(true);
  });

  it("bounds fragmented activity, keeps brief impulses and supports zoom", () => {
    const output = new PcmOutputRecorder(() => {});
    const pcm = samples(4020);
    for (let ms = 0; ms < 4020; ms += 40) pcm.writeInt16LE(-32768, ms * 96);
    output.append(pcm);
    const { activeMs, resolutionMs } = output.timeline.status().activity;
    expect(activeMs.length).toBeLessThanOrEqual(12);
    expect(resolutionMs).toBeGreaterThan(10);
    for (let ms = 0; ms < 4020; ms += 40)
      expect(activeMs.some(([from, to]) => from <= ms && to > ms)).toBe(true);
    expect(
      output.timeline.status({ fromMs: 3970, toMs: 4020 }).activity.activeMs,
    ).toEqual([[4000, 4010]]);
  });

  it("allows pending reads to overlap streaming and closes pending requests", async () => {
    const output = new PcmOutputRecorder(() => {});
    const { timeline } = output;
    const parts: Buffer[] = [];
    const unsubscribe = timeline.subscribe((chunk) => parts.push(chunk));
    const pcm = samples(49, 12345);
    output.append(pcm.subarray(0, 99));
    const future = timeline.listen({ nextMs: 48 });
    const pending = timeline.listen({ fromMs: 1, waitMs: 500 });
    output.append(pcm.subarray(99));
    unsubscribe();
    expect((await future).wav.subarray(44).equals(pcm.subarray(96))).toBe(true);
    expect((await pending).endMs).toBe(49);
    const controller = new AbortController();
    const cancelled = timeline.listen({ nextMs: 1 }, controller.signal);
    controller.abort();
    await expect(cancelled).rejects.toThrow("cancelled");
    await expect(timeline.listen({ nextMs: 1, waitMs: 5 })).rejects.toThrow(
      "has not arrived",
    );
    output.append(samples(10));
    expect(Buffer.concat(parts).equals(pcm)).toBe(true);
    const next = timeline.listen({ nextMs: 100 });
    await output.close();
    await expect(next).rejects.toThrow("closed");
  });

  it("reports expired offsets, invalid ranges and device errors explicitly", async () => {
    let disconnected = false;
    const output = new PcmOutputRecorder(() => {
      if (disconnected) throw new Error("share stopped");
    });
    const { timeline } = output;
    output.append(Buffer.alloc(130000 * 96));
    output.append(samples(5, 800));
    output.append(Buffer.alloc(73));
    expect(timeline.status()).toMatchObject({ startMs: 5, endMs: 130005 });
    expect((await timeline.listen({ lastMs: 130000 })).durationMs).toBe(130000);
    expect(() => timeline.status({ fromMs: 0 })).toThrow("expired");
    await expect(timeline.listen({ fromMs: 0 })).rejects.toThrow("expired");
    await expect(timeline.listen({ fromMs: 5, lastMs: 1 })).rejects.toThrow(
      "use one",
    );
    await expect(timeline.listen({ fromMs: 6, toMs: 5 })).rejects.toThrow(
      "positive",
    );
    await expect(timeline.listen({ nextMs: 120001 })).rejects.toThrow("nextMs");
    await expect(timeline.listen({ lastMs: 130001 })).rejects.toThrow("lastMs");
    await expect(timeline.listen({ waitMs: 120001 })).rejects.toThrow("waitMs");
    const upcoming = timeline.listen({ nextMs: 3 });
    disconnected = true;
    await expect(upcoming).rejects.toThrow("share stopped");
  });

  it("atomically saves continuous WAVs without stopping concurrent reads", async () => {
    const output = new PcmOutputRecorder(() => {});
    const { timeline } = output;
    const dir = await privateDir();
    output.append(samples(20));
    const opening = timeline.startRecording(dir);
    await expect(timeline.startRecording(dir)).rejects.toThrow(
      "already in progress",
    );
    expect(await opening).toEqual({ startMs: 20 });
    expect(timeline.status()).toMatchObject({
      recording: true,
      recordingStartMs: 20,
    });
    const data = Buffer.concat([
      samples(180, 200),
      samples(2500),
      samples(920, 1500),
    ]);
    output.append(data.subarray(0, 125));
    output.append(data.subarray(125));
    expect((await timeline.listen({ lastMs: 5 })).durationMs).toBe(5);
    expect(
      (await readdir(dir)).filter((name) => name.endsWith(".wav")),
    ).toHaveLength(0);
    const save = timeline.stopRecording();
    output.append(samples(15, 1000));
    await expect(timeline.stopRecording()).rejects.toThrow("no active");
    const recording = await save;
    expect(recording).toMatchObject({
      startMs: 20,
      endMs: 3620,
      durationMs: 3600,
    });
    const wav = await readFile(recording.path);
    expect(wav.subarray(44).equals(data)).toBe(true);
    expect(parseCanonicalWav(wav).length).toBe(data.length / 2);
    if (process.platform !== "win32")
      expect((await stat(recording.path)).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toHaveLength(1);
    expect(timeline.status().recording).toBe(false);
  });

  it("seals recordings on shutdown and recovers from failed opens", async () => {
    const output = new PcmOutputRecorder(() => {});
    const dir = await privateDir();
    await expect(
      output.timeline.startRecording(join(dir, "absent")),
    ).rejects.toThrow("could not start");
    await output.timeline.startRecording(dir);
    const media = samples(10, 18000);
    output.append(media);
    await Promise.all([output.close(), output.close()]);
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/\.wav$/);
    expect(
      (await readFile(join(dir, files[0]!))).subarray(44).equals(media),
    ).toBe(true);
  });

  it("streams past the rolling history limit and preserves the first samples", async () => {
    const output = new PcmOutputRecorder(() => {});
    const dir = await privateDir();
    await output.timeline.startRecording(dir);
    const block = samples(1000);
    for (let i = 0; i < 135; i++) {
      block.writeInt16LE(i + 1, 0);
      output.append(block);
      await delay(1);
    }
    expect(output.timeline.status().startMs).toBe(5000);
    const recording = await output.timeline.stopRecording();
    expect(recording.durationMs).toBe(135000);
    const data = await readFile(recording.path);
    for (let i = 0; i < 135; i++)
      expect(data.readInt16LE(44 + i * 96000)).toBe(i + 1);
  });

  it("reports a partial WAV when sharing ends before stop", async () => {
    let sharing = true;
    const output = new PcmOutputRecorder(() => {
      if (!sharing) throw new Error("share ended");
    });
    const dir = await privateDir();
    await output.timeline.startRecording(dir);
    output.append(samples(100));
    sharing = false;
    await expect(output.timeline.stopRecording()).rejects.toMatchObject({
      context: {
        partial: { durationMs: 100, path: expect.stringMatching(/\.wav$/) },
      },
    });
    expect(await readdir(dir)).toHaveLength(1);
  });
});
