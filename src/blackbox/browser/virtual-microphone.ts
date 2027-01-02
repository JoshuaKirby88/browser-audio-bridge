import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserContext, Frame } from "playwright";
import { parseCanonicalWav } from "../../audio/wav.js";
import { errors, isHarnessError } from "../../domain.js";

export async function installVirtualMicrophone(
  context: BrowserContext,
  approvedOrigins: readonly string[],
  key: string,
) {
  await context.addInitScript(initializeVirtualMicrophone, {
    approvedOrigins: [...approvedOrigins],
    key,
  });
}

export function initializeVirtualMicrophone({
  approvedOrigins,
  key,
  borrowed,
}: {
  approvedOrigins: string[];
  key: string;
  borrowed?: boolean;
}) {
  if (!/^https?:$/.test(location.protocol) || !navigator.mediaDevices) return;
  const media = navigator.mediaDevices;
  const approved = () => approvedOrigins.includes(globalThis.origin);
  if (borrowed && !approved()) return;
  const mediaControl = globalThis as unknown as Record<string, unknown>;
  if (mediaControl[key]) return;
  const savedDescriptor = {
    enumerateDevices: Object.getOwnPropertyDescriptor(
      media,
      "enumerateDevices",
    ),
    getUserMedia: Object.getOwnPropertyDescriptor(media, "getUserMedia"),
  };
  const enumerateDevices = media.enumerateDevices.bind(media);
  const getUserMedia = media.getUserMedia.bind(media);
  let active = true;
  let graph:
    | { clock: AudioContext; destination: MediaStreamAudioDestinationNode }
    | undefined;
  let camera: MediaStreamTrack | undefined;
  let paintTimer: ReturnType<typeof setInterval> | undefined;
  const videos = new Set<MediaStreamTrack>();
  // Schedule adjacent buffers on the audio clock, independent of CDP jitter.
  const scheduled = new Map<
    AudioBufferSourceNode,
    { ended: Promise<void>; finish(): void }
  >();
  let streamId: number | undefined;
  let nextStart = 0;
  let firstStart = 0;
  let preroll = 0;
  function stop() {
    streamId = undefined;
    for (const [node, pending] of scheduled) {
      node.stop();
      // A suspended context may never dispatch the ended event.
      pending.finish();
    }
  }
  const tracks = new Set<MediaStreamTrack>();
  function isRecording() {
    for (const track of tracks)
      if (track.readyState === "ended") tracks.delete(track);
    return tracks.size > 0;
  }

  function virtualDevice(
    kind: MediaDeviceKind,
    label: string,
  ): MediaDeviceInfo {
    const info = { kind, label, deviceId: "default", groupId: key };
    return { ...info, toJSON: () => info };
  }

  function checkDevice(
    constraints: boolean | MediaTrackConstraints | undefined,
  ) {
    const id =
      typeof constraints === "object" ? constraints.deviceId : undefined;
    if (typeof id !== "object" || Array.isArray(id) || id.exact === undefined)
      return;
    const choices = Array.isArray(id.exact) ? id.exact : [id.exact];
    if (!choices.includes("default"))
      throw new DOMException(
        "Only the virtual default device is available.",
        "NotFoundError",
      );
  }

  function blankVideoTrack() {
    if (!camera) {
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 360;
      const drawing = canvas.getContext("2d")!;
      drawing.fillStyle = "black";
      const paint = () => drawing.fillRect(0, 0, canvas.width, canvas.height);
      camera = canvas.captureStream(4).getVideoTracks()[0]!;
      paint();
      // WebRTC also needs frames when the image stays the same.
      paintTimer = setInterval(paint, 250);
    }
    const track = camera.clone();
    for (const ended of videos)
      if (ended.readyState === "ended") videos.delete(ended);
    videos.add(track);
    return track;
  }

  async function listVirtualDevices() {
    if (!active) return enumerateDevices();
    const outputs = (await enumerateDevices()).filter(
      (device) => device.kind === "audiooutput",
    );
    return approved()
      ? [
          virtualDevice("audioinput", "Browser Audio Bridge microphone"),
          virtualDevice("videoinput", "Browser Audio Bridge blank camera"),
          ...outputs,
        ]
      : outputs;
  }
  async function requestVirtualMedia(constraints: MediaStreamConstraints) {
    if (!active) return getUserMedia(constraints);
    if (!approved())
      throw new DOMException(
        "Origin is outside the browser audio session.",
        "NotAllowedError",
      );
    if (!constraints?.audio && !constraints?.video)
      throw new TypeError("At least one media track is required.");
    checkDevice(constraints.audio);
    checkDevice(constraints.video);
    if (!constraints.audio) return new MediaStream([blankVideoTrack()]);
    if (!graph) {
      // Use Chromium's playback clock. No signal is routed to the speakers.
      const clock = new AudioContext({
        sampleRate: 48000,
        latencyHint: "interactive",
      });
      const destination = clock.createMediaStreamDestination();
      // A MediaRecorder may wait for its first frame before firing start.
      // Provide silence while the application waits for the WAV.
      const carrier = clock.createConstantSource();
      carrier.offset.value = 0;
      carrier.connect(destination);
      carrier.start();
      graph = { clock, destination };
    }
    await graph.clock.resume();
    const track = graph.destination.stream.getAudioTracks()[0]!.clone();
    tracks.add(track);
    return new MediaStream(
      constraints.video ? [track, blankVideoTrack()] : [track],
    );
  }
  Object.defineProperty(media, "enumerateDevices", {
    configurable: true,
    writable: true,
    value: listVirtualDevices,
  });
  // WebRTC adapters wrap this method on the MediaDevices instance.
  Object.defineProperty(media, "getUserMedia", {
    configurable: true,
    writable: true,
    value: requestVirtualMedia,
  });
  if (!approved()) return;
  Object.defineProperty(globalThis, key, {
    configurable: true,
    value: {
      async begin(id: number, prerollMs: number) {
        if (!graph || !isRecording()) return false;
        stop();
        streamId = id;
        nextStart = 0;
        preroll = prerollMs / 1000;
        if (graph.clock.state !== "running") await graph.clock.resume();
        return streamId === id && isRecording();
      },
      async write(id: number, pcm: string) {
        if (streamId !== id || !graph || !isRecording()) return false;
        const { clock, destination } = graph;
        // Backpressure is based on audio time, even in a background tab
        // where timers may fire only once a second.
        while (
          scheduled.size &&
          (scheduled.size >= 64 ||
            nextStart - Math.max(firstStart, clock.currentTime) > 0.2)
        ) {
          await scheduled.values().next().value!.ended;
          if (streamId !== id || !isRecording()) return false;
        }
        const bytes = atob(pcm);
        const audio = clock.createBuffer(1, bytes.length / 2, 48000);
        const channel = audio.getChannelData(0);
        for (let i = 0; i < channel.length; i++) {
          const value =
            bytes.charCodeAt(i * 2) | (bytes.charCodeAt(i * 2 + 1) << 8);
          channel[i] = (value >= 32768 ? value - 65536 : value) / 32768;
        }
        const node = clock.createBufferSource();
        node.buffer = audio;
        node.connect(destination);
        const start = Math.max(nextStart, clock.currentTime + preroll);
        if (!nextStart) firstStart = start;
        nextStart = start + audio.duration;
        preroll = 0;
        let resolveEnded!: () => void;
        const ended = new Promise<void>((resolve) => {
          resolveEnded = resolve;
        });
        const finish = () => {
          node.onended = null;
          node.disconnect();
          scheduled.delete(node);
          resolveEnded();
        };
        node.onended = finish;
        scheduled.set(node, { ended, finish });
        node.start(start);
        return true;
      },
      async drain(id: number) {
        await Promise.all(
          Array.from(scheduled.values(), (pending) => pending.ended),
        );
        return streamId === id && isRecording();
      },
      stop(id: number) {
        if (streamId === id) stop();
      },
      async release() {
        active = false;
        stop();
        clearInterval(paintTimer);
        for (const track of [...tracks, ...videos]) track.stop();
        camera?.stop();
        for (const [name, wrapper] of [
          ["enumerateDevices", listVirtualDevices],
          ["getUserMedia", requestVirtualMedia],
        ] as const) {
          // If the site has wrapped the hook, the inactive hook delegates normally.
          if (media[name] !== wrapper) continue;
          const descriptor = savedDescriptor[name];
          if (descriptor) Object.defineProperty(media, name, descriptor);
          else Reflect.deleteProperty(media, name);
        }
        delete mediaControl[key];
        await graph?.clock.close();
      },
    },
  });
}

