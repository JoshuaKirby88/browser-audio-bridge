import { randomUUID } from "node:crypto";
import { normalizeBrowserWav } from "./normalize.js";
import type { Frame } from "playwright";
import { TabResampler } from "./tab-resampler.js";
import { tabPcmWorklet, packetLimit } from "./tab-pcm.js";
import { errors, type HarnessError } from "../../domain.js";
import {
  PcmOutputRecorder,
  type PcmCaptureOptions,
} from "../output-capture/capture.js";
import { acquireChromeDebugger, type ChromeTab } from "./chrome-debugger.js";
import {
  BrowserMicrophone,
  initializeVirtualMicrophone,
} from "./virtual-microphone.js";

type BrowserTarget = { endpoint: string; targetId?: string | undefined };
const attached = new Set<string>();
const creditBatch = 10;

export async function attachBrowserAudio(
  target: BrowserTarget,
  url: URL,
  microphoneOrigins: readonly string[],
  microphoneEnabled = true,
) {
  let endpoint: URL;
  try {
    endpoint = new URL(target.endpoint);
  } catch {
    throw errors.invalid(
      "the browser target requires a local Chrome DevTools WebSocket URL",
    );
  }
  if (
    endpoint.protocol !== "ws:" ||
    !["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname) ||
    !endpoint.port ||
    endpoint.username ||
    endpoint.password
  )
    throw errors.invalid(
      "the browser target requires a local Chrome DevTools WebSocket URL",
    );

  const connection = await acquireChromeDebugger(endpoint.href);
  let tab: ChromeTab | undefined;
  let reservation: string | undefined;
  const micKey = "browserAudio_" + randomUUID();
  try {
    const { targetInfos } = await connection.browser.send<{
      targetInfos: { type: string; url: string; targetId: string }[];
    }>("Target.getTargets");
    const matches = targetInfos.filter(
      (info) =>
        info.type === "page" &&
        info.url === url.href &&
        (!target.targetId || info.targetId === target.targetId),
    );
    if (matches.length !== 1)
      throw errors.invalid(
        "select one already-open tab by its exact URL and, if needed, Chrome target ID",
      );

    const match = matches[0]!;
    const key = endpoint.href + ":" + match.targetId;
    if (attached.has(key))
      throw errors.invalid("this Chrome tab already has an audio session");
    attached.add(key);
    reservation = key;
    const selected = await connection.browser.attach(match.targetId);
    tab = selected;

    await selected.send("Page.enable");
    await selected.send("Runtime.enable");
    const world = "browserAudio_" + randomUUID();
    async function isolatedContext() {
      const { frameTree } = await selected.send<{
        frameTree: { frame: { id: string } };
      }>("Page.getFrameTree");
      const { executionContextId } = await selected.send<{
        executionContextId: number;
      }>("Page.createIsolatedWorld", {
        frameId: frameTree.frame.id,
        worldName: world,
      });
      if (
        (await selected.evaluate("location.origin", executionContextId)) !==
        url.origin
      )
        throw errors.output(
          "the selected tab is no longer on the capture origin",
        );
      return executionContextId;
    }
    await isolatedContext();
    const script = microphoneEnabled
      ? await selected.send<{ identifier: string }>(
          "Page.addScriptToEvaluateOnNewDocument",
          {
            source: `(${initializeVirtualMicrophone})(${JSON.stringify({ approvedOrigins: microphoneOrigins, key: micKey, borrowed: true })});`,
            runImmediately: true,
          },
        )
      : undefined;
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      try {
        if (script)
          await selected
            .send("Page.removeScriptToEvaluateOnNewDocument", {
              identifier: script.identifier,
            })
            .catch(() => {});
        const release = `globalThis[${JSON.stringify(micKey)}]?.release()`;
        if (script)
          await Promise.all(
            [...selected.contexts].map((id) =>
              selected.evaluate(release, id, 2000).catch(() => {}),
            ),
          );
        await selected.detach().catch(() => {});
      } finally {
        attached.delete(key);
        await connection.release();
      }
    }
    const microphone = new BrowserMicrophone(
      {
        frames: () =>
          [...selected.contexts].map((id) => ({
            evaluate: ((fn: (value: never) => unknown, value?: unknown) =>
              selected.evaluate(
                `(${fn})(${JSON.stringify(value)})`,
                id,
                125_000,
              )) as Frame["evaluate"],
          })),
      },
      micKey,
    );
    return {
      browser: {
        diagnostics: { console: [], pageErrors: [], networkFailures: [] },
        setDiagnosticSink() {},
        isUsable: () => !closed && selected.connected,
        close,
      },
      recorder: attachedRecorder(selected, url.origin, isolatedContext),
      microphone,
      normalize: (input: Buffer) =>
        normalizeBrowserWav(input, async (decode, encoded) =>
          selected.evaluate<string>(
            `(${decode})(${JSON.stringify(encoded)})`,
            await isolatedContext(),
            30000,
          ),
        ),
    };
  } catch (cause) {
    if (reservation) attached.delete(reservation);
    await tab?.detach().catch(() => {});
    await connection.release();
    throw cause;
  }
}

