#!/usr/bin/env node
import { createInterface } from "node:readline";
import { rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { ffmpegAvailable } from "./audio/codec.js";
import { runScenario, readScenario } from "./application.js";
import { startFixture } from "./fixture.js";
import { errors, isHarnessError, type HarnessError } from "./domain.js";
import { CommandSchema, SessionDispatcher, type Command } from "./protocol.js";
import { assertSafeCleanup } from "./artifacts/store.js";

const args = process.argv.slice(2);
const command = args[0];
const activeFinalizers = new Set<(reason: HarnessError) => Promise<void>>();
let handlingSignal = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    if (handlingSignal) return;
    handlingSignal = true;
    const error = errors.interrupted(signal);
    void Promise.allSettled(
      [...activeFinalizers].map((close) => close(error)),
    ).finally(() => process.exit(error.exitCode));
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
  const checks: any = {
    node: {
      ok: Number(process.versions.node.split(".")[0]) >= 22,
      version: process.versions.node,
    },
    ffmpeg: { ok: false },
    chromium: { ok: false, path: chromium.executablePath() },
  };
  try {
    checks.ffmpeg = { ok: true, version: await ffmpegAvailable() };
  } catch (e) {
    checks.ffmpeg = { ok: false, error: String(e) };
  }
  try {
    const browser = await chromium.launch({ headless: true });
    await browser.close();
    checks.chromium.ok = true;
  } catch (e) {
    checks.chromium.error = String(e);
  }
  const ok = Object.values(checks).every((c: any) => c.ok);
  output({ ok, checks });
  if (!ok) process.exitCode = 3;
}
async function run() {
  const url = option("--url"),
    scenarioPath = option("--scenario"),
    artifacts = option("--artifacts");
  if (!url || !scenarioPath || !artifacts)
    throw errors.invalid("run requires --url, --scenario, and --artifacts");
  const scenario = await readScenario(scenarioPath);
  let fixture: Awaited<ReturnType<typeof startFixture>> | undefined;
  let activeSession: import("./session/harness.js").LiveSession | undefined;
  const closeSession = async (reason: HarnessError) => {
    await activeSession?.cancel(reason);
  };
  const closeFixture = async () => {
    await fixture?.close();
  };
  activeFinalizers.add(closeSession);
  activeFinalizers.add(closeFixture);
  let actual = url;
  try {
    if (scenario.fixture) {
      const parsed = new URL(url);
      fixture = await startFixture(
        scenario.fixture.port ?? Number(parsed.port || 0),
      );
      actual = fixture.url;
    }
    const report = await runScenario(actual, scenario, resolve(artifacts), {
      started: (session) => {
        activeSession = session;
      },
      finished: () => {
        activeSession = undefined;
      },
    });
    output({ ok: true, report });
  } finally {
    await fixture?.close();
    activeFinalizers.delete(closeSession);
    activeFinalizers.delete(closeFixture);
  }
}
async function stdio(mcp = false) {
  if (mcp) {
    let dispatcher: SessionDispatcher | undefined;
    const close = async (reason: HarnessError) => {
      await dispatcher?.close(reason);
    };
    activeFinalizers.add(close);
    await import("./mcp/server.js").then((m) =>
      m.runMcpServer((value) => {
        dispatcher = value;
      }, args.includes("--offline-providers")),
    );
    return;
  }
  const dispatcher = new SessionDispatcher(
    args.includes("--offline-providers"),
  );
  const close = async (reason: HarnessError) => {
    await dispatcher.close(reason);
  };
  activeFinalizers.add(close);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let input: Command;
    try {
      input = CommandSchema.parse(JSON.parse(line));
      const result = await dispatcher.dispatch(input);
      output({ id: input.id, ok: true, result });
    } catch (error) {
      const e = isHarnessError(error)
        ? error
        : errors.invalid("invalid NDJSON command");
      output({
        id: (input! as Command)?.id,
        ok: false,
        error: { tag: e._tag, message: e.message, context: e.context },
      });
    }
  }
  await dispatcher.close();
  activeFinalizers.delete(close);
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
try {
  if (command === "doctor") await doctor();
  else if (command === "run") await run();
  else if (command === "session" && args.includes("--stdio")) await stdio();
  else if (command === "mcp" && args.includes("--stdio")) await stdio(true);
  else if (command === "clean") await clean();
  else
    throw errors.invalid(
      "usage: browser-audio-bridge doctor|run|session --stdio|mcp --stdio|clean",
    );
} catch (error) {
  failure(error);
}
