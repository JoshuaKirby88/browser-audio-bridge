import { chromium } from "playwright";
import { expect, it } from "vitest";
import { analyzeSignature } from "../../src/audio/oracle.js";
import { pcmWav, toneWav } from "../../src/audio/wav.js";
import {
  BrowserMicrophone,
  installVirtualMicrophone,
} from "../../src/blackbox/browser/virtual-microphone.js";

it("interrupts queued PCM and streams the next answer through the same site recorder", async () => {
  const browser = await chromium.launch({
    ...(process.env.BAB_BROWSER_EXECUTABLE
      ? { executablePath: process.env.BAB_BROWSER_EXECUTABLE }
      : { channel: process.platform === "linux" ? "chromium" : "chrome" }),
    args: ["--autoplay-policy=no-user-gesture-required"],
  });
  try {
    const context = await browser.newContext();
    const origin = "http://127.0.0.1";
    await installVirtualMicrophone(context, [origin], "streamTest");
    const page = await context.newPage();
    await page.route(origin + "/", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<title>Recorder</title>",
      }),
    );
    await page.goto(origin);
    const microphone = new BrowserMicrophone(page, "streamTest");
    await expect(microphone.stream()).rejects.toMatchObject({
      _tag: "PageActionError",
    });
    const recorder = await page.evaluateHandle(async () => {
      const input = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(input);
      recorder.start();
      return recorder;
    });

    const stale = await microphone.stream(1000);
    await stale.write(toneWav([554], { toneMs: 100 }).subarray(44));
    const interrupted = stale.write(
      toneWav([554], { toneMs: 1000 }).subarray(44),
    );
    const check = expect(interrupted).rejects.toMatchObject({
      _tag: "SessionClosedError",
    });
    await expect(microphone.stream()).rejects.toMatchObject({
      _tag: "MicrophoneBusyError",
    });
    await stale.close();
    await check;

    const live = await microphone.stream();
    await stale.close();
    await expect(stale.write(Buffer.alloc(20))).rejects.toMatchObject({
      _tag: "SessionClosedError",
    });
    await expect(live.write(Buffer.alloc(13))).rejects.toMatchObject({
      _tag: "AudioValidationError",
    });
    const signature = [440, 659, 988];
    const pcm = toneWav(signature).subarray(44);
    const packet = 1920; // 20 ms of mono PCM16 at 48 kHz.
    for (let offset = 0; offset < pcm.length; offset += packet) {
      await live.write(pcm.subarray(offset, offset + packet));
    }
    await live.drain();
    await live.close();
    const recorded = await recorder.evaluate(async (recorder) => {
      const data = new Promise<Blob>((resolve) => {
        recorder.ondataavailable = (event) => resolve(event.data);
      });
      recorder.stop();
      const decoder = new OfflineAudioContext(1, 1, 48000);
      const decoded = await decoder.decodeAudioData(
        await (await data).arrayBuffer(),
      );
      return Array.from(decoded.getChannelData(0), (value) =>
        Math.round(value * 32767),
      );
    });
    const result = analyzeSignature(
      pcmWav(Int16Array.from(recorded)),
      signature,
    );
    expect(result.pass, JSON.stringify(result)).toBe(true);
  } finally {
    await browser.close();
  }
}, 20_000);