function attachedRecorder(
  tab: ChromeTab,
  origin: string,
  isolatedContext: () => Promise<number>,
) {
  const key = "browserCapture_" + randomUUID();
  const scope = `globalThis[${JSON.stringify(key)}]`;
  const binding = key + "_packet";
  let contextId: number | undefined;
  let lastPacketAt = 0;
  let unacknowledged = 0;
  let converter: TabResampler | undefined;
  let watchdog: NodeJS.Timeout | undefined;
  let closed = false;
  let failure: HarnessError | undefined;
  let onLost: ((cause?: HarnessError) => void) | undefined;
  let preparing: Promise<void> | undefined;
  const pcm = new PcmOutputRecorder(() => {
    if (failure) throw failure;
  });

  function lost(reason: unknown) {
    if (closed || failure) return;
    failure = errors.output("Chrome tab audio capture stopped", {
      cause: String(reason),
    });
    clearInterval(watchdog);
    onLost?.(failure);
  }

  // Chrome pushes packets from a private execution context. The page cannot
  // supply synthetic packets by invoking the binding in its own main world.
  tab.onEvent = ({ method, params }) => {
    if (closed || failure) return;
    if (
      method === "Target.detachedFromTarget" ||
      method === "Inspector.targetCrashed"
    )
      return lost("the attached tab closed");
    if (method === "Page.frameNavigated") {
      const frame = params?.frame as {
        parentId?: string;
        securityOrigin?: string;
      };
      if (!frame.parentId && frame.securityOrigin !== origin)
        return lost("the tab left the authorized site");
    }
    if (contextId === undefined) return;
    if (
      method === "Runtime.executionContextsCleared" ||
      (method === "Runtime.executionContextDestroyed" &&
        params?.executionContextId === contextId)
    )
      return lost("Chrome tab sharing ended on navigation");
    if (
      method !== "Runtime.bindingCalled" ||
      params?.name !== binding ||
      params.executionContextId !== contextId
    )
      return;
    const packet = params.payload;
    if (typeof packet !== "string" || !packet)
      return lost("Chrome tab sharing ended or overflowed");
    if (packet.startsWith("error:")) return lost(packet.slice(6, 256));
    const separator = packet.indexOf(":");
    const rate = Number(packet.slice(0, separator));
    if (
      !Number.isInteger(rate) ||
      rate < 8000 ||
      rate > 192000 ||
      separator < 1 ||
      packet.length > 50000
    )
      return lost("invalid Chrome audio packet");
    const bytes = Buffer.from(packet.slice(separator + 1), "base64");
    if (!bytes.length || bytes.length % 2)
      return lost("unaligned Chrome audio samples");
    converter ??= new TabResampler(rate);
    if (converter.rate !== rate)
      return lost(
        `Chrome changed the tab sample rate from ${converter.rate} to ${rate}`,
      );
    pcm.append(converter.convert(bytes));
    lastPacketAt = performance.now();
    // Return credits only after Node received the bytes, bounding the backlog
    // even when a busy tab or the debugger temporarily stops responding.
    if (++unacknowledged === creditBatch) {
      unacknowledged = 0;
      void tab
        .evaluate(`${scope}?.ack(${creditBatch})`, contextId, 5000)
        .catch(lost);
    }
  };

  async function stopSharing() {
    clearInterval(watchdog);
    watchdog = undefined;
    const id = contextId;
    contextId = undefined;
    if (id === undefined) return;
    await tab.evaluate(`${scope}?.stop()`, id, 2000).catch(() => {});
    await tab
      .send("Runtime.removeBinding", { name: binding }, 2000)
      .catch(() => {});
  }

  async function start(timeoutMs: number) {
    if (closed) throw errors.closed("attached capture closed");
    if (failure) throw failure;
    if (watchdog) return;
    const id = await isolatedContext();
    if (closed) throw errors.closed("attached capture closed");
    contextId = id;
    try {
      await tab.send("Runtime.addBinding", {
        name: binding,
        executionContextId: id,
      });
      await tab.send("Page.bringToFront");
      if (closed) throw errors.closed("attached capture closed");
      const params = {
        key,
        binding,
        origin,
        worklet: tabPcmWorklet,
        preferWorklet: process.platform === "darwin",
        packetLimit,
      };
      // The user still chooses the tab and grants audio in Chrome's picker.
      const response = await tab.send<{
        exceptionDetails?: {
          text: string;
          exception?: { description?: string };
        };
      }>(
        "Runtime.evaluate",
        {
          expression: `(${installCapture})(${JSON.stringify(params)})`,
          contextId: id,
          userGesture: true,
          awaitPromise: true,
          returnByValue: true,
        },
        timeoutMs,
      );
      if (response.exceptionDetails)
        throw new Error(
          response.exceptionDetails.exception?.description ??
            response.exceptionDetails.text,
        );
      if (closed) throw errors.closed("attached capture closed");
      if (failure) throw failure;
      lastPacketAt = performance.now();
      watchdog = setInterval(() => {
        if (performance.now() - lastPacketAt > 5000)
          lost("the Chrome audio stream stopped delivering samples");
      }, 1000).unref();
    } catch (cause) {
      await stopSharing();
      throw errors.output(
        "Chrome could not share audio from the selected tab",
        {
          cause: String(cause),
          retryable: !failure,
        },
      );
    }
  }

  return {
    prepare(timeoutMs: number) {
      preparing ??= start(timeoutMs).finally(() => {
        preparing = undefined;
      });
      return preparing;
    },
    timeline: pcm.timeline,
    onLost(callback: (cause?: HarnessError) => void) {
      onLost = callback;
      if (failure || !tab.connected) callback(failure);
    },
    capture: (options: PcmCaptureOptions) => pcm.capture(options),
    async close() {
      if (closed) return;
      closed = true;
      delete tab.onEvent;
      await Promise.all([pcm.close(), stopSharing()]);
    },
  };
}

