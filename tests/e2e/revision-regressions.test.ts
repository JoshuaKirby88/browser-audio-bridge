import { execFile, spawn } from "node:child_process";
import http from "node:http";
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { asId, errors } from "../../src/domain.js";
import { startFixture } from "../../src/fixture.js";
import {
  runSessionEffect,
  SpeakingHarness,
  SpeakingHarnessLive,
  LiveSession,
  startSession,
} from "../../src/session/harness.js";
import { toneWav } from "../../src/audio/wav.js";
import { SessionDispatcher } from "../../src/protocol.js";
import { ArtifactStore } from "../../src/artifacts/store.js";
import { createSessionAnswerArtifact } from "../../src/session/provider-port.js";
import {
  ArtifactStoreFactory,
  BrowserController,
  liveBoundaries,
} from "../../src/services.js";
const execute = promisify(execFile);

async function waitFor<T>(
  read: () => Promise<T | undefined>,
  timeout = 10_000,
): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await read();
    if (value !== undefined) return value;
    await delay(50);
  }
  throw new Error("timed out waiting for test condition");
}
async function failedReport(root: string) {
  return await waitFor(async () => {
    const sessions = await readdir(root).catch(() => []);
    for (const session of sessions) {
      const directory = join(root, session);
      const files = await readdir(directory).catch(() => []);
      for (const file of files.filter((f) => f.startsWith("json-"))) {
        const parsed = JSON.parse(
          await readFile(join(directory, file), "utf8"),
        );
        if (parsed.status === "failed") return parsed;
      }
    }
    return undefined;
  });
}
function stdioClient(offline = true) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      "--import",
      "tsx",
      resolve("src/cli.ts"),
      "mcp",
      "--stdio",
      "--mode",
      "controlled",
      ...(offline ? ["--offline-providers"] : []),
    ],
    cwd: process.cwd(),
    stderr: "pipe",
  });
  return {
    transport,
    client: new Client({ name: "real-stdio-test", version: "1" }),
  };
}

