import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { analyzeSignature } from "../../src/audio/oracle.js";
import {
  encodePcm16Wav,
  parseCanonicalWav,
  toneWav,
} from "../../src/audio/wav.js";
import { prompts, startPortableMcpSite } from "../support/portable-mcp-site.js";
import { matchSpeech, pausedAnswer } from "../support/speech.js";

const execute = promisify(execFile);
const answers = [
  [440, 659, 988],
  [554, 784, 880],
] as const;

function npm(args: string[], cwd: string) {
  // Node's Windows distribution places the npm CLI next to node.exe. Invoke
  // it with Node so arguments do not pass through the npm.cmd shell shim.
  const options = { cwd, timeout: 120_000 };
  if (process.platform === "win32") {
    const cli = join(
      dirname(process.execPath),
      "node_modules/npm/bin/npm-cli.js",
    );
    return execute(process.execPath, [cli, ...args], options);
  }
  return execute("npm", args, options);
}

describe("npm-installed browser MCP", () => {
  let root: string;
  let site: Awaited<ReturnType<typeof startPortableMcpSite>>;
  const client = new Client({ name: "portable-mcp-test", version: "1.0.0" });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "bab-portable-mcp-"));
    const consumer = join(root, "consumer");
    await mkdir(consumer);
    const { stdout } = await npm(
      ["pack", "--json", "--pack-destination", root],
      process.cwd(),
    );
    const [{ filename }] = JSON.parse(stdout) as [{ filename: string }];
    await writeFile(join(consumer, "package.json"), '{"private":true}');
    await npm(
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--prefer-offline",
        join(root, filename),
      ],
      consumer,
    );

    const installed = join(consumer, "node_modules", "browser-audio-bridge");
    const manifest = JSON.parse(
      await readFile(join(installed, "package.json"), "utf8"),
    ) as { bin: Record<string, string>; version: string };
    const cli = join(installed, manifest.bin["browser-audio-bridge"]!);
    const environment = Object.fromEntries(
      [
        "BAB_BROWSER_EXECUTABLE",
        "BAB_CHROMIUM_SANDBOX",
        "PLAYWRIGHT_BROWSERS_PATH",
      ].flatMap((key) => {
        const value = process.env[key];
        return value === undefined ? [] : [[key, value]];
      }),
    );

    site = await startPortableMcpSite();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cli, "mcp"],
      cwd: consumer,
      env: environment,
      stderr: "inherit",
    });
    await client.connect(transport);
    expect(client.getServerVersion()).toMatchObject({
      name: "browser-audio-bridge",
      version: manifest.version,
    });
    const start = (await client.listTools()).tools.find(
      ({ name }) => name === "start_session",
    );
    expect(start?.inputSchema.properties).toHaveProperty("audioBackend");
    expect(start?.inputSchema.required ?? []).not.toContain("audioBackend");
  }, 240_000);

  afterAll(async () => {
    try {
      await client.close();
    } finally {
      try {
        await site?.close();
      } finally {
        if (root)
          await rm(root, { recursive: true, force: true, maxRetries: 5 });
      }
    }
  });

  function call(name: string, args: Record<string, unknown>) {
    return client.callTool({ name, arguments: args });
  }

  async function tool(name: string, args: Record<string, unknown>) {
    const result = await call(name, args);
    if (result.isError)
      throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
    return result.structuredContent as Record<string, unknown>;
  }

  async function openSession(path = "/") {
    // Exercise default backend selection on macOS and Windows.
    const { sessionId } = await tool("start_session", {
      url: new URL(path, site.url).href,
      artifactRoot: join(root, "artifacts"),
      ...(process.platform === "linux" ? { audioBackend: "browser" } : {}),
    });
    return sessionId;
  }

  const button = (name: string) => ({ by: "role", role: "button", name });
  function controls(sessionId: unknown) {
    const text = (value: string) => ({ type: "textPresent", value });
    const click = (locator: object) =>
      tool("act_on_page", {
        sessionId,
        action: { type: "click", locator },
      });
    const waitForText = (value: string) =>
      tool("wait_for_page", { sessionId, condition: text(value) });
    return { click, waitForText, text };
  }

  async function capturePrompt(sessionId: unknown) {
    const { click } = controls(sessionId);
    const { operationId } = await tool("start_capture", {
      sessionId,
      options: {
        fromNow: true,
        trailingSilenceMs: 800,
        timeoutMs: 10_000,
      },
    });
    await click(button("Play prompt"));
    const captured = await tool("await_capture", { sessionId, operationId });
    return readFile(captured.path as string);
  }

  it("captures the target tab and supplies two WAVs to one open microphone stream", async () => {
    const sessionId = await openSession();
    const { click, text, waitForText } = controls(sessionId);
    await click(button("Connect microphone"));
    await waitForText("Microphone connected");
    await click({ by: "role", role: "link", name: "Open unrelated tab" });
    await expect.poll(site.isNoisePlaying, { timeout: 10_000 }).toBe(true);
    const silence = await tool("start_capture", {
      sessionId,
      // If the looping noise leaks into the capture, it must exceed the
      // clip limit before the wait can expire looking for trailing silence.
      options: {
        fromNow: true,
        maxClipMs: 600,
        trailingSilenceMs: 300,
        timeoutMs: 2500,
      },
    });
    const excluded = await call("await_capture", {
      sessionId,
      operationId: silence.operationId,
    });
    expect(excluded.isError, JSON.stringify(excluded.content)).toBe(true);
    expect(excluded.content).toMatchObject([
      {
        type: "text",
        text: expect.stringContaining('"error":"NoOutputAudioError"'),
      },
    ]);

    for (const slot of [0, 1] as const) {
      const other = slot === 0 ? 1 : 0;
      const speaker = analyzeSignature(
        await capturePrompt(sessionId),
        prompts[slot],
        prompts[other],
      );
      expect(
        speaker.pass,
        `Prompt ${slot + 1}: ${JSON.stringify(speaker)}`,
      ).toBe(true);

      const path = join(root, `answer-${slot}.wav`);
      await writeFile(path, toneWav(answers[slot]));
      await tool("inject_microphone_audio", {
        sessionId,
        input: {
          path,
          recording: {
            start: button("Record"),
            ready: text("Recorder active"),
            stop: button("Stop"),
            postrollMs: 150,
          },
        },
      });
      await waitForText(`Saved recording ${slot + 1}`);
      const upload = site.uploads.get(String(slot));
      expect(upload?.contentType).toMatch(/^audio\/webm/);
      expect(upload?.trackId).toBeTruthy();
      if (slot === 1)
        expect(upload?.trackId).toBe(site.uploads.get("0")?.trackId);
      const pcm = site.decoded.get(String(slot));
      expect(pcm?.length).toBeGreaterThan(0);
      const wav = encodePcm16Wav(pcm!);
      const microphone = analyzeSignature(wav, answers[slot], answers[other]);
      expect(
        microphone.pass,
        `Recording ${slot + 1}: ${JSON.stringify(microphone)}`,
      ).toBe(true);
    }

    expect(await tool("finish_session", { sessionId })).toMatchObject({
      status: "finished",
      routes: { moduleIds: [] },
    });
  }, 90_000);

  it("detects a lost final word and verifies the recorder fix with the same spoken answer", async () => {
    const prompt = parseCanonicalWav(site.speech.prompt);
    const opening = parseCanonicalWav(site.speech.opening);
    const finalWord = parseCanonicalWav(site.speech.finalWord);
    const { wav, finalWordMs } = pausedAnswer(opening, finalWord);
    const path = join(root, "spoken-answer.wav");
    await writeFile(path, wav);

    for (const variant of ["before", "after"]) {
      const sessionId = await openSession(`/speech/${variant}`);
      try {
        const { click, waitForText } = controls(sessionId);
        await click(button("Connect microphone"));
        await waitForText("Microphone connected");
        const rendered = parseCanonicalWav(await capturePrompt(sessionId));
        expect(
          matchSpeech(prompt, rendered, 0, 500).score,
          `${variant}: prompt`,
        ).toBeGreaterThan(0.8);

        await click(button("Record"));
        await waitForText("Recorder active");
        await tool("inject_microphone_audio", { sessionId, input: { path } });
        await waitForText("Saved recording 1");
        expect(site.uploads.get(variant)).toMatchObject({
          contentType: expect.stringMatching(/^audio\/webm/),
          stopReason: "silence",
        });
        const pcm = site.decoded.get(variant);
        expect(pcm?.length).toBeGreaterThan(0);
        const recording = parseCanonicalWav(encodePcm16Wav(pcm!));
        const first = matchSpeech(opening, recording, 0, 1000);
        expect(
          first.score,
          `${variant}: the first phrase survives`,
        ).toBeGreaterThan(0.8);
        const expectedWordMs = first.offsetMs + finalWordMs;
        const last = matchSpeech(
          finalWord,
          recording,
          expectedWordMs - 160,
          expectedWordMs + 160,
        );
        if (variant === "before")
          expect(
            last.score,
            "the original recorder ends before ‘tomorrow’",
          ).toBe(0);
        else
          expect(
            last.score,
            "the fixed recorder retains ‘tomorrow’",
          ).toBeGreaterThan(0.8);
      } finally {
        await tool("finish_session", { sessionId });
      }
    }
  }, 90_000);

  it("exchanges WebRTC audio with a tab opened by its own browser harness", async () => {
    const caller = await openSession("/call/caller");
    const profile = join(root, "agent-browser");
    const agentBrowser = await chromium.launchPersistentContext(profile, {
      ...(process.env.BAB_BROWSER_EXECUTABLE
        ? { executablePath: process.env.BAB_BROWSER_EXECUTABLE }
        : { channel: process.platform === "linux" ? "chromium" : "chrome" }),
      headless: false,
      ignoreDefaultArgs: ["--mute-audio"],
      args: [
        "--remote-debugging-port=0",
        "--auto-select-tab-capture-source-by-title=Browser call",
        "--autoplay-policy=no-user-gesture-required",
      ],
    });
    let receiver: unknown;
    try {
      const page = agentBrowser.pages()[0]!;
      const url = new URL("/call/receiver", site.url).href;
      await page.goto(url);
      await page.evaluate(() => {
        document.body.dataset.owner = "agent";
      });
      const originalMicrophone = await page.evaluate(() =>
        Object.hasOwn(navigator.mediaDevices, "getUserMedia"),
      );
      const [port, websocket] = (
        await readFile(join(profile, "DevToolsActivePort"), "utf8")
      )
        .trim()
        .split("\n");
      const endpoint = `ws://127.0.0.1:${port}${websocket}`;
      ({ sessionId: receiver } = await tool("start_session", {
        url,
        artifactRoot: join(root, "artifacts"),
        browserTarget: { endpoint },
      }));
      expect(await page.locator("body").getAttribute("data-owner")).toBe(
        "agent",
      );
      const prompt = parseCanonicalWav(site.speech.prompt);
      const { operationId } = await tool("start_capture", {
        sessionId: receiver,
        options: { fromNow: true, timeoutMs: 12_000, trailingSilenceMs: 1000 },
      });
      await page.getByRole("button", { name: "Play fixture audio" }).click();
      const firstClip = await tool("await_capture", {
        sessionId: receiver,
        operationId,
      });
      expect(
        matchSpeech(
          prompt,
          parseCanonicalWav(await readFile(firstClip.path as string)),
          0,
          750,
        ).score,
      ).toBeGreaterThan(0.85);
      await Promise.all([
        (async () => {
          const { click, waitForText } = controls(caller);
          await click(button("Connect call"));
          await waitForText("Call connected");
        })(),
        (async () => {
          await page.getByRole("button", { name: "Connect call" }).click();
          await page.getByText("Call connected", { exact: true }).waitFor();
        })(),
      ]);
      for (const [source, target, wav] of [
        [caller, receiver, site.speech.prompt],
        [receiver, caller, site.speech.opening],
      ] as const) {
        const { operationId } = await tool("start_capture", {
          sessionId: target,
          options: {
            fromNow: true,
            timeoutMs: 12_000,
            trailingSilenceMs: 1100,
            prerollMs: 450,
          },
        });
        const path = join(root, "call.wav");
        await writeFile(path, wav);
        await tool("inject_microphone_audio", {
          sessionId: source,
          input: { path },
        });
        const received = await tool("await_capture", {
          sessionId: target,
          operationId,
        }).catch(async (failure: unknown) => {
          const stats = await page.evaluate(async () => {
            const peer = (window as unknown as { callPeer: RTCPeerConnection })
              .callPeer;
            const values: unknown[] = [];
            (await peer.getStats()).forEach((row) => {
              if (
                row.kind === "audio" &&
                ["inbound-rtp", "outbound-rtp", "media-source"].includes(
                  row.type,
                )
              ) {
                values.push({
                  type: row.type,
                  packetsReceived: row.packetsReceived,
                  packetsSent: row.packetsSent,
                  audioEnergy: row.totalAudioEnergy,
                  samples: row.totalSamplesReceived,
                });
              }
            });
            return values;
          });
          throw new Error(
            `Capture on ${target === receiver ? "attached" : "owned"} peer failed: ${JSON.stringify(stats)}`,
            { cause: failure },
          );
        });
        const result = matchSpeech(
          parseCanonicalWav(wav),
          parseCanonicalWav(await readFile(received.path as string)),
          0,
          1100,
        );
        expect(result.score, JSON.stringify(result)).toBeGreaterThan(0.8);
      }
      await tool("finish_session", { sessionId: receiver });
      receiver = undefined;
      expect(page.isClosed()).toBe(false);
      expect(await page.locator("body").getAttribute("data-owner")).toBe(
        "agent",
      );
      expect(
        await page.evaluate(() =>
          Object.hasOwn(navigator.mediaDevices, "getUserMedia"),
        ),
      ).toBe(originalMicrophone);
    } finally {
      try {
        await Promise.all(
          [caller, receiver]
            .filter(Boolean)
            .map((sessionId) => tool("finish_session", { sessionId })),
        );
      } finally {
        await agentBrowser.close();
      }
    }
  }, 60_000);
});
