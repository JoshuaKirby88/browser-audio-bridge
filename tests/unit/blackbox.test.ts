import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SensitiveDataRedactor } from "../../src/artifacts/redactor.js";
import { errors } from "../../src/domain.js";
import {
  BlackboxLifecycleEffectSchema,
  BlackboxOperationStateEffectSchema,
  BlackboxProcessEvidenceEffectSchema,
  BlackboxPageActionEffectSchema,
  BlackboxStartSessionEffectSchema,
  decodeBlackboxExternal,
} from "../../src/blackbox/types.js";
import {
  paplayArguments,
  SessionMicrophonePlayback,
} from "../../src/blackbox/microphone/playback.js";
import {
  createSessionRoutes,
  pulseName,
  type PulseCommand,
} from "../../src/blackbox/pulse/router.js";
import { redactPageAction } from "../../src/blackbox/session.js";
import {
  BlackboxCommandEffectSchema,
  BlackboxSessionDispatcher,
  BlackboxOutputEffectSchemas,
} from "../../src/blackbox/protocol.js";
import { RenderedOutputRecorder } from "../../src/blackbox/output-capture/capture.js";
import {
  PcmHistory,
  scanPcmActivity,
} from "../../src/blackbox/output-capture/capture.js";
import { terminate } from "../../src/blackbox/process.js";
import { ArtifactStore } from "../../src/artifacts/store.js";
import {
  BrowserAudioSession,
  runBlackboxEffect,
} from "../../src/blackbox/session.js";
import type { BlackboxRuntimeServices } from "../../src/blackbox/runtime.js";
import { normalizeAudio } from "../../src/audio/codec.js";
import { durationMs, toneWav } from "../../src/audio/wav.js";
import { pulseClientEnvironment } from "../../src/blackbox/pulse/environment.js";
import {
  preflightBlackboxDependencies,
  type BlackboxDependencyProbes,
} from "../../src/blackbox/preflight.js";
import {
  doctorLoopback,
  type DoctorLoopbackDependencies,
} from "../../src/blackbox/doctor.js";
import { runBlackboxOracle } from "../../src/blackbox/runtime.js";