describe("review regression probes", () => {
  it("returns a public session facade with only documented operations", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-public-session-"));
    const fixture = await startFixture(0);
    try {
      const keys = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const harness = yield* SpeakingHarness;
            const session = yield* harness.start({
              url: fixture.url,
              artifactRoot: root,
              timeoutMs: 5000,
            });
            return Object.keys(session).sort();
          }).pipe(Effect.provide(SpeakingHarnessLive)),
        ),
      );
      expect(keys).toEqual(
        [
          "id",
          "observe",
          "waitForQuestion",
          "answerWithAudio",
          "waitForResult",
          "finish",
        ].sort(),
      );
      expect(keys).not.toContain("createAnswerArtifact");
    } finally {
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);

  it("removes private fixture state when startup fails", async () => {
    const occupied = http.createServer();
    await new Promise<void>((resolveListen) =>
      occupied.listen(0, "127.0.0.1", resolveListen),
    );
    const address = occupied.address();
    if (!address || typeof address === "string")
      throw new Error("test server did not bind a TCP port");
    let failedStateDirectory = "";
    try {
      await expect(
        startFixture(address.port, (path) => {
          failedStateDirectory = path;
        }),
      ).rejects.toMatchObject({ _tag: "DependencyUnavailableError" });
      expect(failedStateDirectory).not.toBe("");
      await expect(stat(failedStateDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await new Promise<void>((resolveClose, rejectClose) =>
        occupied.close((error) =>
          error ? rejectClose(error) : resolveClose(),
        ),
      );
    }
  });

  it("writes a redacted failed report and private fixture files", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-secret-"));
    const fixture = await startFixture(0);
    try {
      const session = await startSession({
        url: fixture.url,
        artifactRoot: root,
        timeoutMs: 5000,
      });
      await session.cancel(
        errors.protocol("token=supersecret password=hunter2"),
      );
      const report = await failedReport(root);
      expect(JSON.stringify(report)).not.toContain("supersecret");
      expect(JSON.stringify(report)).not.toContain("hunter2");
      const sessionDir = join(root, (await readdir(root))[0]!);
      for (const file of await readdir(sessionDir))
        expect((await stat(join(sessionDir, file))).mode & 0o777).toBe(0o600);
      expect(
        (await stat(join(fixture.stateDirectory, "question-1.wav"))).mode &
          0o777,
      ).toBe(0o600);
    } finally {
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);

  it("rejects duplicate page events and cross-session artifact references", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-correlation-"));
    const fixture = await startFixture(0);
    const first = await startSession({
      url: fixture.url,
      artifactRoot: root,
      timeoutMs: 10000,
    });
    const second = await startSession({
      url: fixture.url,
      artifactRoot: root,
      timeoutMs: 10000,
    });
    try {
      await runSessionEffect(first.waitForQuestion());
      await expect(
        (first as any).page.evaluate(() =>
          (window as any).__SPEAKING_TEST_DRIVER__.recordQuestionPlayback({
            protocolVersion: 1,
            turnId: "turn-1",
            questionId: "question-1",
            phase: "invalid",
          }),
        ),
      ).rejects.toThrow(/malformed question playback payload/);
      await expect(
        (first as any).page.evaluate(() =>
          (window as any).__SPEAKING_TEST_DRIVER__.recordSubmission({
            protocolVersion: 1,
            turnId: "turn-1",
            questionId: "wrong-question",
            status: "accepted",
            uploadUrl: "/upload/turn-1",
          }),
        ),
      ).rejects.toThrow(/submission does not match declaration/);
      await expect(
        (first as any).page.evaluate(() =>
          (window as any).__SPEAKING_TEST_DRIVER__.recordQuestionPlayback({
            protocolVersion: 1,
            turnId: "turn-1",
            questionId: "question-1",
            phase: "ended",
          }),
        ),
      ).rejects.toThrow(/duplicate playback end/);
      await runSessionEffect(second.waitForQuestion());
      const artifact = await runSessionEffect(
        createSessionAnswerArtifact(first, toneWav([440, 554, 659]), {
          signature: [440, 554, 659],
        }),
      );
      await expect(
        runSessionEffect(
          second.answerWithAudio({
            artifact,
            expectedFrequencies: [440, 554, 659],
          }),
        ),
      ).rejects.toMatchObject({ _tag: "TurnCorrelationError" });
      await expect(
        runSessionEffect(
          first.answerWithAudio({
            artifact: { ...artifact, path: asId.path("/tmp/not-owned.wav") },
            expectedFrequencies: [440, 554, 659],
          }),
        ),
      ).rejects.toMatchObject({ _tag: "TurnCorrelationError" });
    } finally {
      await first.abort();
      await second.abort();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);

  it("correlates question responses to the exact declared source URL", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-source-"));
    const fixture = await startFixture(0);
    const session = await startSession({
      url: `${fixture.url}?mismatchedSource=1`,
      artifactRoot: root,
      timeoutMs: 1000,
    });
    try {
      await expect(
        runSessionEffect(session.waitForQuestion({ timeoutMs: 1000 })),
      ).rejects.toMatchObject({ _tag: "OperationTimeoutError" });
    } finally {
      await session.abort();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);

  it("rejects a microphone end from a different stream or track", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-mic-correlation-"));
    const fixture = await startFixture(0);
    const session = await startSession({
      url: fixture.url,
      artifactRoot: root,
      timeoutMs: 5000,
    });
    try {
      await runSessionEffect(session.waitForQuestion());
      await (session as any).page.evaluate(() =>
        (window as any).__babMicEvent({
          protocolVersion: 1,
          turnId: "turn-1",
          phase: "started",
          streamId: "stream-a",
          trackId: "track-a",
        }),
      );
      await expect(
        (session as any).page.evaluate(() =>
          (window as any).__babMicEvent({
            protocolVersion: 1,
            turnId: "turn-1",
            phase: "ended",
            streamId: "stream-b",
            trackId: "track-a",
          }),
        ),
      ).rejects.toThrow(/does not match the started stream and track/);
    } finally {
      await session.abort();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 15000);

  it("invokes configured speech adapters through the shared application seam", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-custom-provider-"));
    const fixture = await startFixture(0);
    const providerStore = new ArtifactStore(
      root,
      asId.session("custom-provider"),
    );
    await providerStore.initialize();
    const providerArtifact = await providerStore.putAudio(
      toneWav([440, 554, 659]),
      undefined,
      {
        role: "custom-provider-answer",
        signature: [440, 554, 659],
      },
    );
    let syntheses = 0;
    let transcriptions = 0;
    const dispatcher = new SessionDispatcher({
      synthesizer: {
        synthesize: (request) => {
          syntheses++;
          expect(request.text).toBe("custom answer");
          return Effect.succeed(providerArtifact);
        },
      },
      recognizer: {
        transcribe: (artifact) => {
          transcriptions++;
          return Effect.succeed({
            text: "custom transcript",
            confidence: 0.75,
            sourceSha256: artifact.sha256,
          });
        },
      },
    });
    try {
      const started = (await dispatcher.dispatch({
        method: "start_session",
        params: { url: fixture.url, artifactRoot: root, timeoutMs: 10000 },
      })) as { sessionId: string };
      const question = (await dispatcher.dispatch({
        method: "wait_for_question",
        params: { sessionId: started.sessionId },
      })) as { source: { id: string } };
      await expect(
        dispatcher.dispatch({
          method: "transcribe_audio",
          params: {
            sessionId: started.sessionId,
            artifactId: question.source.id,
          },
        }),
      ).resolves.toMatchObject({ text: "custom transcript" });
      const receipt = (await dispatcher.dispatch({
        method: "speak_into_microphone",
        params: { sessionId: started.sessionId, text: "custom answer" },
      })) as { audio: { sessionId: string; turnId: string } };
      expect(receipt.audio).toMatchObject({
        sessionId: started.sessionId,
        turnId: "turn-1",
      });
      await expect(
        dispatcher.dispatch({
          method: "wait_for_submission_result",
          params: { sessionId: started.sessionId },
        }),
      ).resolves.toMatchObject({ oracle: { pass: true } });
      expect({ syntheses, transcriptions }).toEqual({
        syntheses: 1,
        transcriptions: 1,
      });
    } finally {
      await dispatcher.close();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);

  it("exercises all eight tools through a real stdio MCP process with offline providers", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-stdio-"));
    const fixture = await startFixture(0);
    const answer = join(root, "answer.wav");
    await writeFile(answer, toneWav([784, 880, 988]));
    const { transport, client } = stdioClient();
    try {
      await client.connect(transport);
      const call = async (name: string, args: Record<string, unknown>) => {
        const response = await client.callTool({ name, arguments: args });
        expect(response.isError, JSON.stringify(response.content)).not.toBe(
          true,
        );
        return response.structuredContent as Record<string, any>;
      };
      const started = await call("start_session", {
        url: fixture.url,
        artifactRoot: root,
        timeoutMs: 20000,
      });
      const sessionId = started.sessionId;
      await call("observe_page", { sessionId });
      const q1 = await call("wait_for_question", { sessionId });
      const transcript = await call("transcribe_audio", {
        sessionId,
        artifactId: q1.source.id,
      });
      expect(transcript.text).toContain("one");
      await call("speak_into_microphone", {
        sessionId,
        text: "offline provider answer",
      });
      expect(
        (await call("wait_for_submission_result", { sessionId })).oracle.pass,
      ).toBe(true);
      await call("wait_for_question", { sessionId });
      await call("queue_microphone_audio", {
        sessionId,
        audioPath: answer,
        expectedFrequencies: [784, 880, 988],
      });
      expect(
        (await call("wait_for_submission_result", { sessionId })).oracle.pass,
      ).toBe(true);
      expect((await call("finish_session", { sessionId })).status).toBe(
        "finished",
      );
    } finally {
      await client.close().catch(() => undefined);
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);

  it("persists failure and closes an active MCP session when stdio disconnects", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-disconnect-"));
    const fixture = await startFixture(0);
    const { transport, client } = stdioClient(false);
    try {
      await client.connect(transport);
      const response = await client.callTool({
        name: "start_session",
        arguments: { url: fixture.url, artifactRoot: root, timeoutMs: 20000 },
      });
      expect(response.isError).not.toBe(true);
      await client.close();
      const report = await failedReport(root);
      expect(["SessionClosedError", "InterruptedError"]).toContain(
        report.failure.tag,
      );
    } finally {
      await transport.close().catch(() => undefined);
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);

  it("SIGINT closes an active real stdio MCP session", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-mcp-signal-"));
    const fixture = await startFixture(0);
    const { transport, client } = stdioClient(false);
    try {
      await client.connect(transport);
      const response = await client.callTool({
        name: "start_session",
        arguments: { url: fixture.url, artifactRoot: root, timeoutMs: 20000 },
      });
      expect(response.isError).not.toBe(true);
      const childPid = transport.pid;
      expect(childPid).toBeTypeOf("number");
      expect(childPid).toBeGreaterThan(1);
      expect(childPid).not.toBe(process.pid);
      process.kill(childPid!, "SIGINT");
      const report = await failedReport(root);
      expect(report.failure.tag).toBe("InterruptedError");
    } finally {
      await client.close().catch(() => undefined);
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);

  it("startup cancellation waits for durable failed-report publication", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-startup-finalizer-"));
    let session: LiveSession | undefined;
    let rejectLaunch!: (cause: unknown) => void;
    let releaseReport!: () => void;
    let announceReport!: () => void;
    const launch = new Promise<never>((_, reject) => {
      rejectLaunch = reject;
    });
    const reportPaused = new Promise<void>((resolvePause) => {
      announceReport = resolvePause;
    });
    const reportRelease = new Promise<void>((resolveRelease) => {
      releaseReport = resolveRelease;
    });
    let paused = false;
    const boundaries = {
      ...liveBoundaries,
      browser: BrowserController.of({ launch: () => launch }),
      codec: { ...liveBoundaries.codec, preflight: async () => "injected" },
      artifacts: ArtifactStoreFactory.of({
        create: (artifactRoot, sessionId) =>
          new ArtifactStore(artifactRoot, sessionId, {
            beforeLink: async (temporaryPath) => {
              const parsed = JSON.parse(await readFile(temporaryPath, "utf8"));
              if (!paused && parsed.status === "failed") {
                paused = true;
                announceReport();
                await reportRelease;
              }
            },
          }),
      }),
    };
    const started = LiveSession.start(
      { url: "http://example.test", artifactRoot: root },
      boundaries,
      (created) => {
        session = created;
      },
    );
    try {
      await waitFor(async () => session);
      const cancelled = session!.cancel(errors.interrupted("SIGINT"));
      rejectLaunch(new Error("injected launch interruption"));
      await reportPaused;
      expect(
        await Promise.race([
          cancelled.then(() => "settled"),
          delay(100).then(() => "pending"),
        ]),
      ).toBe("pending");
      releaseReport();
      await expect(started).rejects.toMatchObject({
        _tag: "InterruptedError",
      });
      await cancelled;
      expect((await failedReport(root)).failure.tag).toBe("InterruptedError");
    } finally {
      releaseReport();
      await started.catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("preserves BrowserLaunchError when failed-report persistence also fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-primary-failure-"));
    const boundaries = {
      ...liveBoundaries,
      browser: BrowserController.of({
        launch: async () => {
          throw errors.browser("injected browser launch failure");
        },
      }),
      codec: { ...liveBoundaries.codec, preflight: async () => "injected" },
      artifacts: ArtifactStoreFactory.of({
        create: (artifactRoot, sessionId) =>
          new ArtifactStore(artifactRoot, sessionId, {
            beforeLink: async (temporaryPath) => {
              const parsed = JSON.parse(await readFile(temporaryPath, "utf8"));
              if (parsed.status === "failed")
                throw new Error("injected failed-report store failure");
            },
          }),
      }),
    };
    try {
      let failure: unknown;
      try {
        await LiveSession.start(
          { url: "http://example.test", artifactRoot: root },
          boundaries,
        );
      } catch (cause) {
        failure = cause;
      }
      expect(failure).toMatchObject({
        _tag: "BrowserLaunchError",
        message: "injected browser launch failure",
        context: {
          suppressed: [
            {
              operation: "report",
              tag: "ReportWriteError",
              message: expect.stringContaining("report persistence failed"),
            },
          ],
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "%s preserves its exit code when failed-report persistence fails",
    async (signal, expectedExit) => {
      const root = await mkdtemp(join(tmpdir(), "bab-signal-report-failure-"));
      const scenario = join(root, "slow.json");
      await writeFile(
        scenario,
        JSON.stringify({
          fixture: { port: 0 },
          timeoutMs: 20000,
          turns: [
            { answerText: "one", frequencies: [440, 554, 659] },
            { answerText: "two", frequencies: [784, 880, 988] },
          ],
        }),
      );
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          resolve("src/cli.ts"),
          "run",
          "--mode",
          "controlled",
          "--url",
          "http://127.0.0.1:0",
          "--scenario",
          scenario,
          "--artifacts",
          root,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk.toString()));
      let sessionDirectory: string | undefined;
      try {
        sessionDirectory = await waitFor(async () => {
          const sessionName = (await readdir(root)).find((entry) =>
            entry.startsWith("session-"),
          );
          if (!sessionName) return undefined;
          const directory = join(root, sessionName);
          return (await readdir(directory)).length > 0 ? directory : undefined;
        });
        await chmod(sessionDirectory, 0o500);
        child.kill(signal);
        const code = await new Promise<number | null>((resolveExit) =>
          child.once("exit", resolveExit),
        );
        expect(code).toBe(expectedExit);
        expect(stderr).toContain('"tag":"InterruptedError"');
        expect(stderr).toContain('"operation":"report"');
        expect(stderr).toMatch(/ArtifactStoreError|ReportWriteError/);
      } finally {
        if (sessionDirectory)
          await chmod(sessionDirectory, 0o700).catch(() => undefined);
        if (child.exitCode === null) child.kill("SIGKILL");
        await rm(root, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it("SIGINT cleans an active batch run with exit 130 and a failed report", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-signal-"));
    const scenario = join(root, "slow.json");
    await writeFile(
      scenario,
      JSON.stringify({
        fixture: { port: 0 },
        timeoutMs: 20000,
        turns: [
          { answerText: "one", frequencies: [440, 554, 659] },
          { answerText: "two", frequencies: [784, 880, 988] },
        ],
      }),
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        resolve("src/cli.ts"),
        "run",
        "--mode",
        "controlled",
        "--url",
        "http://127.0.0.1:0",
        "--scenario",
        scenario,
        "--artifacts",
        root,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      await waitFor(async () => {
        const entries = await readdir(root);
        return entries.some((e) => e.startsWith("session-")) ? true : undefined;
      });
      child.kill("SIGINT");
      const code = await new Promise<number | null>((resolveExit) =>
        child.once("exit", resolveExit),
      );
      expect(code).toBe(130);
      const report = await failedReport(root);
      expect(report.failure.tag).toBe("InterruptedError");
      expect(
        (
          await readdir(
            join(
              root,
              (await readdir(root)).find((e) => e.startsWith("session-"))!,
            ),
          )
        ).some((f) => f.endsWith(".tmp")),
      ).toBe(false);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      await rm(root, { recursive: true, force: true });
    }
  }, 20000);

  it("installs the packed tarball and runs its bundled fixture scenario", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-packed-"));
    try {
      await execute("pnpm", ["build"], { cwd: process.cwd() });
      const packed = JSON.parse(
        (
          await execute(
            "pnpm",
            ["pack", "--json", "--pack-destination", root],
            { cwd: process.cwd() },
          )
        ).stdout,
      );
      const tarball = packed.filename as string;
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({ private: true }),
      );
      await execute(
        "npm",
        [
          "install",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--prefer-offline",
          tarball,
        ],
        {
          cwd: root,
          timeout: 45_000,
        },
      );
      const packageRoot = join(root, "node_modules/browser-audio-bridge");
      const scenario = join(
        packageRoot,
        "fixtures/speaking-site/scenarios/two-turn.json",
      );
      const artifacts = join(root, "artifacts");
      const { stdout } = await execute(
        join(root, "node_modules/.bin/browser-audio-bridge"),
        [
          "run",
          "--mode",
          "controlled",
          "--url",
          "http://127.0.0.1:4173",
          "--scenario",
          scenario,
          "--artifacts",
          artifacts,
        ],
        { cwd: root, timeout: 30000 },
      );
      const result = JSON.parse(stdout);
      expect(result.ok).toBe(true);
      expect(result.report.turns).toHaveLength(2);
      expect(
        await stat(join(packageRoot, "fixtures/speaking-site/server.js")),
      ).toBeDefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60000);
});
