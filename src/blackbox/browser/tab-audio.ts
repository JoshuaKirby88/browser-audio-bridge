import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserContext, CDPSession, Page } from "playwright";
import { errors } from "../../domain.js";
import { PcmOutputRecorder } from "../output-capture/capture.js";

const sampleRate = 48_000;
const samplesPerPacket = 960;
const packetLimit = 200;
const pollMs = 25;
const transportTimeoutMs = 5_000;
const startupTimeoutMs = 10_000;

// Inline the extension assets so the TypeScript build also packages the extension.
const extensionFiles = {
  "manifest.json": JSON.stringify({
    manifest_version: 3,
    name: "Browser Audio Bridge tab capture",
    version: "1.0",
    permissions: ["activeTab", "tabCapture", "offscreen"],
    background: { service_worker: "worker.js" },
    action: { default_title: "Capture the session tab" },
  }),
  "worker.js": `
let captureRequested = false;
let startup = { state: "starting", step: "waiting for the extension action" };

chrome.action.onClicked.addListener(async (tab) => {
  if (captureRequested) return;
  captureRequested = true;
  try {
    if (!Number.isInteger(tab.id)) throw new Error("The action did not target a tab");
    // Keep the target quiet even if its capture track stops before the browser closes.
    startup.step = "muting the tab";
    startup.step = "opening the offscreen document";
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["USER_MEDIA"],
      justification: "Capture the output of the Browser Audio Bridge session tab",
    });
    startup.step = "requesting the tab stream ID";
    const id = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
    startup.step = "starting the offscreen audio graph";
    startup = await chrome.runtime.sendMessage({ type: "start", id });
  } catch (error) {
    startup = { state: "failed", message: String(error) };
  }
});

globalThis.readPcm = () => startup.state === "running"
  ? chrome.runtime.sendMessage({ type: "read" })
  : startup;
`,
  "offscreen.html": `<!doctype html><title>Tab audio capture</title><script src="offscreen.js"></script>`,
  "offscreen.js": `
let stream;
let context;
let processor;
let failure;
const packets = [];

function fail(message) {
  failure ??= message;
  packets.length = 0;
  stream?.getTracks().forEach((track) => track.stop());
  context?.close().catch(() => {});
}

async function start(id) {
  stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: id } },
    video: false,
  });
  const [track] = stream.getAudioTracks();
  if (!track || track.readyState !== "live") throw new Error("The tab stream has no live audio track");
  track.addEventListener("ended", () => fail("The captured tab audio track ended"));
  // Tab capture suppresses local playback. A playback-sized buffer gives the
  // capture track room to cross the renderer boundary on busy hosts.
  context = new AudioContext({ sampleRate: ${sampleRate}, latencyHint: "playback", sinkId: { type: "none" } });
  if (context.sampleRate !== ${sampleRate}) throw new Error("Expected 48 kHz tab audio");
  await context.audioWorklet.addModule("pcm.js");
  // Pull the graph through a silent sink. The processor leaves every output sample at zero.
  processor = new AudioWorkletNode(context, "tab-pcm", {
    numberOfInputs: 2,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: "explicit",
    channelInterpretation: "speakers",
  });
  processor.addEventListener("processorerror", () => fail("The tab audio processor failed"));
  processor.port.onmessage = ({ data }) => {
    if (failure) return;
    if (data instanceof ArrayBuffer) packets.push(data);
    else fail("The bridge did not drain the tab audio buffer in time");
  };
  context.createMediaStreamSource(stream).connect(processor);
  // Keep the processor active and recording silence while the tab has no audio.
  const clock = context.createConstantSource();
  clock.offset.value = 0;
  clock.connect(processor, 0, 1);
  clock.start();
  processor.connect(context.destination);
  await context.resume();
  if (failure) throw new Error(failure);
  return { state: "running" };
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message.type === "start") {
    start(message.id).then(reply, (error) => {
      fail(String(error));
      reply({ state: "failed", message: failure });
    });
    return true;
  }
  if (message.type === "read") {
    if (failure) return reply({ state: "failed", message: failure });
    const batch = packets.splice(0);
    if (batch.length) processor.port.postMessage(batch.length);
    reply({
      state: "running",
      status: context.state + " at " + context.currentTime,
      packets: batch.map((bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)))),
    });
  }
});
`,
  "pcm.js": `
class TabPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.available = ${packetLimit};
    this.packet = new DataView(new ArrayBuffer(${samplesPerPacket * 2}));
    this.index = 0;
    this.port.onmessage = ({ data }) => { this.available += data; };
  }

  process(inputs, outputs) {
    if (!this.packet) return false;
    const channel = inputs[0][0];
    for (let i = 0; i < outputs[0][0].length; i++) {
      const value = Math.max(-1, Math.min(1, channel?.[i] ?? 0));
      this.packet.setInt16(this.index * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
      this.index++;
      if (this.index < ${samplesPerPacket}) continue;
      if (this.available === 0) {
        this.port.postMessage("overflow");
        this.packet = null;
        return false;
      }
      this.available--;
      this.port.postMessage(this.packet.buffer, [this.packet.buffer]);
      this.packet = new DataView(new ArrayBuffer(${samplesPerPacket * 2}));
      this.index = 0;
    }
    return true;
  }
}

registerProcessor("tab-pcm", TabPcm);
`,
};