describe("black-box contracts", () => {
  it("uses Effect Schema as the single strict external domain boundary", () => {
    const start = {
      url: "https://example.test",
      artifactRoot: "/tmp/artifacts",
    };
    expect(
      decodeBlackboxExternal(BlackboxStartSessionEffectSchema, start),
    ).toMatchObject(start);
    expect(() =>
      decodeBlackboxExternal(BlackboxStartSessionEffectSchema, {
        ...start,
        unexpected: true,
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(BlackboxCommandEffectSchema, {
        onExcessProperty: "error",
      })({ method: "observe_page", surprise: 1 }),
    ).toThrow();
    expect(() =>
      decodeBlackboxExternal(BlackboxPageActionEffectSchema, { type: "click" }),
    ).toThrow();
    expect(() =>
      decodeBlackboxExternal(BlackboxPageActionEffectSchema, {
        type: "fill",
        locator: { by: "label", value: "Answer" },
        value: "private",
        extra: true,
      }),
    ).toThrow();
    expect(() =>
      decodeBlackboxExternal(BlackboxOutputEffectSchemas.finish_session, {
        version: 1,
        mode: "blackbox",
      }),
    ).toThrow();
    expect(
      decodeBlackboxExternal(BlackboxLifecycleEffectSchema, {
        _tag: "running",
      }),
    ).toEqual({ _tag: "running" });
    expect(
      decodeBlackboxExternal(BlackboxOperationStateEffectSchema, {
        _tag: "active",
        operationId: "op-1",
      }),
    ).toEqual({ _tag: "active", operationId: "op-1" });
    expect(() =>
      decodeBlackboxExternal(BlackboxLifecycleEffectSchema, { closed: true }),
    ).toThrow();
    expect(() =>
      decodeBlackboxExternal(BlackboxLifecycleEffectSchema, {
        _tag: "failed",
      }),
    ).toThrow();
    expect(
      decodeBlackboxExternal(BlackboxProcessEvidenceEffectSchema, {
        command: "paplay",
        args: ["--device=private"],
        exitCode: 0,
        signal: null,
        stderr: "",
        startedAt: "2026-08-19T00:00:00.000Z",
        endedAt: "2026-08-19T00:00:01.000Z",
      }),
    ).toMatchObject({ command: "paplay", exitCode: 0 });
  });

  it("uses the documented typed exit code categories", () => {
    expect(errors.browser("x").exitCode).toBe(5);
    expect(errors.action("x").exitCode).toBe(6);
    expect(errors.output("x").exitCode).toBe(7);
    expect(errors.audio("x").exitCode).toBe(8);
    expect(errors.microphonePlayback("x").exitCode).toBe(9);
    expect(errors.artifact("x").exitCode).toBe(10);
    expect(errors.provider("x").exitCode).toBe(11);
    expect(errors.timeout("x", 1).exitCode).toBe(12);
    expect(errors.closed().exitCode).toBe(13);
  });

  it("builds paplay WAV-file arguments without raw stdin", () => {
    expect(paplayArguments("private_sink", "/tmp/input.wav")).toEqual([
      "--device=private_sink",
      "--latency-msec=50",
      "/tmp/input.wav",
    ]);
  });

  it("restores one Pulse socket for stdio MCP's reduced environment", () => {
    const uid = process.getuid!();
    const environment = pulseClientEnvironment({ HOME: "/tmp/home" });
    expect(environment.XDG_RUNTIME_DIR).toBe(`/run/user/${uid}`);
    expect(environment.PULSE_SERVER).toBeUndefined();
    expect(
      pulseClientEnvironment({
        XDG_RUNTIME_DIR: "/custom/runtime",
        PULSE_SERVER: "tcp:example.test",
      }),
    ).toMatchObject({
      XDG_RUNTIME_DIR: "/custom/runtime",
      PULSE_SERVER: "tcp:example.test",
    });
  });

  it("keeps the newest PCM across wraparound and rejects expired sample ranges", () => {
    const history = new PcmHistory(8);
    history.append(Buffer.from([1, 2, 3, 4, 5, 6]));
    history.append(Buffer.from([7, 8, 9, 10, 11]));
    expect(history.start).toBe(3);
    expect(history.end).toBe(11);
    expect([...history.read(3, 11)]).toEqual([4, 5, 6, 7, 8, 9, 10, 11]);
    expect(() => history.read(2, 4)).toThrow("rolling audio history");
    history.append(Buffer.from([12, 13, 14, 15, 16, 17, 18, 19, 20]));
    expect([...history.read(12, 20)]).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
  });
  it("accepts fractional duration in playback receipts from decoded speech", () => {
    const duration = 48_128 / 48;
    expect(
      BlackboxOutputEffectSchemas.speak_into_microphone.fields.durationMs.pipe(
        Schema.decodeUnknownSync,
      )(duration),
    ).toEqual(duration);
  });

  it("segments 50ms frames across spool chunks with non-overlapping cursors", () => {
    const frameBytes = 4800;
    const frame = (active: boolean) => {
      const bytes = Buffer.alloc(frameBytes);
      if (active)
        for (let offset = 0; offset < bytes.length; offset += 2)
          bytes.writeInt16LE(8000, offset);
      return bytes;
    };
    const firstPcm = Buffer.concat([
      frame(false),
      frame(false),
      frame(true),
      frame(true),
      frame(true),
      frame(false),
      frame(false),
    ]);
    const options = {
      thresholdDb: -40,
      prerollMs: 50,
      trailingSilenceMs: 100,
      maxClipMs: 1000,
    };
    let state = { scan: 0, activityStart: -1, lastActive: -1 };
    let scanned = scanPcmActivity(
      firstPcm.subarray(0, frameBytes * 2 + frameBytes / 2),
      0,
      state,
      options,
    );
    expect(scanned.completed).toBeUndefined();
    state = scanned.state;
    scanned = scanPcmActivity(
      firstPcm.subarray(0, frameBytes * 5 + frameBytes / 2),
      0,
      state,
      options,
    );
    expect(scanned.completed).toBeUndefined();
    scanned = scanPcmActivity(firstPcm, 0, scanned.state, options);
    expect(scanned.completed).toEqual({
      start: frameBytes,
      end: frameBytes * 7,
      durationMs: 300,
    });
    const firstEnd = scanned.completed!.end;
    const combined = Buffer.concat([
      firstPcm,
      frame(false),
      frame(true),
      frame(true),
      frame(false),
      frame(false),
    ]);
    const second = scanPcmActivity(
      combined,
      firstEnd,
      { scan: firstEnd, activityStart: -1, lastActive: -1 },
      options,
    );
    expect(second.completed!.start).toBeGreaterThanOrEqual(firstEnd);
    expect(second.completed!.end).toBeGreaterThan(firstEnd);
  });

  it("rejects overlapping playback and cancellation during preroll", async () => {
    const microphone = new SessionMicrophonePlayback("private_sink");
    const first = microphone.play(
      "/tmp/not-opened.wav",
      "a".repeat(64),
      50,
      { prerollMs: 500, timeoutMs: 3000 },
      () => undefined,
    );
    await expect(
      microphone.play(
        "/tmp/not-opened.wav",
        "a".repeat(64),
        50,
        { prerollMs: 0, timeoutMs: 3000 },
        () => undefined,
      ),
    ).rejects.toMatchObject({ _tag: "MicrophoneBusyError" });
    await microphone.close();
    await expect(first).rejects.toMatchObject({ _tag: "SessionClosedError" });
  });

  it("rejects microphone clips that cannot finish inside the caller deadline", async () => {
    const microphone = new SessionMicrophonePlayback("private_sink");
    const started = Date.now();
    await expect(
      microphone.play(
        "/tmp/not-opened.wav",
        "a".repeat(64),
        120_001,
        { prerollMs: 0, timeoutMs: 120_000 },
        () => undefined,
      ),
    ).rejects.toMatchObject({
      _tag: "InvalidInputError",
      context: { maxClipDurationMs: 120_000 },
    });
    expect(Date.now() - started).toBeLessThan(100);
    await microphone.close();
  });

  it("terminates and drains paplay within the caller's hard deadline", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-paplay-timeout-"));
    const executable = join(root, "paplay");
    await writeFile(executable, "#!/bin/sh\ntrap '' TERM\nsleep 30\n");
    await chmod(executable, 0o700);
    const previousPath = process.env.PATH;
    process.env.PATH = `${root}:${previousPath}`;
    const microphone = new SessionMicrophonePlayback("private_sink");
    const started = Date.now();
    try {
      await expect(
        microphone.play(
          "/tmp/not-opened.wav",
          "a".repeat(64),
          1,
          { prerollMs: 0, timeoutMs: 2_500 },
          () => undefined,
        ),
      ).rejects.toMatchObject({ _tag: "OperationTimeoutError" });
      expect(Date.now() - started).toBeLessThan(2_750);
      await microphone.close();
    } finally {
      process.env.PATH = previousPath;
      await rm(root, { recursive: true, force: true });
    }
  }, 5_000);

  it("maps missing FFmpeg and Chromium before acquiring session resources", async () => {
    let launched = 0;
    const probes: BlackboxDependencyProbes = {
      platform: "linux",
      nodeVersion: "22.1.0",
      pulse: async () => ({ ok: true }),
      run: async () => {
        throw Object.assign(new Error("spawn ffmpeg ENOENT"), {
          code: "ENOENT",
        });
      },
      chromiumPath: () => "/bin/sh",
      launchChromium: async () => {
        launched++;
        return { close: async () => undefined };
      },
    };
    await expect(preflightBlackboxDependencies(probes)).rejects.toMatchObject({
      _tag: "DependencyUnavailableError",
      context: { check: "ffmpeg" },
    });
    expect(launched).toBe(0);

    const missingChromium = {
      ...probes,
      run: async () => ({
        stdout: Buffer.from("wav"),
        evidence: {} as never,
      }),
      chromiumPath: () => "/definitely/missing/chromium",
    };
    await expect(
      preflightBlackboxDependencies(missingChromium),
    ).rejects.toMatchObject({
      _tag: "DependencyUnavailableError",
      context: { check: "chromium" },
    });
    expect(launched).toBe(0);
  });

  it("maps every doctor loopback boundary to actionable dependency data and cleans up", async () => {
    const cases: readonly {
      name: string;
      check: string;
      override: (
        base: DoctorLoopbackDependencies,
      ) => DoctorLoopbackDependencies;
      acquired: boolean;
    }[] = [
      {
        name: "route load/discovery",
        check: "pulse-loopback-routes",
        acquired: false,
        override: (base) => ({
          ...base,
          createRoutes: async () => {
            throw errors.pulse("injected module discovery failure");
          },
        }),
      },
      {
        name: "recorder early exit",
        check: "pulse-loopback-capture",
        acquired: true,
        override: (base) => ({
          ...base,
          createRecorder: (source) => {
            const recorder = base.createRecorder(source);
            return {
              start: async () => {
                throw errors.output("injected parec early exit");
              },
              capture: (options) => recorder.capture(options),
              close: () => recorder.close(),
            };
          },
        }),
      },
      {
        name: "paplay timeout",
        check: "pulse-loopback-playback",
        acquired: true,
        override: (base) => ({
          ...base,
          play: async () => {
            throw errors.timeout("paplay", 10);
          },
        }),
      },
      {
        name: "capture failure",
        check: "pulse-loopback-capture",
        acquired: true,
        override: (base) => ({
          ...base,
          createRecorder: (source) => {
            const recorder = base.createRecorder(source);
            return {
              start: () => recorder.start(),
              capture: async () => {
                throw errors.output("injected capture failure");
              },
              close: () => recorder.close(),
            };
          },
        }),
      },
      {
        name: "FFmpeg failure",
        check: "ffmpeg-normalization",
        acquired: true,
        override: (base) => ({
          ...base,
          normalize: async () => {
            throw errors.conversion("injected FFmpeg failure");
          },
        }),
      },
      {
        name: "unsupported loopback signal",
        check: "pulse-loopback-signal",
        acquired: true,
        override: (base) => ({
          ...base,
          analyze: () => ({
            pass: false,
            expected: [440, 554, 659],
            observed: [],
            durationMs: 0,
            marginDb: [],
            crossTurnMatch: false,
          }),
        }),
      },
    ];
    for (const testCase of cases) {
      let closed = 0,
        released = 0;
      const base = fakeDoctorDependencies(
        () => void closed++,
        () => void released++,
      );
      const before = new Set(
        (await readdir(tmpdir())).filter((name) =>
          name.startsWith("bab-loopback-"),
        ),
      );
      await expect(
        doctorLoopback(testCase.override(base)),
      ).rejects.toMatchObject({
        _tag: "DependencyUnavailableError",
        context: {
          check: testCase.check,
          suggestion: expect.any(String),
          cause: expect.any(Object),
        },
      });
      expect(
        (await readdir(tmpdir())).filter(
          (name) => name.startsWith("bab-loopback-") && !before.has(name),
        ),
        testCase.name,
      ).toEqual([]);
      expect(closed, testCase.name).toBe(testCase.acquired ? 1 : 0);
      expect(released, testCase.name).toBe(testCase.acquired ? 1 : 0);
    }
  }, 10_000);

  it("unloads an acquired route when the second acquisition fails", async () => {
    const calls: string[][] = [];
    let loads = 0;
    const command: PulseCommand = async (args) => {
      calls.push([...args]);
      if (args[0] === "info")
        return "Default Sink: base_out\nDefault Source: base_in\n";
      if (args[0] === "load-module") {
        loads++;
        if (loads === 1) return "42";
        throw new Error("injected second load failure");
      }
      if (args[0] === "unload-module") return "";
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    await expect(createSessionRoutes("partial", command)).rejects.toMatchObject(
      {
        _tag: "PulseRouteError",
        context: { ownedModuleIds: [42] },
      },
    );
    expect(calls).toContainEqual(["unload-module", "42"]);
  });

  it("preserves a partial-acquisition cleanup failure as suppressed data", async () => {
    let loads = 0;
    const command: PulseCommand = async (args) => {
      if (args[0] === "info")
        return "Default Sink: base_out\nDefault Source: base_in\n";
      if (args[0] === "load-module") {
        if (++loads === 1) return "42";
        throw new Error("injected load failure");
      }
      if (args[0] === "unload-module")
        throw new Error("injected unload failure");
      throw new Error("unexpected command");
    };
    await expect(createSessionRoutes("partial", command)).rejects.toMatchObject(
      {
        _tag: "PulseRouteError",
        context: {
          ownedModuleIds: [42],
          suppressed: [
            expect.objectContaining({
              message: expect.stringContaining("injected unload failure"),
            }),
          ],
        },
      },
    );
  });

  it("keeps completed routes registered and retries structured release failures", async () => {
    const names: string[] = [];
    let nextId = 50;
    let unloadFailures = 1;
    const unloads: number[] = [];
    const command: PulseCommand = async (args) => {
      if (args[0] === "info")
        return "Default Sink: base_out\nDefault Source: base_in\n";
      if (args[0] === "load-module") {
        names.push(
          args.find((part) => part.startsWith("sink_name="))!.slice(10),
        );
        return String(nextId++);
      }
      if (args[0] === "list" && args[2] === "sinks")
        return names
          .map((name, index) => `${index}\t${name}\tmodule-null-sink`)
          .join("\n");
      if (args[0] === "list" && args[2] === "sources")
        return names
          .map((name, index) => `${index}\t${name}.monitor\tmodule-null-sink`)
          .join("\n");
      if (args[0] === "unload-module") {
        unloads.push(Number(args[1]));
        if (unloadFailures-- > 0) throw new Error("injected release failure");
        return "";
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    const routes = await createSessionRoutes("retry-release", command);
    await expect(routes.release()).rejects.toMatchObject({
      _tag: "PulseRouteError",
      context: {
        failures: [
          expect.objectContaining({ message: "injected release failure" }),
        ],
      },
    });
    await expect(routes.release()).resolves.toBeUndefined();
    expect(unloads.filter((id) => id === 51)).toHaveLength(2);
  });

  it("reports a missing parec before accepting capture waits", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-missing-parec-"));
    const recorder = new RenderedOutputRecorder("missing.monitor");
    const previous = process.env.PATH;
    process.env.PATH = "/definitely-not-installed";
    try {
      await expect(recorder.start()).rejects.toMatchObject({
        _tag: "DependencyUnavailableError",
        context: { check: "parec" },
      });
    } finally {
      process.env.PATH = previous;
      await rm(root, { recursive: true, force: true });
    }
  });

  it("waits for SIGKILL termination to be observed", async () => {
    const child = spawn(
      process.execPath,
      ["--eval", 'process.on("SIGTERM",()=>{}); setInterval(()=>{},1000)'],
      { detached: true, stdio: "ignore" },
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    await terminate(child);
    expect(child.exitCode !== null || child.signalCode === "SIGKILL").toBe(
      true,
    );
  });

  it("uses collision-resistant Pulse names and redacts action evidence", () => {
    expect(pulseName("session/$secret", "mic")).toMatch(
      /^bab_mic_session__secret_[a-f0-9]{12}$/,
    );
    const redactor = new SensitiveDataRedactor();
    expect(
      redactPageAction(redactor, {
        type: "fill",
        locator: { by: "label", value: "Password" },
        value: "hunter2",
      }),
    ).toMatchObject({ value: "[REDACTED]" });
    expect(
      redactPageAction(redactor, {
        type: "navigate",
        url: "https://example.test/?token=secret&safe=yes",
      }).url,
    ).not.toContain("secret");
  });

  it("serializes page actions and preserves PageActionError", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-action-state-"));
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => (unblock = resolve));
    const services = fakeRuntime(root, {
      browser: {
        act: async () => blocked,
      },
    });
    const session = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      services,
    );
    const first = runBlackboxEffect(
      session.act({
        type: "click",
        locator: { by: "role", role: "button", name: "First" },
      }),
    );
    const firstOutcome = first.catch((error) => error);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(
      runBlackboxEffect(
        session.act({
          type: "click",
          locator: { by: "role", role: "button", name: "Second" },
        }),
      ),
    ).rejects.toMatchObject({ _tag: "PageActionError", exitCode: 6 });
    unblock();
    await firstOutcome;
    expect(session.isClosed).toBe(false);
    await runBlackboxEffect(session.finish());
    await rm(root, { recursive: true, force: true });
  });

  it("preserves the dispatcher session after a missing locator and allows a retry", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-retry-"));
    let calls = 0;
    const session = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      fakeRuntime(root, {
        browser: {
          act: async () => {
            if (++calls === 1) throw errors.locatorMissing("missing");
          },
        },
      }),
    );
    const dispatcher = new BlackboxSessionDispatcher();
    (
      dispatcher as unknown as { sessions: Map<string, BrowserAudioSession> }
    ).sessions.set(session.id, session);
    const command = {
      method: "act_on_page",
      params: {
        sessionId: session.id,
        action: { type: "click", locator: { by: "css", value: "button" } },
      },
    };
    try {
      await expect(dispatcher.dispatch(command)).rejects.toMatchObject({
        _tag: "LocatorNotFoundError",
      });
      await expect(dispatcher.dispatch(command)).resolves.toHaveProperty(
        "operationId",
      );
      expect(session.isClosed).toBe(false);
    } finally {
      await dispatcher.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleans up a fatal browser failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-fatal-browser-"));
    let releases = 0;
    const session = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      fakeRuntime(root, {
        browser: {
          isUsable: () => false,
          act: async () => {
            throw errors.action("browser crashed");
          },
        },
        routes: {
          release: async () => {
            releases++;
          },
        },
      }),
    );
    try {
      await expect(
        runBlackboxEffect(
          session.act({
            type: "click",
            locator: { by: "css", value: "button" },
          }),
        ),
      ).rejects.toMatchObject({ _tag: "PageActionError" });
      expect(session.isClosed).toBe(true);
      expect(releases).toBe(1);
    } finally {
      await session.cancel();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("starts capture without blocking actions and consumes the result by operation ID", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-async-capture-"));
    let trigger!: () => void;
    const sound = new Promise<void>((resolve) => {
      trigger = resolve;
    });
    const session = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      fakeRuntime(root, {
        browser: { act: async () => trigger() },
        capture: async () => {
          await sound;
          return {
            wav: toneWav([440]),
            startMs: 0,
            endMs: 500,
            durationMs: 500,
            thresholdDb: -40,
          };
        },
      }),
    );
    const dispatcher = new BlackboxSessionDispatcher();
    (
      dispatcher as unknown as { sessions: Map<string, BrowserAudioSession> }
    ).sessions.set(session.id, session);
    const params = { sessionId: session.id };
    try {
      const started = (await dispatcher.dispatch({
        method: "start_capture",
        params,
      })) as { operationId: string };
      await expect(
        dispatcher.dispatch({ method: "start_capture", params }),
      ).rejects.toMatchObject({ _tag: "OutputCaptureError" });
      await expect(
        dispatcher.dispatch({
          method: "await_capture",
          params: { ...params, operationId: "op-wrong" },
        }),
      ).rejects.toThrow();
      await dispatcher.dispatch({
        method: "act_on_page",
        params: {
          ...params,
          action: { type: "click", locator: { by: "css", value: "button" } },
        },
      });
      const artifact = await dispatcher.dispatch({
        method: "await_capture",
        params: { ...params, ...started },
      });
      expect(artifact).toMatchObject({
        kind: "audio",
        metadata: { operationId: started.operationId },
      });
      await expect(
        dispatcher.dispatch({
          method: "await_capture",
          params: { ...params, ...started },
        }),
      ).rejects.toThrow();
    } finally {
      await dispatcher.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps a timed-out capture session available for retry", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-capture-retry-"));
    const session = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      fakeRuntime(root, {
        capture: async () => {
          throw errors.noOutput("timeout");
        },
      }),
    );
    try {
      await expect(
        runBlackboxEffect(session.captureNextOutput()),
      ).rejects.toMatchObject({ _tag: "NoOutputAudioError" });
      expect(session.isClosed).toBe(false);
      await expect(
        runBlackboxEffect(
          session.act({
            type: "click",
            locator: { by: "css", value: "button" },
          }),
        ),
      ).resolves.toHaveProperty("operationId");
    } finally {
      await session.cancel();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("persists failed startup evidence and cleans injected browser launch failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-startup-failure-"));
    let released = 0;
    const services = fakeRuntime(root, {
      routes: { release: async () => void released++ },
      launch: async () => {
        throw errors.browser("injected launch failure");
      },
    });
    await expect(
      BrowserAudioSession.start(
        { url: "http://example.test", artifactRoot: root },
        services,
      ),
    ).rejects.toMatchObject({ _tag: "BrowserLaunchError" });
    expect(released).toBe(1);
    const directory = join(root, (await readdir(root))[0]!);
    const report = (await readdir(directory)).find((file) =>
      file.startsWith("json-failed-report"),
    );
    expect(report).toBeDefined();
    expect(
      JSON.parse(await readFile(join(directory, report!), "utf8")),
    ).toMatchObject({ status: "failed" });
    await rm(root, { recursive: true, force: true });
  });

  it("runs dependency preflight before artifact, Pulse, capture, or browser acquisition", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-preflight-order-"));
    const services = fakeRuntime(root);
    let acquired = false;
    const guarded = {
      ...services,
      preflight: {
        check: async () => {
          throw errors.dependency("injected missing dependency", {
            check: "ffmpeg",
          });
        },
      },
      artifacts: {
        create: () => {
          acquired = true;
          throw new Error("must not acquire");
        },
      },
    } as unknown as BlackboxRuntimeServices;
    await expect(
      BrowserAudioSession.start(
        { url: "http://example.test", artifactRoot: root },
        guarded,
      ),
    ).rejects.toMatchObject({
      _tag: "DependencyUnavailableError",
      context: { check: "ffmpeg" },
    });
    expect(acquired).toBe(false);
    await rm(root, { recursive: true, force: true });
  });

  it("prepares audio before recording and stops recording after playback failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-recording-failure-"));
    const path = join(root, "answer.wav");
    await writeFile(path, toneWav([440, 659, 988]));
    const order: string[] = [];
    const services = fakeRuntime(root, {
      browser: {
        act: async (action) => {
          if (action.type === "click" && action.locator.by === "css")
            order.push(action.locator.value);
        },
      },
      play: async () => {
        order.push("play");
        throw errors.microphonePlayback("injected failure");
      },
    });
    const session = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      {
        ...services,
        codec: {
          ...services.codec,
          normalize: async (bytes) => {
            order.push("prepare");
            return normalizeAudio(bytes);
          },
        },
      },
    );
    try {
      await expect(
        runBlackboxEffect(
          session.playMicrophone({
            path,
            recording: {
              start: { by: "css", value: "start" },
              stop: { by: "css", value: "stop" },
            },
          }),
        ),
      ).rejects.toMatchObject({ _tag: "MicrophonePlaybackError" });
      expect(order).toEqual(["prepare", "start", "play", "stop"]);
    } finally {
      await session.cancel();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stops after a recording readiness timeout and preserves the session", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-recording-ready-"));
    const path = join(root, "answer.wav");
    await writeFile(path, toneWav([440, 659, 988]));
    const clicked: string[] = [];
    const session = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      fakeRuntime(root, {
        browser: {
          act: async (action) => {
            if (action.type === "click" && action.locator.by === "css")
              clicked.push(action.locator.value);
          },
          wait: async () => {
            throw errors.condition("not recording");
          },
        },
        play: async () => {
          throw new Error("must not play before ready");
        },
      }),
    );
    try {
      await expect(
        runBlackboxEffect(
          session.playMicrophone({
            path,
            recording: {
              start: { by: "css", value: "start" },
              stop: { by: "css", value: "stop" },
            },
          }),
        ),
      ).rejects.toMatchObject({ _tag: "PageConditionError" });
      expect(clicked).toEqual(["start", "stop"]);
      expect(session.isClosed).toBe(false);
      await expect(
        runBlackboxEffect(
          session.act({
            type: "click",
            locator: { by: "css", value: "retry" },
          }),
        ),
      ).resolves.toHaveProperty("operationId");
    } finally {
      await session.cancel();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("releases the session when Chromium crashes during a recording action", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-recording-crash-"));
    let usable = true;
    let released = 0;
    const session = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      fakeRuntime(root, {
        routes: {
          release: async () => {
            released++;
          },
        },
        browser: {
          isUsable: () => usable,
          act: async () => {
            usable = false;
            throw errors.action("browser crashed while starting the recorder");
          },
        },
      }),
    );
    try {
      await expect(
        runBlackboxEffect(
          session.playMicrophone(
            {
              recording: {
                start: { by: "css", value: "#record" },
                stop: { by: "css", value: "#stop" },
              },
            },
            async () => toneWav([440, 554, 659]),
          ),
        ),
      ).rejects.toMatchObject({ _tag: "PageActionError" });
      expect(released).toBe(1);
    } finally {
      await session.cancel();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("stops an opened recording without playback when the client cancels while waiting for readiness", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-recording-cancel-"));
    const abort = new AbortController();
    const clicked: string[] = [];
    let waiting!: () => void;
    const startedWait = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    const session = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      fakeRuntime(root, {
        browser: {
          act: async (action) => {
            if (action.type === "click" && action.locator.by === "css")
              clicked.push(action.locator.value);
          },
          wait: () => {
            waiting();
            return new Promise<void>(() => {});
          },
        },
        play: async () => {
          throw new Error("cancelled request must not play");
        },
      }),
    );
    try {
      const pending = expect(
        runBlackboxEffect(
          session.playMicrophone(
            {
              recording: {
                start: { by: "css", value: "#record" },
                stop: { by: "css", value: "#stop" },
              },
            },
            async () => toneWav([440, 554, 659]),
            abort.signal,
          ),
        ),
      ).rejects.toMatchObject({ _tag: "SessionClosedError" });
      await startedWait;
      abort.abort();
      await pending;
      expect(clicked).toEqual(["#record", "#stop"]);
      expect(session.isClosed).toBe(false);
    } finally {
      await session.cancel();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects impossible playback deadlines before starting the site's recording", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-recording-deadline-"));
    const path = join(root, "answer.wav");
    await writeFile(path, toneWav([440, 659, 988]));
    let clicks = 0;
    const session = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      fakeRuntime(root, {
        browser: {
          act: async () => {
            clicks++;
          },
        },
      }),
    );
    try {
      await expect(
        runBlackboxEffect(
          session.playMicrophone({
            path,
            timeoutMs: 1000,
            recording: {
              start: { by: "css", value: "start" },
              stop: { by: "css", value: "stop" },
            },
          }),
        ),
      ).rejects.toMatchObject({ _tag: "InvalidInputError" });
      expect(clicks).toBe(0);
      expect(session.isClosed).toBe(false);
    } finally {
      await session.cancel();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("maps injected capture and playback failures and serially cancels", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-operation-failure-"));
    let releases = 0;
    const captureSession = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      fakeRuntime(root, {
        routes: { release: async () => void releases++ },
        capture: async () => {
          throw errors.output("injected capture failure");
        },
      }),
    );
    await expect(
      runBlackboxEffect(captureSession.captureNextOutput()),
    ).rejects.toMatchObject({ _tag: "OutputCaptureError" });
    expect(releases).toBe(1);

    const answer = join(root, "answer.wav");
    await writeFile(answer, toneWav([440, 554, 659]));
    const playbackSession = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      fakeRuntime(root, {
        play: async () => {
          throw errors.microphonePlayback("injected playback failure");
        },
      }),
    );
    await expect(
      runBlackboxEffect(playbackSession.playMicrophone({ path: answer })),
    ).rejects.toMatchObject({ _tag: "MicrophonePlaybackError" });
    await rm(root, { recursive: true, force: true });
  });

  it("fails completion on injected teardown failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-teardown-failure-"));
    const session = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      fakeRuntime(root, {
        routes: {
          release: async () => {
            throw errors.pulse("injected completed teardown failure");
          },
        },
      }),
    );
    await expect(runBlackboxEffect(session.finish())).rejects.toMatchObject({
      _tag: "PulseRouteError",
    });
    const reports = await recursiveUnitFiles(root);
    expect(reports.some((file) => file.includes("failed-report"))).toBe(true);
    await rm(root, { recursive: true, force: true });
  });

  it("persists exactly the immutable report returned to its caller", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-report-integrity-"));
    const session = await BrowserAudioSession.start(
      { url: "http://example.test", artifactRoot: root },
      fakeRuntime(root),
    );
    const report = await runBlackboxEffect(session.finish());
    const directory = join(root, (await readdir(root))[0]!);
    const reportName = (await readdir(directory)).find((name) =>
      name.startsWith("json-session-report"),
    );
    expect(reportName).toBeDefined();
    const persistedBytes = await readFile(join(directory, reportName!));
    const persisted = JSON.parse(persistedBytes.toString("utf8"));
    expect(persisted).toEqual(report);
    expect(createHash("sha256").update(persistedBytes).digest("hex")).toBe(
      createHash("sha256")
        .update(Buffer.from(JSON.stringify(report, null, 2)))
        .digest("hex"),
    );
    await rm(root, { recursive: true, force: true });
  });

  it("rejects transcription of a non-audio artifact", async () => {
    const dispatcher = new BlackboxSessionDispatcher({
      recognizer: {
        transcribe: () =>
          Effect.die(new Error("recognizer must not receive a screenshot")),
      },
    });
    const session = {
      getArtifact: () => ({
        kind: "screenshot",
        id: "screenshot-1",
        sessionId: "session-1",
        path: "/tmp/screenshot.png",
        uri: "file:///tmp/screenshot.png",
        sha256: "a".repeat(64),
        bytes: 1,
        mimeType: "image/png",
      }),
      cancel: async () => undefined,
    };
    const sessions = dispatcher as unknown as {
      sessions: Map<string, typeof session>;
    };
    sessions.sessions.set("session-1", session);
    await expect(
      dispatcher.dispatch({
        method: "transcribe_audio",
        params: { sessionId: "session-1", artifactId: "screenshot-1" },
      }),
    ).rejects.toMatchObject({ _tag: "AudioValidationError", exitCode: 8 });
  });
});