interface VirtualMicrophoneControl {
  begin(id: number, prerollMs: number): Promise<boolean>;
  write(id: number, pcm: string): Promise<boolean>;
  drain(id: number): Promise<boolean>;
  stop(id: number): void;
}

type MicrophoneFrame = Pick<Frame, "evaluate">;
type Controls = Record<string, VirtualMicrophoneControl | undefined>;

export class BrowserMicrophone {
  private sequence = 0;
  private current: { close(): Promise<void> } | undefined;

  constructor(
    private readonly page: { frames(): MicrophoneFrame[] },
    private readonly key: string,
  ) {}

  async stream(prerollMs = 40) {
    if (this.current)
      throw errors.microphoneBusy("microphone is already in use");
    const key = this.key;
    const id = ++this.sequence;
    const frames = this.page.frames();
    const timeoutMs = 5000 + prerollMs;
    const stopped = new AbortController();
    let closing: Promise<void> | undefined;
    const release = async () => {
      stopped.abort();
      const timer = new AbortController();
      try {
        await Promise.race([
          Promise.allSettled(
            frames.map((frame) =>
              frame.evaluate(
                ({ key, id }) =>
                  (globalThis as unknown as Controls)[key]?.stop(id),
                { key, id },
              ),
            ),
          ),
          delay(500, undefined, { signal: timer.signal }),
        ]);
      } finally {
        timer.abort();
        if (this.current === owner) this.current = undefined;
      }
    };
    const owner = { close: () => (closing ??= release()) };
    this.current = owner;
    async function run<T>(operation: Promise<T>): Promise<T> {
      const timer = new AbortController();
      const signal = AbortSignal.any([stopped.signal, timer.signal]);
      try {
        return await Promise.race([
          operation,
          delay(timeoutMs, undefined, { signal }).then(() => {
            throw errors.timeout("browser microphone stream", timeoutMs);
          }),
        ]);
      } catch (cause) {
        if (stopped.signal.aborted)
          throw errors.closed("microphone playback was cancelled");
        await owner.close();
        throw cause;
      } finally {
        timer.abort();
      }
    }
    const selected = await run(
      Promise.all(
        frames.map((frame) =>
          frame
            .evaluate(
              ({ key, id, prerollMs }) =>
                (globalThis as unknown as Controls)[key]?.begin(id, prerollMs),
              { key, id, prerollMs },
            )
            .catch(() => false),
        ),
      ),
    );
    const active = frames.filter((_, index) => selected[index]);
    if (!active.length) {
      await owner.close();
      throw errors.action("the site has not opened the browser microphone");
    }
    let busy = false;
    async function send(data?: string) {
      if (stopped.signal.aborted)
        throw errors.closed("microphone stream is closed");
      const results = await run(
        Promise.all(
          active.map((frame) =>
            frame.evaluate(
              ({ key, id, data }) => {
                const control = (globalThis as unknown as Controls)[key];
                return data ? control?.write(id, data) : control?.drain(id);
              },
              { key, id, data },
            ),
          ),
        ),
      );
      if (results.some((ok) => !ok)) {
        await owner.close();
        throw errors.action("the site closed its microphone during playback");
      }
    }

    async function transmit(pcm?: Buffer) {
      if (busy)
        throw errors.microphoneBusy("await the previous microphone write");
      busy = true;
      try {
        if (!pcm) return await send();
        if (!pcm.length || pcm.length % 2 || pcm.length > 96_000)
          throw errors.audio(
            "send up to one second of aligned mono PCM16 at 48 kHz",
          );
        // Short packets bound work on the page and let stop interrupt long files.
        const bytesPerPacket = 9600;
        for (let i = 0; i < pcm.length; i += bytesPerPacket) {
          await send(pcm.subarray(i, i + bytesPerPacket).toString("base64"));
        }
      } finally {
        busy = false;
      }
    }

    return {
      write: (pcm: Buffer) => transmit(pcm),
      drain: () => transmit(),
      close: owner.close,
    };
  }

