import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startSpeakingFixture } from "../../fixtures/speaking-site/server.js";
import {
  readBlackboxScenario,
  runBlackboxScenario,
} from "../../src/blackbox/application.js";
import { analyzeSignature } from "../../src/audio/oracle.js";
import { normalizeAudio } from "../../src/audio/codec.js";
import { pulseDefaults } from "../../src/blackbox/pulse/router.js";
import {
  runBlackboxEffect,
  startBlackboxSession,
} from "../../src/blackbox/session.js";
import { encodePcm16Wav, toneWav } from "../../src/audio/wav.js";
import { writeFile } from "node:fs/promises";
import { BlackboxSessionDispatcher } from "../../src/blackbox/protocol.js";

const run = promisify(execFile);
describe("live black-box Pulse/Chromium", () => {
  it("captures A/B and delivers X/Y through native MediaRecorder with no cross-talk", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-blackbox-e2e-"));
    const defaults = await pulseDefaults();
    const fixture = await startSpeakingFixture({ mode: "blackbox" });
    try {
      const scenario = await readBlackboxScenario(
        "fixtures/speaking-site/scenarios/blackbox-two-turn.json",
      );
      const report = await runBlackboxScenario(
        fixture.url,
        { ...scenario, fixture: undefined },
        root,
      );
      expect(report.status).toBe("finished");
      expect(report.events.map((e) => e.sequence)).toEqual(
        report.events.map((_, i) => i + 1),
      );
      expect(report.events.some((e) => e.tag === "page.actionCompleted")).toBe(
        true,
      );
      const outputs = report.artifacts.filter(
        (a) =>
          a.kind === "audio" &&
          (a as any).metadata?.role.startsWith("rendered-output"),
      );
      expect(outputs).toHaveLength(2);
      expect(
        analyzeSignature(
          await readFile(outputs[0]!.path),
          [440, 554, 659],
          [784, 880, 988],
        ),
      ).toMatchObject({ pass: true, crossTurnMatch: false });
      expect(
        analyzeSignature(
          await readFile(outputs[1]!.path),
          [784, 880, 988],
          [440, 554, 659],
        ),
      ).toMatchObject({ pass: true, crossTurnMatch: false });
      const uploads = fixture.getUploads();
      const names = [...uploads.keys()].sort();
      expect(names).toEqual(["answer-1", "answer-2"]);
      const first = await normalizeAudio(uploads.get(names[0]!)!);
      const second = await normalizeAudio(uploads.get(names[1]!)!);
      expect(
        analyzeSignature(first, [440, 659, 988], [554, 784, 880]),
      ).toMatchObject({ pass: true, crossTurnMatch: false });
      expect(
        analyzeSignature(second, [554, 784, 880], [440, 659, 988]),
      ).toMatchObject({ pass: true, crossTurnMatch: false });
      expect(await pulseDefaults()).toEqual(defaults);
      const modules = (await run("pactl", ["list", "short", "modules"])).stdout;
      for (const id of report.routes.moduleIds)
        expect(modules).not.toMatch(new RegExp(`^${id}\\t`, "m"));
      const source = await readFile(
        "fixtures/speaking-site/public/app.js",
        "utf8",
      );
      expect(source).not.toMatch(
        /__SPEAKING_TEST_DRIVER__|exposeBinding|testid|uploadUrl|turnId|questionId/,
      );
      const runtimeSource = await readFile(
        "src/blackbox/browser/controller.ts",
        "utf8",
      );
      expect(runtimeSource).not.toMatch(
        /addInitScript|exposeBinding|use-fake-device-for-media-stream/,
      );
      expect(
        (await recursiveFiles(root)).filter((file) =>
          /\.speaker\.raw$|\.tmp$/.test(file),
        ),
      ).toEqual([]);
      const reportPath = (await recursiveFiles(root)).find((file) =>
        file.includes("json-session-report"),
      );
      expect(reportPath).toBeDefined();
      const reportBytes = await readFile(reportPath!);
      expect(JSON.parse(reportBytes.toString("utf8"))).toEqual(report);
      expect(createHash("sha256").update(reportBytes).digest("hex")).toBe(
        createHash("sha256")
          .update(Buffer.from(JSON.stringify(report, null, 2)))
          .digest("hex"),
      );
      await expect(
        run("pgrep", ["-f", "(parec|paplay).*--device=bab_"]),
      ).rejects.toBeDefined();
    } finally {
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 45_000);

  it("coordinates recording and playback without agent-turn silence", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-coordinated-recording-"));
    const fixture = await startSpeakingFixture({ mode: "blackbox" });
    const dispatcher = new BlackboxSessionDispatcher();
    try {
      const source = join(root, "answer.wav");
      const wav = toneWav([440, 659, 988]);
      await writeFile(source, wav);
      const { sessionId } = (await dispatcher.dispatch({
        method: "start_session",
        params: { url: fixture.url, artifactRoot: root },
      })) as { sessionId: string };
      const receipt = await dispatcher.dispatch({
        method: "inject_microphone_audio",
        params: {
          sessionId,
          input: {
            path: source,
            recording: {
              start: { by: "role", role: "button", name: "Start recording" },
              stop: { by: "role", role: "button", name: "Stop recording" },
            },
          },
        },
      });
      expect(receipt).toHaveProperty("audio");
      await dispatcher.dispatch({
        method: "wait_for_page",
        params: {
          sessionId,
          condition: { type: "textPresent", value: "Prompt 2 ready" },
        },
      });
      const uploaded = await normalizeAudio(
        fixture.getUploads().get("answer-1")!,
      );
      const signature = analyzeSignature(
        uploaded,
        [440, 659, 988],
        [554, 784, 880],
      );
      // The full round-trip test checks frequency margins. This test checks
      // the answer and the recording window, including Chromium's mic startup.
      expect(signature.observed).toEqual([440, 659, 988]);
      expect(signature.durationMs).toBeGreaterThan(900);
      expect(signature.durationMs).toBeLessThan(1300);
      const { durationMs } = await import("../../src/audio/wav.js");
      expect(durationMs(uploaded)).toBeLessThan(durationMs(wav) + 2000);
      const report = (await dispatcher.dispatch({
        method: "finish_session",
        params: { sessionId },
      })) as { events: { tag: string; timestampMs: number }[] };
      const start = report.events.find(
        (e) => e.tag === "page.actionCompleted",
      )!;
      const played = report.events.find(
        (e) => e.tag === "microphone.playbackStarted",
      )!;
      const ended = report.events.find(
        (e) => e.tag === "microphone.playbackEnded",
      )!;
      const stop = report.events.find(
        (e) =>
          e.tag === "page.actionStarted" && e.timestampMs > ended.timestampMs,
      )!;
      expect(played.timestampMs - start.timestampMs).toBeLessThan(2000);
      expect(stop.timestampMs - ended.timestampMs).toBeLessThan(1000);
    } finally {
      await dispatcher.close();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);

  it("isolates concurrent acoustic input/output and restores defaults", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-concurrent-"));
    const defaults = await pulseDefaults();
    const fixtureA = await startSpeakingFixture({
      mode: "blackbox",
      questions: [
        [440, 554, 659],
        [440, 554, 659],
      ],
    });
    const fixtureB = await startSpeakingFixture({
      mode: "blackbox",
      questions: [
        [784, 880, 988],
        [784, 880, 988],
      ],
    });
    const starts = await Promise.allSettled([
      startBlackboxSession({ url: fixtureA.url, artifactRoot: root }),
      startBlackboxSession({ url: fixtureB.url, artifactRoot: root }),
    ]);
    const rejected = starts.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (rejected) {
      await Promise.allSettled(
        starts
          .filter(
            (
              result,
            ): result is PromiseFulfilledResult<
              Awaited<ReturnType<typeof startBlackboxSession>>
            > => result.status === "fulfilled",
          )
          .map((result) => runBlackboxEffect(result.value.finish())),
      );
      await Promise.all([fixtureA.close(), fixtureB.close()]);
      await rm(root, { recursive: true, force: true });
      throw rejected.reason;
    }
    const a = (
        starts[0] as PromiseFulfilledResult<
          Awaited<ReturnType<typeof startBlackboxSession>>
        >
      ).value,
      b = (
        starts[1] as PromiseFulfilledResult<
          Awaited<ReturnType<typeof startBlackboxSession>>
        >
      ).value;
    try {
      expect(a.id).not.toBe(b.id);
      const [aOutput, bOutput] = await Promise.all([
        runBlackboxEffect(a.captureNextOutput({ timeoutMs: 10_000 })),
        runBlackboxEffect(b.captureNextOutput({ timeoutMs: 10_000 })),
      ]);
      expect(
        analyzeSignature(
          await readFile(aOutput.path),
          [440, 554, 659],
          [784, 880, 988],
        ),
      ).toMatchObject({ pass: true, crossTurnMatch: false });
      expect(
        analyzeSignature(
          await readFile(bOutput.path),
          [784, 880, 988],
          [440, 554, 659],
        ),
      ).toMatchObject({ pass: true, crossTurnMatch: false });
      const click = (name: string) => ({
        type: "click" as const,
        locator: {
          by: "role" as const,
          role: "button",
          name,
        },
      });
      await Promise.all([
        runBlackboxEffect(a.act(click("Start recording"))),
        runBlackboxEffect(b.act(click("Start recording"))),
      ]);
      const answerA = join(root, "concurrent-a.wav");
      const answerB = join(root, "concurrent-b.wav");
      await Promise.all([
        writeFile(answerA, toneWav([440, 659, 988]), { mode: 0o600 }),
        writeFile(answerB, toneWav([554, 784, 880]), { mode: 0o600 }),
      ]);
      await Promise.all([
        runBlackboxEffect(a.playMicrophone({ path: answerA })),
        runBlackboxEffect(b.playMicrophone({ path: answerB })),
      ]);
      await Promise.all([
        runBlackboxEffect(a.act(click("Stop recording"))),
        runBlackboxEffect(b.act(click("Stop recording"))),
      ]);
      await Promise.all([
        runBlackboxEffect(
          a.waitForPage({ type: "textPresent", value: "Answer 1 saved" }),
        ),
        runBlackboxEffect(
          b.waitForPage({ type: "textPresent", value: "Answer 1 saved" }),
        ),
      ]);
      const uploadA = await normalizeAudio(
        fixtureA.getUploads().get("answer-1")!,
      );
      const uploadB = await normalizeAudio(
        fixtureB.getUploads().get("answer-1")!,
      );
      expect(
        analyzeSignature(uploadA, [440, 659, 988], [554, 784, 880]),
      ).toMatchObject({ pass: true, crossTurnMatch: false });
      expect(
        analyzeSignature(uploadB, [554, 784, 880], [440, 659, 988]),
      ).toMatchObject({ pass: true, crossTurnMatch: false });
    } finally {
      const [ra, rb] = await Promise.all([
        runBlackboxEffect(a.finish()),
        runBlackboxEffect(b.finish()),
      ]);
      expect(
        new Set([...ra.routes.moduleIds, ...rb.routes.moduleIds]).size,
      ).toBe(6);
      await Promise.all([fixtureA.close(), fixtureB.close()]);
      await rm(root, { recursive: true, force: true });
    }
    expect(await pulseDefaults()).toEqual(defaults);
  }, 20_000);

  it("executes every default black-box MCP tool against native browser audio", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-blackbox-mcp-"));
    const fixture = await startSpeakingFixture({ mode: "blackbox" });
    const answer = join(root, "second-answer.wav");
    await writeFile(answer, toneWav([554, 784, 880]), { mode: 0o600 });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve("dist/cli.js"), "mcp", "--stdio"],
      cwd: process.cwd(),
      stderr: "pipe",
    });
    const client = new Client({ name: "blackbox-e2e", version: "1" });
    await client.connect(transport);
    const called = new Set<string>();
    const call = async (name: string, arguments_: Record<string, unknown>) => {
      called.add(name);
      const response = await client.callTool({ name, arguments: arguments_ });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      return response.structuredContent as Record<string, unknown>;
    };
    try {
      const rejectedRoot = join(root, "must-not-be-created");
      const excess = await client.callTool({
        name: "start_session",
        arguments: {
          url: fixture.url,
          artifactRoot: rejectedRoot,
          unexpected: true,
        },
      });
      expect(excess.isError).toBe(true);
      expect(JSON.stringify(excess.content)).toContain("InvalidInputError");
      await expect(stat(rejectedRoot)).rejects.toMatchObject({
        code: "ENOENT",
      });
      const invalid = await client.callTool({
        name: "inject_microphone_audio",
        arguments: {
          sessionId: "not-started",
          input: { path: "/tmp/answer.wav", timeoutMs: 120_001 },
        },
      });
      expect(invalid.isError).toBe(true);
      expect(JSON.stringify(invalid.content)).toContain("InvalidInputError");
      const started = await call("start_session", {
        url: fixture.url,
        artifactRoot: root,
        timeoutMs: 20_000,
      });
      const sessionId = started.sessionId as string;
      await call("observe_page", { sessionId });
      // Replay through an ordinary accessible page control after Chromium's
      // Pulse stream is fully attached; initial autoplay can race that attach
      // on a heavily loaded CI host.
      await call("act_on_page", {
        sessionId,
        action: {
          type: "click",
          locator: { by: "role", role: "button", name: "Replay prompt" },
        },
      });
      const { operationId } = await call("start_capture", {
        sessionId,
        options: { timeoutMs: 10_000 },
      });
      await call("await_capture", { sessionId, operationId });
      const firstAnswer = join(root, "first-answer.wav");
      await writeFile(firstAnswer, toneWav([440, 659, 988]));
      const button = (name: string) => ({
        type: "click",
        locator: { by: "role", role: "button", name },
      });
      await call("inject_microphone_audio", {
        sessionId,
        input: {
          path: firstAnswer,
          recording: {
            start: { by: "role", role: "button", name: "Start recording" },
            stop: { by: "role", role: "button", name: "Stop recording" },
            ready: { type: "textPresent", value: "Recording answer" },
          },
        },
      });
      await call("wait_for_page", {
        sessionId,
        condition: { type: "textPresent", value: "Prompt 2 ready" },
      });
      await call("capture_site_audio", {
        sessionId,
        options: { timeoutMs: 10_000 },
      });
      await call("act_on_page", {
        sessionId,
        action: button("Start recording"),
      });
      await call("inject_microphone_audio", {
        sessionId,
        input: { path: answer },
      });
      await call("act_on_page", {
        sessionId,
        action: button("Stop recording"),
      });
      await call("wait_for_page", {
        sessionId,
        condition: { type: "textPresent", value: "Test complete" },
      });
      const report = await call("finish_session", { sessionId });
      expect(report.status).toBe("finished");
      expect([...called].sort()).toEqual(
        [
          "start_session",
          "observe_page",
          "act_on_page",
          "wait_for_page",
          "capture_site_audio",
          "inject_microphone_audio",
          "start_capture",
          "await_capture",
          "finish_session",
        ].sort(),
      );
      expect(fixture.getUploads().size).toBe(2);
    } finally {
      await client.close();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 45_000);

  it("drains capture and preroll playback on client disconnect without leaks", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-blackbox-disconnect-"));
    const defaults = await pulseDefaults();
    const fixture = await startSpeakingFixture({ mode: "blackbox" });
    const answer = join(root, "answer.wav");
    await writeFile(answer, toneWav([440, 659, 988]), { mode: 0o600 });
    const start = async (dispatcher: BlackboxSessionDispatcher) =>
      (await dispatcher.dispatch({
        method: "start_session",
        params: { url: fixture.url, artifactRoot: root, timeoutMs: 20_000 },
      })) as { sessionId: string };
    try {
      const captureDispatcher = new BlackboxSessionDispatcher();
      const first = await start(captureDispatcher);
      await captureDispatcher.dispatch({
        method: "capture_site_audio",
        params: {
          sessionId: first.sessionId,
          options: { timeoutMs: 10_000 },
        },
      });
      const capture = captureDispatcher.dispatch({
        method: "capture_site_audio",
        params: {
          sessionId: first.sessionId,
          options: { timeoutMs: 10_000 },
        },
      });
      const captureFailure = expect(capture).rejects.toThrow(
        "speaker recorder stopped",
      );
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      await captureDispatcher.close();
      await captureFailure;

      const playbackDispatcher = new BlackboxSessionDispatcher();
      const second = await start(playbackDispatcher);
      const playback = playbackDispatcher.dispatch({
        method: "inject_microphone_audio",
        params: {
          sessionId: second.sessionId,
          input: { path: answer, prerollMs: 2000 },
        },
      });
      const playbackFailure = expect(playback).rejects.toThrow("cancelled");
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
      await playbackDispatcher.close();
      await playbackFailure;
      expect(await pulseDefaults()).toEqual(defaults);
      const modules = (await run("pactl", ["list", "short", "modules"])).stdout;
      expect(modules).not.toContain("bab_out_");
      expect(modules).not.toContain("bab_mic_");
    } finally {
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "handles %s during a capture wait and removes every owned route",
    async (signal, expectedCode) => {
      const root = await mkdtemp(join(tmpdir(), "bab-blackbox-signal-"));
      const defaults = await pulseDefaults();
      const scenarioPath = join(root, "scenario.json");
      await writeFile(
        scenarioPath,
        JSON.stringify({
          fixture: { port: 0 },
          steps: [
            { method: "captureNextOutput", options: { timeoutMs: 10_000 } },
            { method: "captureNextOutput", options: { timeoutMs: 60_000 } },
          ],
        }),
      );
      const artifacts = join(root, "artifacts");
      await run("pnpm", ["build"], { cwd: process.cwd() });
      const child = spawn(
        process.execPath,
        [
          "dist/cli.js",
          "run",
          "--url",
          "http://127.0.0.1:0",
          "--scenario",
          scenarioPath,
          "--artifacts",
          artifacts,
        ],
        { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
      );
      try {
        const deadline = Date.now() + 15_000;
        let ready = false;
        while (Date.now() < deadline) {
          const sessions = await readdir(artifacts).catch(() => []);
          const files = sessions[0]
            ? await readdir(join(artifacts, sessions[0])).catch(() => [])
            : [];
          if (
            files.some(
              (file) =>
                file.startsWith("audio-rendered-output") &&
                file.endsWith(".wav"),
            )
          ) {
            ready = true;
            break;
          }
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
        }
        expect(ready).toBe(true);
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
        child.kill(signal);
        const code = await new Promise<number | null>((resolveExit) =>
          child.once("exit", resolveExit),
        );
        expect(code).toBe(expectedCode);
        expect(await pulseDefaults()).toEqual(defaults);
        const modules = (await run("pactl", ["list", "short", "modules"]))
          .stdout;
        const sessionDirectories = await readdir(artifacts).catch(() => []);
        const reports = (
          await Promise.all(
            sessionDirectories.map(async (directory) => {
              const path = join(artifacts, directory);
              const files = await readdir(path);
              return Promise.all(
                files
                  .filter((file) => file.startsWith("json-"))
                  .map(async (file) =>
                    JSON.parse(await readFile(join(path, file), "utf8")),
                  ),
              );
            }),
          )
        ).flat();
        expect(modules, JSON.stringify(reports, null, 2)).not.toContain(
          "bab_out_",
        );
        expect(modules).not.toContain("bab_mic_");
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("cleans a SIGINT received during startup acquisition", async () => {
    await signalAdversary("startup", "SIGINT", 130);
  }, 30_000);

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "drains active paplay and artifacts on playback %s",
    async (signal, code) => signalAdversary("playback", signal, code),
    35_000,
  );
});

async function signalAdversary(
  phase: "startup" | "playback",
  signal: "SIGINT" | "SIGTERM",
  expectedCode: number,
) {
  const root = await mkdtemp(join(tmpdir(), `bab-${phase}-signal-`));
  const defaults = await pulseDefaults();
  const scenario = join(root, "scenario.json");
  const answer = join(root, "long-answer.wav");
  if (phase === "playback") {
    const source = toneWav([440, 659, 988]);
    await writeFile(
      answer,
      encodePcm16Wav(
        Buffer.concat(Array.from({ length: 8 }, () => source.subarray(44))),
      ),
      { mode: 0o600 },
    );
  }
  await writeFile(
    scenario,
    JSON.stringify({
      fixture: { port: 0 },
      steps:
        phase === "startup"
          ? [{ method: "observe" }]
          : [
              { method: "captureNextOutput", options: { timeoutMs: 10_000 } },
              {
                method: "act",
                action: {
                  type: "click",
                  locator: {
                    by: "role",
                    role: "button",
                    name: "Start recording",
                  },
                },
              },
              { method: "playMicrophone", path: answer },
            ],
    }),
  );
  const artifacts = join(root, "artifacts");
  const child = spawn(
    process.execPath,
    [
      "dist/cli.js",
      "run",
      "--url",
      "http://127.0.0.1:0",
      "--scenario",
      scenario,
      "--artifacts",
      artifacts,
    ],
    { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout!.resume();
  child.stderr!.resume();
  try {
    const deadline = Date.now() + 20_000;
    let routePrefix: string | undefined;
    let ready = false;
    const exited = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolveExit) =>
      child.once("exit", (code, signal) => resolveExit({ code, signal })),
    );
    while (
      Date.now() < deadline &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      const session = (await readdir(artifacts).catch(() => [])).find((entry) =>
        entry.startsWith("session-"),
      );
      if (session) {
        routePrefix = session.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 24);
        ready =
          phase === "startup" ||
          (await run("pgrep", [
            "-f",
            `paplay --device=bab_mic_${routePrefix}_`,
          ]).then(
            () => true,
            () => false,
          ));
      }
      if (ready) break;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    }
    expect(ready).toBe(true);
    child.kill(signal);
    await expect(exited).resolves.toEqual({ code: expectedCode, signal: null });
    expect(await pulseDefaults()).toEqual(defaults);
    const modules = (await run("pactl", ["list", "short", "modules"])).stdout;
    expect(modules).not.toContain(routePrefix);
    await expect(
      run("pgrep", [
        "-f",
        `(parec|paplay).*--device=bab_(out|mic)_${routePrefix}_`,
      ]),
    ).rejects.toBeDefined();
    const leftovers = await recursiveFiles(artifacts);
    expect(
      leftovers.filter((file) => /\.tmp$|\.speaker\.raw$/.test(file)),
    ).toEqual([]);
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
}

async function recursiveFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(
    entries.map((entry) => {
      const path = join(root, entry.name);
      return entry.isDirectory() ? recursiveFiles(path) : [path];
    }),
  );
  return nested.flat();
}
