import { randomUUID } from "node:crypto";
import { chromium, type BrowserContext } from "playwright";
import { encodePcm16Wav, parseCanonicalWav } from "../../audio/wav.js";
import { errors } from "../../domain.js";
import { observeBrowser } from "./controller.js";
import { openTabAudio } from "./tab-audio.js";
import {
  BrowserMicrophone,
  installVirtualMicrophone,
} from "./virtual-microphone.js";

export function useBrowserAudio(backend?: "browser" | "pulse"): boolean {
  return backend
    ? backend === "browser"
    : process.platform === "darwin" || process.platform === "win32";
}

export async function launchPortableBrowser() {
  if (Number(process.versions.node.split(".")[0]) < 22)
    throw errors.dependency("Node.js 22 or newer is required");
  const executablePath = process.env.BAB_BROWSER_EXECUTABLE;
  const channels =
    process.platform === "win32"
      ? ["chrome", "msedge", "chromium"]
      : process.platform === "darwin"
        ? ["chrome", "chromium"]
        : ["chromium", "chrome"];
  const options = executablePath
    ? [{ executablePath }]
    : channels.map((channel) => ({ channel }));
  let failure: unknown;
  for (const selection of options) {
    try {
      return await chromium.launchPersistentContext("", {
        ...selection,
        headless: true,
        chromiumSandbox: process.env.BAB_CHROMIUM_SANDBOX !== "off",
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        ignoreDefaultArgs: ["--disable-extensions", "--mute-audio"],
        // Playwright owns a private debugging pipe and a fresh profile for this
        // process. Never attach this capability to a user's existing browser.
        args: [
          "--enable-unsafe-extension-debugging",
          "--autoplay-policy=no-user-gesture-required",
        ],
        env: Object.fromEntries(
          Object.entries(process.env).filter(([name]) =>
            /^(PATH|PATHEXT|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|SYSTEMROOT|SYSTEMDRIVE|WINDIR|TEMP|TMP|TMPDIR|LANG|LC_.+|TZ|XDG_.+|PLAYWRIGHT_BROWSERS_PATH|DBUS_SESSION_BUS_ADDRESS)$/i.test(
              name,
            ),
          ),
        ),
      });
    } catch (error) {
      failure = error;
    }
  }
  throw errors.dependency(
    "a compatible Chrome, Edge, or Playwright Chromium is required",
    {
      check: "chromium",
      cause: String(failure),
    },
  );
}

export async function openPortableAudio(origins: readonly string[]) {
  const context = await launchPortableBrowser();
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const key = `browserAudio_${randomUUID()}`;
    await installVirtualMicrophone(context, origins, key);
    // Start capture on the owned tab before loading the site so autoplay at
    // navigation is also observable. This request never leaves Chromium.
    const bootstrap = `http://127.0.0.1/bridge-start-${randomUUID()}`;
    await page.route(bootstrap, async (route) => {
      await route.fulfill({
        contentType: "text/html",
        body: "<title>Audio session</title>",
      });
    });
    await page.goto(bootstrap);
    await page.unroute(bootstrap);
    const recorder = await openTabAudio(context, page);
    return {
      browser: observeBrowser(context.browser(), context, page),
      recorder,
      microphone: new BrowserMicrophone(page, key),
      normalize: (input: Buffer) => normalizeBrowserWav(context, input),
    };
  } catch (cause) {
    await context.close().catch(() => {});
    throw cause;
  }
}

async function normalizeBrowserWav(
  context: BrowserContext,
  input: Buffer,
): Promise<Buffer> {
  try {
    parseCanonicalWav(input);
    return input;
  } catch {
    if (
      input.toString("ascii", 0, 4) !== "RIFF" ||
      input.toString("ascii", 8, 12) !== "WAVE"
    )
      throw errors.audio("browser microphone input must be a WAV file");
  }
  // Decode in a fresh helper page, away from the target website's scripts.
  const decoder = await context.newPage();
  try {
    const pcm = await decoder.evaluate(async (encoded) => {
      const input = Uint8Array.from(atob(encoded), (character) =>
        character.charCodeAt(0),
      );
      const offline = new OfflineAudioContext(1, 1, 48000);
      const audio = await offline.decodeAudioData(input.buffer);
      if (audio.duration > 120)
        throw new Error("WAV is longer than 120 seconds");
      const output = new Uint8Array(audio.length * 2);
      const samples = new Int16Array(output.buffer);
      const channels = Array.from(
        { length: audio.numberOfChannels },
        (_, index) => audio.getChannelData(index),
      );
      for (let i = 0; i < samples.length; i++) {
        const sample =
          channels.reduce((sum, channel) => sum + (channel[i] ?? 0), 0) /
          channels.length;
        samples[i] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
      }
      let binary = "";
      for (let i = 0; i < output.length; i += 8192)
        binary += String.fromCharCode(...output.subarray(i, i + 8192));
      return btoa(binary);
    }, input.toString("base64"));
    return encodePcm16Wav(Buffer.from(pcm, "base64"));
  } catch (cause) {
    throw errors.conversion("Chromium could not decode the WAV", {
      cause: String(cause),
    });
  } finally {
    await decoder.close().catch(() => {});
  }
}
