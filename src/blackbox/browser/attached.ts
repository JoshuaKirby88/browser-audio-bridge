import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Frame } from "playwright";
import { parseCanonicalWav } from "../../audio/wav.js";
import { errors } from "../../domain.js";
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
const pollMs = 25;

type CaptureControls = {
  start(): Promise<void>;
  read(): { state: string; packets: string[] };
  stop(): Promise<void>;
};

export async function attachBrowserAudio(
  target: BrowserTarget,
  url: URL,
  microphoneOrigins: readonly string[],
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
    const { identifier } = await selected.send<{ identifier: string }>(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `(${initializeVirtualMicrophone})(${JSON.stringify({ approvedOrigins: microphoneOrigins, key: micKey, borrowed: true })});`,
        runImmediately: true,
      },
    );
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      try {
        await selected
          .send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
          .catch(() => {});
        const release = `globalThis[${JSON.stringify(micKey)}]?.release()`;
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
      recorder: attachedRecorder(selected, url.origin),
      microphone,
      async normalize(input: Buffer) {
        parseCanonicalWav(input);
        return input;
      },
    };
  } catch (cause) {
    if (reservation) attached.delete(reservation);
    await tab?.detach().catch(() => {});
    await connection.release();
    throw cause;
  }
}

function attachedRecorder(tab: ChromeTab, origin: string) {
  const key = "browserCapture_" + randomUUID();
  const scope = `globalThis[${JSON.stringify(key)}]`;
  let active = false;
  let closed = false;
  let failure: Error | undefined;
  let pump: Promise<void> | undefined;
  const pcm = new PcmOutputRecorder(() => {
    if (failure) throw failure;
  });
  const read = () =>
    tab.evaluate<ReturnType<CaptureControls["read"]> | undefined>(
      `${scope}?.read()`,
    );
  function append(packets: string[]) {
    for (const packet of packets) pcm.append(Buffer.from(packet, "base64"));
  }

  async function start(timeoutMs: number) {
    if (closed || (await tab.evaluate("location.origin")) !== origin)
      throw errors.output(
        "the selected tab is no longer on the capture origin",
      );
    if (active && !failure) return;
    if (failure) {
      await pump;
      active = false;
      failure = undefined;
    }
    await tab.evaluate(
      `(${installCapture})(${JSON.stringify({ key, origin })})`,
    );
    if (closed) throw errors.closed("attached capture closed");
    await tab.send("Page.bringToFront");
    if (closed) throw errors.closed("attached capture closed");
    // Chrome still presents its native chooser. This starts the request in the authorized tab.
    await tab.send("Runtime.evaluate", {
      expression: `void ${scope}.start()`,
      userGesture: true,
    });
    const end = performance.now() + timeoutMs;
    let frames = 0;
    while (!closed && performance.now() < end) {
      const state = await read();
      if (!state || state.state === "closed") break;
      if (state.state === "running") {
        append(state.packets);
        frames += state.packets.length;
        if (frames < 2) {
          await delay(pollMs);
          continue;
        }
        active = true;
        pump = (async () => {
          while (!closed) {
            const batch = await read();
            if (!batch || batch.state !== "running")
              throw errors.output("Chrome tab audio sharing ended");
            append(batch.packets);
            await delay(pollMs, undefined, { ref: false });
          }
        })().catch((cause: unknown) => {
          if (!closed)
            failure = errors.output("Chrome tab audio capture stopped", {
              cause: String(cause),
            });
        });
        return;
      }
      if (state.state !== "pending" && state.state !== "ready")
        throw errors.output(
          "Chrome could not share audio from the selected tab",
          { cause: state.state, retryable: true },
        );
      await delay(pollMs);
    }
    throw errors.output(
      "select the connected Chrome tab and enable tab audio in Chrome’s sharing prompt",
      { retryable: true },
    );
  }
  return {
    prepare: start,
    capture: (options: PcmCaptureOptions) => pcm.capture(options),
    async close() {
      if (closed) return;
      closed = true;
      await pcm.close();
      await pump;
      await tab.evaluate(`${scope}?.stop()`, undefined, 2000).catch(() => {});
    },
  };
}

function installCapture({ key, origin }: { key: string; origin: string }) {
  const scope = globalThis as unknown as Record<
    string,
    CaptureControls | undefined
  >;
  if (scope[key]) return;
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
  let state = "ready";
  const packets: string[] = [];
  const stop = async () => {
    state = "closed";
    stream?.getTracks().forEach((track) => track.stop());
    if (clock?.state !== "closed") await clock?.close();
    devices.setCaptureHandleConfig?.({ handle: "", permittedOrigins: [] });
    packets.length = 0;
    delete scope[key];
  };
  scope[key] = {
    async start() {
      if (state === "running" || state === "pending" || state === "closed")
        return;
      state = "pending";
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
          video: { displaySurface: "browser" },
          audio: { restrictOwnAudio: false, echoCancellation: false },
          preferCurrentTab: true,
          selfBrowserSurface: "include",
          surfaceSwitching: "exclude",
          systemAudio: "exclude",
          monitorTypeSurfaces: "exclude",
        } as DisplayMediaStreamOptions);
        if ((state as string) === "closed") {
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
        clock = new AudioContext({
          sampleRate: 48_000,
          sinkId: { type: "none" },
        } as AudioContextOptions);
        const sink = clock.createScriptProcessor(2048, 1, 1);
        sink.onaudioprocess = ({ inputBuffer }) => {
          const pcm = new Int16Array(inputBuffer.length);
          const samples = inputBuffer.getChannelData(0);
          for (let i = 0; i < pcm.length; i++)
            pcm[i] = Math.round(
              Math.max(-32768, Math.min(32767, samples[i]! * 32768)),
            );
          if (packets.length < 100)
            packets.push(
              btoa(String.fromCharCode(...new Uint8Array(pcm.buffer))),
            );
          else void stop().catch(() => {});
        };
        clock.createMediaStreamSource(shared).connect(sink);
        // Keep a continuous PCM clock even when Chromium withholds silent input frames.
        const silence = clock.createConstantSource();
        silence.offset.value = 0;
        silence.connect(sink);
        silence.start();
        sink.connect(clock.destination);
        await clock.resume();
        state = "running";
        shared.getAudioTracks()[0]!.addEventListener(
          "ended",
          () => {
            void stop().catch(() => {});
          },
          { once: true },
        );
      } catch (error) {
        if ((state as string) === "closed") return;
        stream?.getTracks().forEach((track) => track.stop());
        await clock?.close().catch(() => {});
        state = String(error);
      }
    },
    read: () => ({ state, packets: packets.splice(0) }),
    stop,
  };
}