// Serialized into a separate Chrome execution world in the selected tab.
async function installCapture({
  key,
  binding,
  origin,
  worklet,
  preferWorklet,
  packetLimit,
}: {
  key: string;
  binding: string;
  origin: string;
  worklet: string;
  preferWorklet: boolean;
  packetLimit: number;
}) {
  const scope = globalThis as unknown as Record<string, unknown>;
  const send = scope[binding] as (packet: string) => void;
  type Handle = { handle: string; origin?: string };
  const devices = navigator.mediaDevices as MediaDevices & {
    setCaptureHandleConfig(config: {
      handle: string;
      exposeOrigin?: boolean;
      permittedOrigins: string[];
    }): void;
  };
  let stream: MediaStream | undefined;
  let clock: AudioContext | undefined;
  let processor: AudioWorkletNode | undefined;
  let reader: ReadableStreamDefaultReader<AudioData> | undefined;
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    resolveReady();
    stream?.getTracks().forEach((track) => track.stop());
    processor?.port.close();
    void reader?.cancel().catch(() => {});
    delete scope[key];
    await clock?.close();
    devices.setCaptureHandleConfig?.({ handle: "", permittedOrigins: [] });
  };
  function fail(cause?: unknown) {
    if (closed) return;
    void stop().catch(() => {});
    const reason =
      cause instanceof Error
        ? cause.message
        : cause instanceof Event
          ? cause.type
          : "audio stream ended";
    send("error:" + reason.slice(0, 250));
  }
  let credits = packetLimit;
  scope[key] = {
    stop,
    ack(count: number) {
      if (processor) processor.port.postMessage(count);
      else credits += count;
    },
  };
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const packet = (data: ArrayBuffer, rate = 48000) => {
    send(rate + ":" + btoa(String.fromCharCode(...new Uint8Array(data))));
    resolveReady();
  };

  // Read the tab's own packets, including silence. A second live audio
  // clock would have to insert/drop samples whenever the two clocks drift.
  type Source = {
    readable: ReadableStream<AudioData>;
    discardedFrames?: number;
  };
  async function readTrack(source: Source) {
    reader = source.readable.getReader();
    while (!closed) {
      const { done, value } = await reader.read();
      if (done) break;
      try {
        if (source.discardedFrames)
          throw new Error(
            `Chrome discarded ${source.discardedFrames} captured audio frames`,
          );
        if (!credits || value.numberOfFrames > 16384)
          throw new Error("Chrome tab capture overflow");
        const channels = value.numberOfChannels;
        const samples = new Int16Array(value.numberOfFrames * channels);
        value.copyTo(samples, { format: "s16", planeIndex: 0 });
        const mono = new Int16Array(value.numberOfFrames);
        for (let i = 0; i < mono.length; i++) {
          let sum = 0;
          for (let channel = 0; channel < channels; channel++)
            sum += samples[i * channels + channel]!;
          mono[i] = Math.round(sum / channels);
        }
        credits--;
        packet(mono.buffer, value.sampleRate);
      } finally {
        value.close();
      }
    }
    fail();
  }

  try {
    if (location.origin !== origin || !devices.setCaptureHandleConfig)
      throw new Error(
        "This Chrome tab does not support verifiable self-capture",
      );
    devices.setCaptureHandleConfig({
      handle: key,
      exposeOrigin: true,
      permittedOrigins: [origin],
    });
    const shared = await devices.getDisplayMedia({
      video: { displaySurface: "browser", frameRate: { max: 1 } },
      audio: { restrictOwnAudio: false, echoCancellation: false },
      preferCurrentTab: true,
      selfBrowserSurface: "include",
      surfaceSwitching: "exclude",
      systemAudio: "exclude",
      monitorTypeSurfaces: "exclude",
    } as DisplayMediaStreamOptions);
    if (closed) {
      shared.getTracks().forEach((track) => track.stop());
      return;
    }
    stream = shared;
    const video = shared.getVideoTracks()[0] as MediaStreamTrack & {
      getCaptureHandle?(): Handle | null;
    };
    const handle = video?.getCaptureHandle?.();
    if (
      handle?.handle !== key ||
      handle.origin !== origin ||
      !shared.getAudioTracks().length
    )
      throw new Error("Choose this Chrome tab with tab audio enabled");
    for (const track of shared.getTracks())
      track.addEventListener("ended", fail, { once: true });
    const { MediaStreamTrackProcessor } = globalThis as unknown as {
      MediaStreamTrackProcessor?: new (options: {
        track: MediaStreamTrack;
        maxBufferSize: number;
      }) => Source;
    };
    let source: Source | undefined;
    if (MediaStreamTrackProcessor && !preferWorklet) {
      try {
        source = new MediaStreamTrackProcessor({
          track: shared.getAudioTracks()[0]!,
          maxBufferSize: packetLimit,
        });
      } catch {
        // Some browsers expose the processor only for video tracks.
      }
    }
    if (source) {
      void readTrack(source).catch(fail);
      await ready;
      if (closed) throw new Error("Chrome could not read shared tab audio");
      return;
    }
    // On macOS use the same continuously pulled, buffered audio graph
    // as standalone capture. Direct track reads can stall on hosted Macs.
    clock = new AudioContext({ sampleRate: 48000, latencyHint: "playback" });
    const input = clock.createMediaStreamSource(shared);
    const silence = clock.createConstantSource();
    silence.offset.value = 0;
    silence.start();
    const url = URL.createObjectURL(
      new Blob([worklet], { type: "text/javascript" }),
    );
    try {
      await clock.audioWorklet.addModule(url);
      if (closed) return;
      processor = new AudioWorkletNode(clock, "tab-pcm", {
        numberOfInputs: 2,
        outputChannelCount: [1],
        channelCount: 1,
        channelCountMode: "explicit",
        channelInterpretation: "speakers",
      });
    } finally {
      URL.revokeObjectURL(url);
    }
    processor.addEventListener("processorerror", fail);
    processor.port.onmessage = ({ data }) => {
      if (closed) return;
      if (!(data instanceof ArrayBuffer)) return fail();
      packet(data);
    };
    input.connect(processor);
    silence.connect(processor, 0, 1);
    // The worklet leaves the output silent while following the playback clock.
    processor.connect(clock.destination);
    await Promise.all([clock.resume(), ready]);
    if (closed) throw new Error("the browser audio stream ended");
  } catch (error) {
    await stop();
    throw error;
  }
}
