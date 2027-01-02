#!/usr/bin/env node
import { createInterface } from "node:readline";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir, tmpdir } from "node:os";
import { chromium } from "playwright";
import { ffmpegAvailable, normalizeAudio } from "./audio/codec.js";
import { parseCanonicalWav } from "./audio/wav.js";
import { startFixture } from "./fixture.js";
import { errors, isHarnessError, type HarnessError } from "./domain.js";
import { assertSafeCleanup } from "./artifacts/store.js";
import {
  pulsePreflight,
  releaseAllOwnedPulseRoutes,
} from "./blackbox/pulse/router.js";
import { runProcess } from "./blackbox/process.js";
import { doctorLoopback } from "./blackbox/doctor.js";
import {
  readBlackboxScenario,
  runBlackboxScenario,
} from "./blackbox/application.js";
import { cancelAllBlackboxResources } from "./blackbox/session.js";
import { blackboxDispatcherFromEnv } from "./blackbox/protocol.js";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { version } from "./version.js";
import {
  useBrowserAudio,
  openPortableAudio,
} from "./blackbox/browser/portable.js";

const args = process.argv.slice(2);
const command = args[0];
const demoScenario = fileURLToPath(
  new URL(
    "../fixtures/speaking-site/scenarios/blackbox-two-turn.json",
    import.meta.url,
  ),
);
const activeFinalizers = new Set<(reason: HarnessError) => Promise<void>>();
let handlingSignal = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    if (handlingSignal) return;
    handlingSignal = true;
    const error = errors.interrupted(signal);
    const keepAlive = setInterval(() => undefined, 1000);
    void (async () => {
      const settled = await Promise.allSettled([
        ...[...activeFinalizers].map((close) => close(error)),
        cancelAllBlackboxResources(error),
      ]);
      settled.push(
        await releaseAllOwnedPulseRoutes().then(
          (): PromiseSettledResult<void> => ({
            status: "fulfilled",
            value: undefined,
          }),
          (reason): PromiseSettledResult<void> => ({
            status: "rejected",
            reason,
          }),
        ),
      );
      const context = error.context as Record<string, unknown>;
      const suppressed = Array.isArray(context.suppressed)
        ? [...context.suppressed]
        : [];
      for (const result of settled) {
        if (result.status !== "rejected") continue;
        const reason = result.reason;
        suppressed.push(
          isHarnessError(reason)
            ? {
                operation: "signal-finalizer",
                tag: reason._tag,
                message: reason.message,
                context: reason.context,
              }
            : {
                operation: "signal-finalizer",
                tag: reason instanceof Error ? reason.name : "Error",
                message:
                  reason instanceof Error ? reason.message : String(reason),
              },
        );
      }
      if (suppressed.length) {
        context.suppressed = suppressed;
        process.stderr.write(
          `${JSON.stringify({ tag: error._tag, message: error.message, suppressed })}\n`,
        );
      }
      return error.exitCode;
    })()
      .then((exitCode) => process.exit(exitCode))
      .finally(() => {
        clearInterval(keepAlive);
      });
  });
}
function option(name: string) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
function output(value: unknown) {
  process.stdout.write(JSON.stringify(value) + "\n");
}
function failure(error: unknown) {
  if (!isHarnessError(error)) {
    output({
      ok: false,
      error: {
        tag: "InternalDefect",
        message: "unexpected internal failure",
        context: {},
      },
    });
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  const e = error;
  output({
    ok: false,
    error: { tag: e._tag, message: e.message, context: e.context },
  });
  process.exitCode = e.exitCode;
}

async function doctor() {
  if (useBrowserAudio()) {
    const shutdown = new AbortController();
    const task = runPortableDoctor(shutdown.signal);
    const finalize = async (reason: HarnessError) => {
      shutdown.abort(reason);
      await task;
    };
    activeFinalizers.add(finalize);
    try {
      await task;
    } finally {
      activeFinalizers.delete(finalize);
    }
    return;
  }
  const nodeOk = Number(process.versions.node.split(".")[0]) >= 22;
  type DoctorCheck = { ok: boolean; [key: string]: unknown };
  const checks: {
    platform: DoctorCheck;
    node: DoctorCheck;
    ffmpeg: DoctorCheck;
    chromium: DoctorCheck;
    pulse: DoctorCheck;
    loopback?: DoctorCheck;
  } = {
    platform: {
      ok: process.platform === "linux",
      value: process.platform,
      ...(process.platform !== "linux"
        ? {
            suggestion:
              "run black-box mode on Linux with PulseAudio or pipewire-pulse",
            check: "platform",
          }
        : {}),
    },
    node: {
      ok: nodeOk,
      version: process.versions.node,
      ...(!nodeOk
        ? { suggestion: "install Node.js 22 or newer", check: "node" }
        : {}),
    },
    ffmpeg: { ok: false },
    chromium: { ok: false, path: chromium.executablePath() },
    pulse: { ok: false },
  };
  try {
    checks.ffmpeg = await ffmpegProbe();
  } catch (e) {
    checks.ffmpeg = {
      ok: false,
      error: doctorError(e),
      suggestion: "install FFmpeg with WAV/PCM conversion support",
    };
  }
  try {
    checks.pulse = { ok: true, ...(await pulsePreflight()) };
  } catch (e) {
    checks.pulse = {
      ok: false,
      error: isHarnessError(e)
        ? { tag: e._tag, message: e.message, context: e.context }
        : String(e),
    };
  }
  if (args.includes("--loopback") && checks.pulse.ok) {
    try {
      checks.loopback = await doctorLoopback();
    } catch (e) {
      checks.loopback = {
        ok: false,
        error: isHarnessError(e)
          ? { tag: e._tag, message: e.message, context: e.context }
          : String(e),
      };
    }
  }
  try {
    const browser = await chromium.launch({
      headless: true,
      channel: "chromium",
      chromiumSandbox: process.env.BAB_CHROMIUM_SANDBOX !== "off",
    });
    await browser.close();
    checks.chromium.ok = true;
  } catch (e) {
    checks.chromium.error = doctorError(e);
    checks.chromium.suggestion =
      "run `browser-audio-bridge install-browser` for this package version";
  }
  const ok = Object.values(checks).every((check) => check.ok);
  output({ ok, checks });
  if (!ok) process.exitCode = 3;
}
async function runPortableDoctor(signal: AbortSignal) {
  let root: string | undefined;
  let fixture: Awaited<ReturnType<typeof startFixture>> | undefined;
  try {
    if (args.includes("--loopback")) {
      root = await mkdtemp(resolve(tmpdir(), "bab-browser-doctor-"));
      signal.throwIfAborted();
      fixture = await startFixture(0, undefined, "blackbox");
      signal.throwIfAborted();
      await runBlackboxScenario(
        fixture.url,
        await readBlackboxScenario(demoScenario),
        root,
      );
    } else {
      const audio = await openPortableAudio([]);
      try {
        await audio.recorder.close();
      } finally {
        await audio.browser.close();
      }
    }
    output({
      ok: true,
      checks: {
        platform: { ok: true, value: process.platform },
        browserAudio: { ok: true },
        ...(args.includes("--loopback") ? { loopback: { ok: true } } : {}),
      },
    });
  } catch (cause) {
    output({
      ok: false,
      checks: { browserAudio: { ok: false, error: doctorError(cause) } },
    });
    process.exitCode = 3;
  } finally {
    await fixture?.close();
    if (root) await rm(root, { recursive: true, force: true });
  }
}
function doctorError(error: unknown): unknown {
  return isHarnessError(error)
    ? { tag: error._tag, message: error.message, context: error.context }
    : { message: error instanceof Error ? error.message : String(error) };
}
async function run() {
  const demo = command === "demo";
  const url = demo ? "http://127.0.0.1:0" : option("--url"),
    scenarioPath = demo ? demoScenario : option("--scenario"),
    artifacts =
      option("--artifacts") ??
      (demo
        ? (process.env.BAB_ARTIFACT_ROOT ??
          resolve(homedir(), ".local/state/browser-audio-bridge"))
        : undefined);
  if (!url || !scenarioPath || !artifacts)
    throw errors.invalid("run requires --url, --scenario, and --artifacts");
  const mode = option("--mode") ?? "blackbox";
  if (mode !== "blackbox" && mode !== "controlled")
    throw errors.mode("mode must be blackbox or controlled");
  const controlledApplication =
    mode === "controlled" ? await import("./application.js") : undefined;
  const scenario =
    mode === "blackbox"
      ? await readBlackboxScenario(scenarioPath)
      : await controlledApplication!.readScenario(scenarioPath);
  let fixture: Awaited<ReturnType<typeof startFixture>> | undefined;
  let sessionFinalizer: ((reason: HarnessError) => Promise<void>) | undefined;
  const closeFixture = async () => {
    await fixture?.close();
  };
  activeFinalizers.add(closeFixture);
  const sessionLifecycle = {
    started: (session: { cancel: (reason: HarnessError) => Promise<void> }) => {
      sessionFinalizer = (reason) => session.cancel(reason);
      activeFinalizers.add(sessionFinalizer);
    },
    finished: () => {
      if (sessionFinalizer) activeFinalizers.delete(sessionFinalizer);
      sessionFinalizer = undefined;
    },
  };
  let actual = url;
  try {
    if (scenario.fixture) {
      const parsed = new URL(url);
      fixture = await startFixture(
        demo ? 0 : (scenario.fixture.port ?? Number(parsed.port || 0)),
        undefined,
        mode,
      );
      actual = fixture.url;
    }
    const report =
      mode === "blackbox"
        ? await runBlackboxScenario(
            actual,
            scenario as Awaited<ReturnType<typeof readBlackboxScenario>>,
            resolve(artifacts),
            sessionLifecycle,
          )
        : await controlledApplication!.runScenario(
            actual,
            scenario as never,
            resolve(artifacts),
            sessionLifecycle,
          );
    output({ ok: true, report });
  } finally {
    await fixture?.close();
    if (sessionFinalizer) activeFinalizers.delete(sessionFinalizer);
    activeFinalizers.delete(closeFixture);
  }
}
async function stdio(mcp = false) {
  const mode = option("--mode") ?? "blackbox";
  if (mode !== "blackbox" && mode !== "controlled")
    throw errors.mode("mode must be blackbox or controlled");
  if (mcp) {
    let dispatcher:
      { close: (reason?: HarnessError) => Promise<void> } | undefined;
    const close = async (reason: HarnessError) => {
      await dispatcher?.close(reason);
    };
    activeFinalizers.add(close);
    await import("./mcp/server.js").then((m) =>
      m.runMcpServer(
        (value) => {
          dispatcher = value;
        },
        mode,
        args.includes("--legacy-tools"),
      ),
    );
    return;
  }
  const controlledProtocol =
    mode === "controlled" ? await import("./protocol.js") : undefined;
  const dispatcher =
    mode === "controlled"
      ? new controlledProtocol!.SessionDispatcher(
          args.includes("--offline-providers"),
        )
      : blackboxDispatcherFromEnv();
  const close = async (reason: HarnessError) => {
    await dispatcher.close(reason);
  };
  activeFinalizers.add(close);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let input:
      | {
          id?: string | undefined;
          method: string;
          params?: Record<string, unknown> | undefined;
        }
      | undefined;
    try {
      const json = JSON.parse(line);
      if (mode === "controlled") {
        const parsed = controlledProtocol!.CommandSchema.parse(json);
        input = parsed;
        const result = await dispatcher.dispatch(parsed);
        output({ id: parsed.id, ok: true, result });
      } else {
        input =
          json && typeof json === "object" ? (json as typeof input) : undefined;
        const result = await dispatcher.dispatch(json);
        output({ id: input?.id, ok: true, result });
      }
    } catch (error) {
      const e = isHarnessError(error)
        ? error
        : errors.invalid("invalid NDJSON command");
      output({
        id: input?.id,
        ok: false,
        error: { tag: e._tag, message: e.message, context: e.context },
      });
    }
  }
  await dispatcher.close();
  activeFinalizers.delete(close);
}
async function ffmpegProbe() {
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(resolve(tmpdir(), "bab-ffmpeg-probe-"));
  const source = resolve(root, "probe.wav");
  try {
    const version = await ffmpegAvailable();
    await runProcess(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=0.1:sample_rate=44100",
        "-ac",
        "2",
        source,
      ],
      { timeoutMs: 5000 },
    );
    parseCanonicalWav(await normalizeAudio(await readFile(source)));
    return { ok: true, version, normalization: "mono PCM16 48 kHz" };
  } catch (cause) {
    throw errors.dependency("FFmpeg normalization probe failed", {
      check: "ffmpeg-normalization",
      suggestion: "install FFmpeg with WAV/PCM conversion support",
      cause: String(cause),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
function duration(value: string): number {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(value);
  if (!match)
    throw errors.invalid("duration must look like 500ms, 30m, 12h, or 7d");
  return (
    Number(match[1]) *
    { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2]!]!
  );
}
async function clean() {
  const target = option("--artifacts"),
    root = option("--root"),
    age = option("--older-than");
  if (!target || !root || !age)
    throw errors.invalid(
      "clean requires --artifacts, --root, and --older-than",
    );
  const safe = assertSafeCleanup(target, root);
  const info = await stat(safe);
  if (Date.now() - info.mtimeMs < duration(age)) {
    output({
      ok: true,
      removed: null,
      reason: "target is newer than retention threshold",
    });
    return;
  }
  await rm(safe, { recursive: true, force: true });
  output({ ok: true, removed: safe });
}
const usage = `Browser Audio Bridge ${version}
  install-browser [--with-deps]   Install this version's Playwright Chromium
  doctor --loopback              Check browser audio routing
  mcp [--stdio] [--legacy-tools] Start the MCP server on stdin/stdout
  session --stdio                Start an NDJSON session server
  demo [--artifacts DIR]         Run the bundled two-turn local website demo
  run --url URL --scenario FILE --artifacts DIR
  clean --root DIR --artifacts DIR --older-than AGE
`;

try {
  if (!command || command === "--help" || command === "-h")
    process.stdout.write(usage);
  else if (command === "--version") process.stdout.write(`${version}\n`);
  else if (command === "install-browser") {
    const playwright = createRequire(import.meta.url).resolve(
      "playwright/package.json",
    );
    const cli = resolve(dirname(playwright), "cli.js");
    execFileSync(
      process.execPath,
      [
        cli,
        "install",
        "chromium",
        ...args
          .slice(1)
          .filter(
            (argument) =>
              argument === "--with-deps" || argument === "--dry-run",
          ),
      ],
      { stdio: "inherit" },
    );
  } else if (command === "doctor") await doctor();
  else if (command === "run" || command === "demo") await run();
  else if (command === "session" && args.includes("--stdio")) await stdio();
  else if (command === "mcp") await stdio(true);
  else if (command === "clean") await clean();
  else throw errors.invalid("unknown command; run browser-audio-bridge --help");
} catch (error) {
  if (command === "mcp") {
    process.stderr.write(
      `browser-audio-bridge: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = isHarnessError(error) ? error.exitCode : 1;
  } else failure(error);
}
