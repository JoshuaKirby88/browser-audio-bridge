import { once } from "node:events";
import { WebSocket } from "ws";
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
  const audioClient = new Client({ name: "agent", version: "1.0.0" });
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
      args: [cli, "mcp", "--legacy-tools"],
      cwd: consumer,
      env: environment,
      stderr: "inherit",
    });
    await client.connect(transport);
    await audioClient.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, "mcp"],
        cwd: consumer,
        env: environment,
        stderr: "inherit",
      }),
    );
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
      await Promise.all([client.close(), audioClient.close()]);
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

  it("records continuous sound in a standalone tab and finalizes on disconnect", async () => {
    const settings = {
      url: new URL("/noise", site.url).href,
      standalone: true,
      artifactRoot: join(root, "artifacts"),
    };
    const { sessionId } = await tool("connect", settings);
    await tool("start_recording", { sessionId });
    const clip = await tool("listen", { sessionId, nextMs: 1900 });
    const state = await tool("status", {
      sessionId,
      fromMs: clip.startMs,
      toMs: clip.endMs,
    });
    const activity = state.activity as { activeMs: [number, number][] };
    expect(
      activity.activeMs.reduce((sum, [start, end]) => sum + end - start, 0),
    ).toBeGreaterThan(1200);
    const { recording } = await tool("disconnect", { sessionId });
    const bytes = await readFile((recording as { path: string }).path);
    expect(parseCanonicalWav(bytes).length).toBeGreaterThanOrEqual(1900 * 48);
    const input = await tool("connect", {
      ...settings,
      listen: false,
      microphone: true,
    });
    const mic = { sessionId: input.sessionId };
    expect(await tool("status", mic)).toMatchObject({ listening: false });
    expect((await call("listen", mic)).isError).toBe(true);
    await tool("disconnect", mic);
  }, 30000);

  it("lets a harness inspect, save, stream and interrupt real tab audio through the eight public tools", async () => {
    const tools = await audioClient.listTools();
    expect(tools.tools).toHaveLength(8);
    const browser = await chromium.launchPersistentContext(
      join(root, "attached-notes"),
      {
        ...(process.env.BAB_BROWSER_EXECUTABLE
          ? { executablePath: process.env.BAB_BROWSER_EXECUTABLE }
          : { channel: process.platform === "linux" ? "chromium" : "chrome" }),
        headless: false,
        ignoreDefaultArgs: ["--mute-audio"],
        args: [
          "--remote-debugging-port=0",
          "--auto-select-tab-capture-source-by-title=Voice notes",
          "--autoplay-policy=no-user-gesture-required",
        ],
      },
    );
    const send = async (name: string, args: Record<string, unknown>) => {
      const result = await audioClient.callTool({ name, arguments: args });
      if (result.isError)
        throw new Error(name + " failed: " + JSON.stringify(result.content));
      return result.structuredContent as Record<string, unknown>;
    };
    const notes = await startPortableMcpSite();
    let peer: WebSocket | undefined;
    try {
      const page = browser.pages()[0]!;
      await page.goto(notes.url);
      const [port, socket] = (
        await readFile(
          join(root, "attached-notes", "DevToolsActivePort"),
          "utf8",
        )
      )
        .trim()
        .split("\n");
      const target = {
        url: page.url(),
        browserTarget: { endpoint: `ws://127.0.0.1:${port}${socket}` },
        artifactRoot: join(root, "artifacts"),
      };
      const { sessionId, live } = await send("connect", {
        ...target,
        live: true,
        microphone: true,
      });
      const connection = { sessionId };
      const { url, protocol } = live as { url: string; protocol: string };
      peer = new WebSocket(url, protocol);
      const packets: Buffer[] = [];
      const responses: string[] = [];
      peer.on("message", (data, binary) => {
        if (binary) packets.push(data as Buffer);
        else responses.push(data.toString());
      });
      await once(peer, "open");
      const { startMs } = await send("start_recording", connection);
      // Put a known pause inside a single media resource, independent of
      // how long it takes the browser to handle a second click.
      const tone = toneWav(prompts[0]).subarray(44);
      const sequence = encodePcm16Wav(
        Buffer.concat([tone, Buffer.alloc(1600 * 96), tone]),
      );
      await page.route("**/prompt/0", (route) =>
        route.fulfill({
          contentType: "audio/wav",
          body: sequence,
        }),
      );
      const play = page.getByRole("button", { name: "Play prompt" });
      await play.click();
      await page.waitForFunction(() => document.querySelector("audio")?.ended);
      await send("listen", { ...connection, nextMs: 450 });
      const status = await send("status", { ...connection, fromMs: startMs });
      expect(status.recording).toBe(true);
      const { activeMs } = status.activity as { activeMs: [number, number][] };
      expect(activeMs.length, JSON.stringify(status)).toBeGreaterThanOrEqual(2);
      expect(activeMs.length).toBeLessThanOrEqual(12);
      const second = activeMs.findIndex(
        ([from], i) =>
          i > 0 && Math.abs(from - activeMs[i - 1]![1] - 1600) < 150,
      );
      expect(second, JSON.stringify(status)).toBeGreaterThan(0);
      const saved = await send("stop_recording", connection);
      const reread = await audioClient.callTool({
        name: "listen",
        arguments: {
          ...connection,
          fromMs: startMs,
          toMs: saved.endMs,
          inline: true,
        },
      });
      const wav = await readFile(saved.path as string);
      expect(reread.content).toMatchObject([
        { type: "text" },
        { type: "audio", mimeType: "audio/wav", data: wav.toString("base64") },
      ]);
      // The stream begins before recording. Verify the complete recording
      // is present, then use the activity map to select each sound.
      expect(Buffer.concat(packets).includes(wav.subarray(44))).toBe(true);
      const beforeGap = activeMs[second - 1]![1];
      const afterGap = activeMs[second]![0];
      for (const [fromMs, toMs] of [
        [Math.max(startMs as number, beforeGap - 1200), beforeGap],
        [afterGap, Math.min(status.endMs as number, afterGap + 1200)],
      ]) {
        const clip = await send("listen", { ...connection, fromMs, toMs });
        const signature = analyzeSignature(
          await readFile(clip.path as string),
          prompts[0],
        );
        expect(signature.pass, JSON.stringify({ status, signature })).toBe(
          true,
        );
      }
      await page.getByRole("button", { name: "Connect microphone" }).click();
      await page.getByText("Microphone connected", { exact: true }).waitFor();
      await page.getByRole("button", { name: "Record", exact: true }).click();
      await page.getByText("Recorder active", { exact: true }).waitFor();
      await send("play_microphone", { ...connection, path: saved.path });
      await send("stop_microphone", connection);
      expect(await send("status", connection)).toMatchObject({
        microphone: { state: "stopped" },
      });
      const answer = toneWav(answers[1]).subarray(44);
      for (let offset = 0; offset < answer.length; offset += 9600)
        peer.send(answer.subarray(offset, offset + 9600));
      peer.send("drain");
      await expect
        .poll(() => responses, { timeout: 6000 })
        .toContain("drained");
      await page.getByRole("button", { name: "Stop" }).click();
      await page.getByText("Saved recording 1", { exact: true }).waitFor();
      expect(
        analyzeSignature(encodePcm16Wav(notes.decoded.get("0")!), answers[1])
          .pass,
      ).toBe(true);
      const closed = once(peer, "close");
      await send("disconnect", connection);
      await closed;
      expect(page.isClosed()).toBe(false);
      const listening = await send("connect", target);
      expect(listening.microphone).toBe(false);
      await expect(
        send("play_microphone", {
          sessionId: listening.sessionId,
          path: saved.path,
        }),
      ).rejects.toThrow("disabled");
      await page.goto("about:blank");
      await expect
        .poll(async () => {
          const state = await audioClient.callTool({
            name: "status",
            arguments: { sessionId: listening.sessionId },
          });
          return state.isError ? JSON.stringify(state.content) : "";
        })
        .toContain("Chrome tab audio capture stopped");
    } finally {
      peer?.terminate();
      await Promise.all([browser.close(), notes.close()]);
    }
  }, 45000);

  it("exchanges WebRTC audio with a tab opened by its own browser harness", async () => {
    const { sessionId: caller } = await tool("connect", {
      url: new URL("/call/caller", site.url).href,
      standalone: true,
      microphone: true,
      artifactRoot: join(root, "artifacts"),
    });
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
        // Only this disposable localhost fixture browser advertises numeric
        // ICE addresses. Hosted Macs cannot reliably resolve mDNS peers.
        ...(process.platform === "darwin"
          ? ["--disable-features=WebRtcHideLocalIpsWithMdns"]
          : []),
        "--autoplay-policy=no-user-gesture-required",
      ],
    });
    let receiver: unknown;
    let callerClosed = false;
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
      ({ sessionId: receiver } = await tool("connect", {
        microphone: true,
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
          await page.waitForFunction(
            () =>
              /^(Call connected|Fixture error)/.test(
                document.querySelector("#status")!.textContent ?? "",
              ),
            undefined,
            { timeout: 15_000 },
          );
          expect(await page.locator("#status").textContent()).toBe(
            "Call connected",
          );
        })(),
      ]).catch(async (cause: unknown) => {
        const diagnostic = await page.evaluate(() => {
          const peer = (window as unknown as { callPeer: RTCPeerConnection })
            .callPeer;
          const candidates = (sdp?: string) =>
            sdp
              ?.match(/^a=candidate:.*$/gm)
              ?.map((line) => (line.includes(".local") ? "mdns" : "numeric")) ??
            [];
          return {
            stage: document.querySelector("#status")?.textContent,
            visibility: document.visibilityState,
            connection: peer.connectionState,
            ice: peer.iceConnectionState,
            localCandidates: candidates(peer.localDescription?.sdp),
            remoteCandidates: candidates(peer.remoteDescription?.sdp),
            playback:
              document.querySelector<HTMLAudioElement>("#remote")?.readyState,
          };
        });
        const audio = await call("status", { sessionId: receiver });
        throw new Error(
          `WebRTC setup failed: ${JSON.stringify(diagnostic)} ${audio.isError ? JSON.stringify(audio.content) : ""}`,
          { cause },
        );
      });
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
      // Keep both microphones live and compare the opposite peer's speech
      // with what each tab actually rendered, including the long pause.
      const opening = parseCanonicalWav(site.speech.opening);
      const last = parseCanonicalWav(site.speech.finalWord);
      const answer = pausedAnswer(opening, last);
      const spoken = join(root, "paused.wav");
      const question = join(root, "prompt.wav");
      await Promise.all([
        writeFile(spoken, answer.wav),
        writeFile(question, site.speech.prompt),
      ]);
      const peers = [caller, receiver];
      await Promise.all(
        peers.map((sessionId) => tool("start_recording", { sessionId })),
      );
      await Promise.all([
        tool("play_microphone", {
          sessionId: caller,
          path: question,
          wait: true,
        }),
        tool("play_microphone", {
          sessionId: receiver,
          path: spoken,
          wait: true,
        }),
      ]);
      await tool("listen", { sessionId: caller, nextMs: 700 });
      const recorded = await Promise.all(
        peers.map(async (sessionId) => {
          const clip = await tool("stop_recording", { sessionId });
          return parseCanonicalWav(await readFile(clip.path as string));
        }),
      );
      const first = matchSpeech(opening, recorded[0]!, 0, 1200);
      expect(first.score).toBeGreaterThan(0.8);
      const expected = first.offsetMs + answer.finalWordMs;
      expect(
        matchSpeech(last, recorded[0]!, expected - 180, expected + 180).score,
      ).toBeGreaterThan(0.75);
      expect(matchSpeech(prompt, recorded[1]!, 0, 1200).score).toBeGreaterThan(
        0.8,
      );
      await tool("disconnect", { sessionId: receiver });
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
      await tool("finish_session", { sessionId: caller });
      callerClosed = true;
    } finally {
      try {
        // Preserve the original failure if the session already ended.
        await Promise.all(
          [callerClosed ? undefined : caller, receiver]
            .filter(Boolean)
            .map((sessionId) => call("finish_session", { sessionId })),
        );
      } finally {
        await agentBrowser.close();
      }
    }
  }, 60_000);
});