function fakeRuntime(
  root: string,
  overrides: {
    launch?: () => Promise<never>;
    browser?: {
      act?: (
        action: import("../../src/blackbox/types.js").PageAction,
      ) => Promise<void>;
      wait?: () => Promise<void>;
      isUsable?: () => boolean;
    };
    routes?: { release?: () => Promise<void> };
    capture?: () => Promise<
      import("../../src/blackbox/output-capture/capture.js").CapturedRegion
    >;
    play?: () => Promise<never>;
  } = {},
): BlackboxRuntimeServices {
  const routes = {
    outputSink: "fake-output",
    outputMonitor: "fake-output.monitor",
    microphoneSink: "fake-microphone",
    microphoneSource: "fake-microphone.monitor",
    moduleIds: [1, 2],
    defaults: { sink: "default", source: "default" },
    release: overrides.routes?.release ?? (async () => undefined),
  };
  const browser = {
    page: { goto: async () => undefined },
    diagnostics: { console: [], pageErrors: [], networkFailures: [] },
    setDiagnosticSink: () => undefined,
    isUsable: overrides.browser?.isUsable ?? (() => true),
    act: overrides.browser?.act ?? (async () => undefined),
    wait: overrides.browser?.wait ?? (async () => undefined),
    close: async () => undefined,
  };
  return {
    preflight: { check: async () => ({}) },
    pulse: { createSessionRoutes: async () => routes },
    output: {
      create: () => ({
        start: async () => undefined,
        capture:
          overrides.capture ??
          (async () => {
            throw errors.output("not configured");
          }),
        close: async () => undefined,
      }),
    },
    microphone: {
      create: () => ({
        play:
          overrides.play ??
          (async () => {
            throw errors.microphonePlayback("not configured");
          }),
        close: async () => undefined,
      }),
    },
    browser: {
      launch: overrides.launch ?? (async () => browser),
    },
    artifacts: {
      create: (
        artifactRoot: string,
        sessionId: import("../../src/domain.js").SessionId,
      ) => new ArtifactStore(artifactRoot, sessionId),
    },
    codec: { normalize: normalizeAudio, durationMs },
    redactors: { create: () => new SensitiveDataRedactor() },
    reports: { build: identity },
  } as unknown as BlackboxRuntimeServices;
}

function identity<A>(value: A): A {
  return value;
}

function fakeDoctorDependencies(
  onClose: () => void,
  onRelease: () => void,
): DoctorLoopbackDependencies {
  const wav = toneWav([440, 554, 659]);
  return {
    createRoutes: async () => ({
      outputSink: "doctor-output",
      outputMonitor: "doctor-output.monitor",
      microphoneSink: "doctor-microphone",
      microphoneSource: "doctor-microphone.monitor",
      moduleIds: [91, 92],
      defaults: { sink: "default", source: "default" },
      release: async () => onRelease(),
    }),
    createRecorder: () => ({
      start: async () => undefined,
      capture: async () => ({
        wav,
        startMs: 0,
        endMs: 1100,
        durationMs: 1100,
        thresholdDb: -40,
      }),
      close: async () => onClose(),
    }),
    play: async () => undefined,
    normalize: async () => wav,
    analyze: runBlackboxOracle,
  };
}

async function recursiveUnitFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return (
    await Promise.all(
      entries.map((entry) => {
        const path = join(root, entry.name);
        return entry.isDirectory() ? recursiveUnitFiles(path) : [path];
      }),
    )
  ).flat();
}
