import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { Context, Layer } from "effect";
import { chromium } from "playwright";
import { errors, isHarnessError } from "../domain.js";
import { runProcess } from "./process.js";
import { pulsePreflight } from "./pulse/router.js";

export interface BlackboxDependencyEvidence {
  readonly node: string;
  readonly platform: "linux";
  readonly pulse: Record<string, unknown>;
  readonly ffmpeg: string;
  readonly chromiumPath: string;
}
export interface BlackboxDependencyProbes {
  readonly platform: NodeJS.Platform;
  readonly nodeVersion: string;
  readonly pulse: typeof pulsePreflight;
  readonly run: typeof runProcess;
  readonly chromiumPath: () => string;
  readonly launchChromium: () => Promise<{ close(): Promise<void> }>;
}

export async function preflightBlackboxDependencies(
  probes: BlackboxDependencyProbes = liveDependencyProbes,
): Promise<BlackboxDependencyEvidence> {
  if (probes.platform !== "linux")
    throw errors.dependency("black-box audio requires Linux", {
      check: "platform",
      suggestion: "run on Linux with PulseAudio or pipewire-pulse",
    });
  if (Number(probes.nodeVersion.split(".")[0]) < 22)
    throw errors.dependency("Node.js 22 or newer is required", {
      check: "node",
      suggestion: "install Node.js 22 or newer",
    });

  const pulse = await probes.pulse();
  let ffmpeg: string;
  try {
    const evidence = await probes.run(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=48000:cl=mono",
        "-t",
        "0.01",
        "-c:a",
        "pcm_s16le",
        "-f",
        "wav",
        "-",
      ],
      { timeoutMs: 5_000 },
    );
    ffmpeg = `pcm_s16le wav (${evidence.stdout.length} bytes)`;
  } catch (cause) {
    throw errors.dependency("FFmpeg WAV/PCM normalization is unavailable", {
      check: "ffmpeg",
      suggestion: "install FFmpeg with pcm_s16le WAV support",
      cause: String(cause),
    });
  }

  const chromiumPath = probes.chromiumPath();
  try {
    await access(chromiumPath, constants.X_OK);
    const browser = await probes.launchChromium();
    await browser.close();
  } catch (cause) {
    throw errors.dependency("Playwright Chromium is unavailable", {
      check: "chromium",
      path: chromiumPath,
      suggestion:
        "run browser-audio-bridge install-browser and check Chromium sandbox support",
      cause: String(cause),
    });
  }
  return {
    node: probes.nodeVersion,
    platform: "linux",
    pulse,
    ffmpeg,
    chromiumPath,
  };
}

const liveDependencyProbes: BlackboxDependencyProbes = {
  platform: process.platform,
  nodeVersion: process.versions.node,
  pulse: pulsePreflight,
  run: runProcess,
  chromiumPath: () => chromium.executablePath(),
  launchChromium: () =>
    chromium.launch({
      headless: true,
      channel: "chromium",
      chromiumSandbox: process.env.BAB_CHROMIUM_SANDBOX !== "off",
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    }),
};

export class BlackboxDependencyPreflight extends Context.Tag(
  "BlackboxDependencyPreflight",
)<
  BlackboxDependencyPreflight,
  { check: typeof preflightBlackboxDependencies }
>() {}

export const BlackboxDependencyPreflightLive = Layer.succeed(
  BlackboxDependencyPreflight,
  BlackboxDependencyPreflight.of({
    check: async () => {
      try {
        return await preflightBlackboxDependencies();
      } catch (cause) {
        if (isHarnessError(cause)) throw cause;
        throw errors.dependency("black-box dependency preflight failed", {
          check: "preflight",
          cause: String(cause),
        });
      }
    },
  }),
);
