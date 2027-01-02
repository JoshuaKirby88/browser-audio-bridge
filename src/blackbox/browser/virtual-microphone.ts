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
  let source: AudioBufferSourceNode | undefined;
  let generation = 0;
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
      const options = {
        sampleRate: 48000,
        sinkId: { type: "none" as const },
      };
      const clock = new AudioContext(options);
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
      isRecording,
      async play(pcm: string, prerollMs: number) {
        const current = ++generation;
        if (!graph || !isRecording()) return false;
        const { clock, destination } = graph;
        const bytes = Uint8Array.from(atob(pcm), (character) =>
          character.charCodeAt(0),
        );
        const samples = new Int16Array(bytes.buffer);
        const audio = clock.createBuffer(1, samples.length, 48000);
        const channel = audio.getChannelData(0);
        for (let i = 0; i < samples.length; i++)
          channel[i] = samples[i]! / 32768;
        if (clock.state !== "running") await clock.resume();
        if (current !== generation || !isRecording()) return false;
        source = clock.createBufferSource();
        source.buffer = audio;
        source.connect(destination);
        const node = source;
        return new Promise<boolean>((resolve) => {
          node.onended = () => {
            node.disconnect();
            if (source === node) source = undefined;
            resolve(true);
          };
          node.start(clock.currentTime + prerollMs / 1000);
        });
      },
      stop() {
        generation++;
        if (source) source.stop();
      },
      async release() {
        active = false;
        generation++;
        source?.stop();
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
  isRecording(): boolean;
  play(pcm: string, prerollMs: number): Promise<boolean>;
  stop(): void;
}

export class BrowserMicrophone {
  private active: Pick<Frame, "evaluate">[] = [];
  constructor(
    private readonly page: { frames(): Pick<Frame, "evaluate">[] },
    private readonly key: string,
  ) {}

  async play(
    path: string,
    _sha256: string,
    durationMs: number,
    options: { prerollMs: number; timeoutMs: number },
    onStarted: (startedAt: string) => void,
    signal?: AbortSignal,
  ) {
    let timer: NodeJS.Timeout | undefined;
    let abort: (() => void) | undefined;
    const interrupted = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            errors.timeout("browser microphone playback", options.timeoutMs),
          ),
        options.timeoutMs,
      );
      abort = () => reject(errors.closed("microphone playback was cancelled"));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
    try {
      const samples = parseCanonicalWav(
        await Promise.race([readFile(path), interrupted]),
      );
      const pcm = Buffer.from(
        samples.buffer,
        samples.byteOffset,
        samples.byteLength,
      ).toString("base64");
      const discovery = Promise.all(
        this.page.frames().map(async (frame) => {
          const active = await frame
            .evaluate(
              (key) =>
                (
                  globalThis as unknown as Record<
                    string,
                    VirtualMicrophoneControl | undefined
                  >
                )[key]?.isRecording() === true,
              this.key,
            )
            .catch(() => false);
          return active ? frame : undefined;
        }),
      );
      const candidates = await Promise.race([discovery, interrupted]);
      const active = candidates.filter(
        (frame): frame is Pick<Frame, "evaluate"> => frame !== undefined,
      );
      if (!active.length)
        throw errors.action(
          "the site has not opened the browser test microphone",
        );
      if (signal?.aborted)
        throw errors.closed("microphone playback was cancelled");
      this.active = active;
      const startedAt = new Date().toISOString();
      onStarted(startedAt);
      const operations = active.map((frame) =>
        frame.evaluate(
          ({ key, pcm, preroll }) => {
            return (
              globalThis as unknown as Record<
                string,
                VirtualMicrophoneControl | undefined
              >
            )[key]?.play(pcm, preroll);
          },
          { key: this.key, pcm, preroll: options.prerollMs },
        ),
      );
      const responses = await Promise.race([
        Promise.all(operations),
        interrupted,
      ]);
      if (responses.some((response) => response !== true))
        throw errors.action(
          "the site closed its test microphone before playback",
        );
      return { startedAt, endedAt: new Date().toISOString(), durationMs };
    } catch (cause) {
      await this.close();
      throw isHarnessError(cause)
        ? cause
        : errors.microphonePlayback("browser microphone playback failed", {
            cause: String(cause),
          });
    } finally {
      if (timer) clearTimeout(timer);
      if (abort) signal?.removeEventListener("abort", abort);
      this.active = [];
    }
  }

  async close() {
    const active = this.active;
    this.active = [];
    const timer = new AbortController();
    try {
      await Promise.race([
        Promise.allSettled(
          active.map((frame) =>
            frame.evaluate(
              (key) =>
                (
                  globalThis as unknown as Record<
                    string,
                    VirtualMicrophoneControl | undefined
                  >
                )[key]?.stop(),
              this.key,
            ),
          ),
        ),
        delay(500, undefined, { signal: timer.signal }),
      ]);
    } finally {
      timer.abort();
    }
  }
}
