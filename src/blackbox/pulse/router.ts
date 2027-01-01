import { Context, Layer } from "effect";
import { randomBytes } from "node:crypto";
import { errors } from "../../domain.js";
import { runProcess } from "../process.js";
import { pulseClientEnvironment } from "./environment.js";

export interface PulseDefaults {
  sink: string;
  source: string;
}
export interface PulseRoutes {
  outputSink: string;
  outputMonitor: string;
  microphoneSink: string;
  microphoneSource: string;
  moduleIds: readonly number[];
  defaults: PulseDefaults;
  release(): Promise<void>;
}
const activeRouteFinalizers = new Set<() => Promise<void>>();

export async function releaseAllOwnedPulseRoutes(): Promise<void> {
  const results = await Promise.allSettled(
    [...activeRouteFinalizers].map((release) => release()),
  );
  const failures = results.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failures.length)
    throw errors.pulse("emergency Pulse route cleanup failed", {
      suppressed: failures.map((failure) => String(failure.reason)),
    });
}

export type PulseCommand = (args: readonly string[]) => Promise<string>;
async function pactl(args: readonly string[]): Promise<string> {
  try {
    return (
      await runProcess("pactl", args, {
        timeoutMs: 5000,
        env: pulseClientEnvironment(),
      })
    ).stdout
      .toString()
      .trim();
  } catch (cause) {
    throw errors.dependency(
      "PulseAudio command failed; install pactl and start PulseAudio or pipewire-pulse",
      { check: `pactl ${args[0]}`, cause: String(cause) },
    );
  }
}
async function unloadOwned(
  id: number,
  command: PulseCommand = pactl,
): Promise<void> {
  try {
    await command(["unload-module", String(id)]);
  } catch (cause) {
    if (/no such entity|not found/i.test(String(cause))) return;
    throw cause;
  }
}
export async function pulseDefaults(
  command: PulseCommand = pactl,
): Promise<PulseDefaults> {
  const info = await command(["info"]);
  const sink = /^Default Sink:\s*(.+)$/m.exec(info)?.[1];
  const source = /^Default Source:\s*(.+)$/m.exec(info)?.[1];
  if (!sink || !source)
    throw errors.dependency("Pulse server did not report default sink/source", {
      check: "pulse-server",
    });
  return { sink, source };
}
export function pulseName(sessionId: string, role: string): string {
  const clean = sessionId.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 24);
  return `bab_${role}_${clean}_${randomBytes(6).toString("hex")}`;
}
let routeAcquisitionTail: Promise<void> = Promise.resolve();
export async function createSessionRoutes(
  sessionId: string,
  command: PulseCommand = pactl,
): Promise<PulseRoutes> {
  let unlock!: () => void;
  const turn = new Promise<void>((resolve) => {
      unlock = resolve;
    }),
    previous = routeAcquisitionTail;
  routeAcquisitionTail = previous.then(
    () => turn,
    () => turn,
  );
  await previous.catch(() => undefined);
  try {
    return await acquireSessionRoutes(sessionId, command);
  } finally {
    unlock();
  }
}