type PcmBatch =
  | { state: "starting"; step: string }
  | { state: "running"; status: string; packets: string[] }
  | { state: "failed"; message: string };
type TabAudioWorkerScope = typeof globalThis & {
  readPcm?: () => PcmBatch | Promise<PcmBatch>;
};

async function within<T>(work: Promise<T>, ms: number, message: string) {
  const timer = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(ms, undefined, { signal: timer.signal }).then(() => {
        throw new Error(message);
      }),
    ]);
  } finally {
    timer.abort();
  }
}

export type TabAudioRecorder = Pick<PcmOutputRecorder, "capture" | "close">;

/** Call on the dedicated browser's initial localhost tab before loading the site. */
export async function openTabAudio(
  context: BrowserContext,
  page: Page,
): Promise<TabAudioRecorder> {
  const initialUrl = page.url();
  const bootstrap = new URL(initialUrl);
  if (
    bootstrap.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(bootstrap.hostname)
  )
    throw errors.output("tab capture must start on the local bootstrap page");

  let directory: string | undefined;
  let cdp: CDPSession | undefined;
  let extensionId: string | undefined;
  let captureFailure: Error | undefined;
  let closing: Promise<void> | undefined;
  let pump: Promise<void> | undefined;
  let lastPacketAt = performance.now();
  const stopped = new AbortController();
  const browser = context.browser();
  const isConnected = () => browser?.isConnected() ?? !page.isClosed();
  const pcm = new PcmOutputRecorder(() => {
    if (captureFailure) throw captureFailure;
    if (page.isClosed()) throw errors.output("captured tab closed");
  });

  const close = () => {
    closing ??= (async () => {
      stopped.abort();
      const captureSettled = pcm.close();
      try {
        if (cdp && extensionId && isConnected()) {
          await within(
            cdp.send("Extensions.uninstall", { id: extensionId }),
            transportTimeoutMs,
            "timed out removing the tab audio extension",
          ).catch((cause: unknown) => {
            if (isConnected()) throw cause;
          });
        }
      } finally {
        await cdp?.detach().catch(() => undefined);
        await Promise.all([pump, captureSettled]);
        if (directory)
          await rm(directory, { recursive: true, force: true, maxRetries: 3 });
      }
    })();
    return closing;
  };

  try {
    const pages = context.pages();
    if (pages.length !== 1 || pages[0] !== page)
      throw new Error("the browser context must contain only the session tab");
    const pageCdp = await context.newCDPSession(page);
    cdp = pageCdp;
    const { targetInfo } = await pageCdp.send("Target.getTargetInfo");
    if (browser) {
      cdp = await browser.newBrowserCDPSession();
      await pageCdp.detach();
    }

    const extensionDirectory = await mkdtemp(join(tmpdir(), "bab-tab-audio-"));
    directory = extensionDirectory;
    const files = await Promise.allSettled(
      Object.entries(extensionFiles).map(([name, contents]) =>
        writeFile(join(extensionDirectory, name), contents),
      ),
    );
    for (const file of files) if (file.status === "rejected") throw file.reason;
    const { id } = await within(
      cdp.send("Extensions.loadUnpacked", { path: extensionDirectory }),
      startupTimeoutMs,
      "timed out loading the tab audio extension",
    );
    extensionId = id;
    const workerUrl = `chrome-extension://${id}/worker.js`;
    const worker =
      context
        .serviceWorkers()
        .find((candidate) => candidate.url() === workerUrl) ??
      (await context.waitForEvent("serviceworker", {
        predicate: (candidate) => candidate.url() === workerUrl,
        timeout: startupTimeoutMs,
      }));
    // The worker target appears before its script registers the extension action.
    const waitForWorker = performance.now() + startupTimeoutMs;
    while (
      !(await within(
        worker.evaluate(
          () =>
            typeof (globalThis as TabAudioWorkerScope).readPcm === "function",
        ),
        transportTimeoutMs,
        "timed out checking the tab audio worker",
      ))
    ) {
      if (performance.now() >= waitForWorker)
        throw new Error("the tab audio worker did not initialize");
      await delay(pollMs);
    }

    // The extension action identifies Chromium's tab target, not the nested page target.
    const { targetInfos } = await cdp.send("Target.getTargets", {
      filter: [{ type: "tab" }, { exclude: true }],
    });
    const tabs = targetInfos.filter(
      (target) => target.browserContextId === targetInfo.browserContextId,
    );
    const [tab] = tabs;
    if (
      !targetInfo.browserContextId ||
      !tab ||
      tabs.length !== 1 ||
      page.url() !== initialUrl
    )
      throw new Error("could not identify the single session tab for capture");
    await within(
      cdp.send("Extensions.triggerAction", { id, targetId: tab.targetId }),
      startupTimeoutMs,
      "timed out starting capture on the session tab",
    );

    let startupStep = "waiting for the extension";
    const readPcm = async () => {
      const batch = await within(
        worker.evaluate(() => (globalThis as TabAudioWorkerScope).readPcm?.()),
        transportTimeoutMs,
        "timed out reading tab audio",
      );
      if (batch?.state === "failed") throw new Error(batch.message);
      if (batch?.state === "starting") {
        startupStep = batch.step;
        return false;
      }
      if (
        batch?.state !== "running" ||
        !Array.isArray(batch.packets) ||
        batch.packets.length > packetLimit
      )
        throw new Error("invalid tab audio batch");
      startupStep = batch.status;
      for (const packet of batch.packets) {
        if (packet.length !== 4 * Math.ceil((samplesPerPacket * 2) / 3))
          throw new Error("invalid tab audio packet");
        const bytes = Buffer.from(packet, "base64");
        if (bytes.length !== samplesPerPacket * 2)
          throw new Error("invalid tab audio packet");
        pcm.append(bytes);
      }
      if (!batch.packets.length) return false;
      lastPacketAt = performance.now();
      return true;
    };

    const deadline = performance.now() + startupTimeoutMs;
    while (!(await readPcm())) {
      if (performance.now() >= deadline)
        throw new Error(
          `the tab audio processor did not produce any samples (${startupStep})`,
        );
      await delay(pollMs);
    }

    pump = (async () => {
      while (!stopped.signal.aborted) {
        await delay(pollMs, undefined, { ref: false, signal: stopped.signal });
        await readPcm();
        if (performance.now() - lastPacketAt > transportTimeoutMs)
          throw new Error("the tab audio stream stopped delivering samples");
      }
    })().catch((cause: unknown) => {
      if (!stopped.signal.aborted)
        captureFailure = errors.output("tab audio capture stopped", {
          cause: String(cause),
        });
    });

    return { capture: (options) => pcm.capture(options), close };
  } catch (cause) {
    const cleanupError = await close().then(
      () => undefined,
      (error: unknown) => String(error),
    );
    throw errors.output("could not start Chromium tab audio capture", {
      cause: String(cause),
      ...(cleanupError ? { cleanupError } : {}),
    });
  }
}
