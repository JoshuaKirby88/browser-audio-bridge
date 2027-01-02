import { randomUUID } from "node:crypto";
import { chromium, type Frame, type Page } from "playwright";
import { normalizeBrowserWav } from "./normalize.js";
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

export async function openPortableAudio(
  origins: readonly string[],
  microphoneEnabled = true,
  listenEnabled = true,
) {
  const context = await launchPortableBrowser();
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const key = `browserAudio_${randomUUID()}`;
    if (microphoneEnabled)
      await installVirtualMicrophone(context, origins, key);
    const capture = listenEnabled ? await startCapture(page) : undefined;
    let unsubscribe: (() => void) | undefined;
    const recorder = {
      ...(capture ?? {
        async capture(): Promise<never> {
          throw errors.output("tab listening is disabled");
        },
      }),
      onLost(callback: () => void) {
        // Playwright supplies a Page to these listeners. Keep it out of
        // the session's error diagnostics.
        const ended = () => callback();
        const checkNavigation = (frame: Frame) => {
          if (
            frame === page.mainFrame() &&
            URL.parse(frame.url())?.origin !== origins[0]
          )
            callback();
        };
        page.once("close", ended);
        page.once("crash", ended);
        page.on("framenavigated", checkNavigation);
        unsubscribe = () => {
          page.off("close", ended);
          page.off("crash", ended);
          page.off("framenavigated", checkNavigation);
        };
        capture?.onLost(callback);
        if (page.isClosed()) callback();
        else checkNavigation(page.mainFrame());
      },
      async close() {
        unsubscribe?.();
        await capture?.close();
      },
    };
    return {
      browser: observeBrowser(context.browser(), context, page),
      recorder,
      microphone: new BrowserMicrophone(page, key),
      normalize: (input: Buffer) =>
        normalizeBrowserWav(input, async (decode, encoded) => {
          const decoder = await context.newPage();
          try {
            return await decoder.evaluate(decode, encoded);
          } finally {
            await decoder.close().catch(() => {});
          }
        }),
    };
  } catch (cause) {
    await context.close().catch(() => {});
    throw cause;
  }
}

async function startCapture(page: Page) {
  const context = page.context();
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
  return openTabAudio(context, page);
}