  async play(
    path: string,
    _sha256: string,
    durationMs: number,
    options: { prerollMs: number; timeoutMs: number },
    onStarted: (startedAt: string) => void,
    signal?: AbortSignal,
  ) {
    const deadline = AbortSignal.timeout(options.timeoutMs);
    const interrupted = signal ? AbortSignal.any([deadline, signal]) : deadline;
    const initialSequence = this.sequence;
    const stop = () => {
      void this.close();
    };
    let stream: Awaited<ReturnType<BrowserMicrophone["stream"]>> | undefined;
    try {
      const samples = parseCanonicalWav(
        await readFile(path, { signal: interrupted }),
      );
      const pcm = Buffer.from(
        samples.buffer,
        samples.byteOffset,
        samples.byteLength,
      );
      interrupted.throwIfAborted();
      if (initialSequence !== this.sequence)
        throw errors.closed("microphone playback was cancelled");
      if (this.current)
        throw errors.microphoneBusy("microphone is already in use");
      interrupted.addEventListener("abort", stop, { once: true });
      stream = await this.stream(options.prerollMs);
      const startedAt = new Date().toISOString();
      onStarted(startedAt);
      for (let offset = 0; offset < pcm.length; offset += 96000)
        await stream.write(pcm.subarray(offset, offset + 96000));
      await stream.drain();
      interrupted.throwIfAborted();
      return { startedAt, endedAt: new Date().toISOString(), durationMs };
    } catch (cause) {
      if (deadline.aborted)
        throw errors.timeout("browser microphone playback", options.timeoutMs);
      if (interrupted.aborted)
        throw errors.closed("microphone playback was cancelled");
      throw isHarnessError(cause)
        ? cause
        : errors.microphonePlayback("browser microphone playback failed", {
            cause: String(cause),
          });
    } finally {
      interrupted.removeEventListener("abort", stop);
      await stream?.close();
    }
  }

  async close() {
    // Invalidate file reads that have not opened a stream yet.
    this.sequence++;
    await this.current?.close();
  }
}