async function acquireSessionRoutes(
  sessionId: string,
  command: PulseCommand,
): Promise<PulseRoutes> {
  if (process.platform !== "linux")
    throw errors.dependency("black-box audio requires Linux", {
      check: "platform",
      suggestion: "run on Linux with PulseAudio or pipewire-pulse",
    });
  const defaults = await pulseDefaults(command);
  const outputSink = pulseName(sessionId, "out");
  const microphoneSink = pulseName(sessionId, "mic");
  const microphoneSource = pulseName(sessionId, "input");
  const ids: number[] = [];

  async function load(module: string, ...args: string[]) {
    const result = (await command(["load-module", module, ...args])).trim();
    const id = Number(result);
    if (!/^\d+$/.test(result) || !Number.isSafeInteger(id))
      throw errors.pulse("Pulse returned an invalid module ID", { module });
    ids.push(id);
  }
  try {
    for (const name of [outputSink, microphoneSink])
      await load(
        "module-null-sink",
        `sink_name=${name}`,
        "rate=48000",
        "channels=1",
        `sink_properties=device.description=${name}`,
      );

    // Chromium ignores sink monitors in microphone discovery. Publish the
    // microphone monitor as an ordinary virtual source, even on headless hosts.
    await load(
      "module-remap-source",
      `master=${microphoneSink}.monitor`,
      `source_name=${microphoneSource}`,
      "rate=48000",
      "channels=1",
      "remix=no",
      `source_properties=device.description=${microphoneSource}`,
    );
    for (const [kind, required] of [
      ["sinks", [outputSink, microphoneSink]],
      ["sources", [`${outputSink}.monitor`, microphoneSource]],
    ] as const) {
      const names = (await command(["list", "short", kind]))
        .split("\n")
        .map((entry) => entry.split("\t")[1]);
      for (const name of required)
        if (!names.includes(name))
          throw errors.pulse("created Pulse device could not be resolved", {
            kind,
            name,
          });
    }
  } catch (cause) {
    const suppressed: Record<string, unknown>[] = [];
    for (const id of [...ids].reverse()) {
      try {
        await unloadOwned(id, command);
      } catch (error) {
        suppressed.push(pulseCause(error));
      }
    }
    const after = await pulseDefaults(command).catch((error) => {
      suppressed.push(pulseCause(error));
      return undefined;
    });
    if (
      after &&
      (after.sink !== defaults.sink || after.source !== defaults.source)
    )
      suppressed.push({
        name: "PulseDefaultChanged",
        message: "Pulse defaults changed during partial route acquisition",
      });
    throw errors.pulse("private Pulse route acquisition failed", {
      cause: String(cause),
      ...(suppressed.length ? { suppressed } : {}),
      ownedModuleIds: ids,
    });
  }
  let released = false;
  let releasing: Promise<void> | undefined;
  const release = async () => {
    if (released) return;
    if (releasing) return releasing;
    releasing = (async () => {
      const failures: Record<string, unknown>[] = [];
      for (const id of [...ids].reverse())
        try {
          await unloadOwned(id, command);
        } catch (e) {
          failures.push(pulseCause(e));
        }
      const after = await pulseDefaults(command).catch((e) => {
        failures.push(pulseCause(e));
        return undefined;
      });
      if (
        after &&
        (after.sink !== defaults.sink || after.source !== defaults.source)
      )
        failures.push({
          name: "PulseDefaultChanged",
          message: "Pulse default sink/source changed during session",
        });
      if (failures.length)
        throw errors.pulse("failed to release private Pulse routes", {
          failures,
        });
      released = true;
      activeRouteFinalizers.delete(release);
    })();
    try {
      await releasing;
    } finally {
      releasing = undefined;
    }
  };
  activeRouteFinalizers.add(release);
  return {
    outputSink,
    outputMonitor: `${outputSink}.monitor`,
    microphoneSink,
    microphoneSource,
    moduleIds: ids,
    defaults,
    release,
  };
}

function pulseCause(cause: unknown): Record<string, unknown> {
  return cause instanceof Error
    ? {
        name: cause.name,
        message: cause.message,
        tag: (cause as { _tag?: string })._tag,
        context: (cause as { context?: Record<string, unknown> }).context,
      }
    : { name: "Error", message: String(cause) };
}

export class PulseAudioRouter extends Context.Tag("PulseAudioRouter")<
  PulseAudioRouter,
  { createSessionRoutes: typeof createSessionRoutes }
>() {}
export const PulseAudioRouterLive = Layer.succeed(
  PulseAudioRouter,
  PulseAudioRouter.of({ createSessionRoutes }),
);

export async function pulsePreflight(): Promise<Record<string, unknown>> {
  const info = await pactl(["info"]),
    defaults = await pulseDefaults();
  for (const executable of ["parec", "paplay"])
    await runProcess(executable, ["--version"], { timeoutMs: 5000 }).catch(
      () => {
        throw errors.dependency(`${executable} is unavailable`, {
          check: executable,
          suggestion: "install PulseAudio client utilities",
        });
      },
    );
  return {
    ok: true,
    server: /^Server Name:\s*(.+)$/m.exec(info)?.[1] ?? "Pulse-compatible",
    defaults,
    devices: "parec/paplay Pulse input-output",
  };
}
