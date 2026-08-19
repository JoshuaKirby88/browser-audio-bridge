import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { Schema } from "effect";
import { toneWav } from "../audio/wav.js";
import { AbsolutePath, HttpUrl, errors } from "../domain.js";
import {
  BlackboxOutputWaitInputEffectSchema,
  BlackboxPageActionEffectSchema,
  BlackboxPageConditionEffectSchema,
  TimeoutMs,
  decodeBlackboxExternal,
} from "./types.js";
import {
  runBlackboxEffect,
  startDecodedBlackboxSession,
  type BrowserAudioSession,
} from "./session.js";

const frequencies = Schema.Array(Schema.Number.pipe(Schema.positive())).pipe(
  Schema.filter((values) => values.length >= 1 && values.length <= 12),
);
const StepEffectSchema = Schema.Union(
  Schema.Struct({ method: Schema.Literal("observe") }),
  Schema.Struct({
    method: Schema.Literal("act"),
    action: BlackboxPageActionEffectSchema,
  }),
  Schema.Struct({
    method: Schema.Literal("waitForPage"),
    condition: BlackboxPageConditionEffectSchema,
    timeoutMs: Schema.optional(TimeoutMs),
  }),
  Schema.Struct({
    method: Schema.Literal("captureNextOutput"),
    options: Schema.optional(BlackboxOutputWaitInputEffectSchema),
  }),
  Schema.Struct({
    method: Schema.Literal("playMicrophone"),
    path: Schema.optional(AbsolutePath),
    frequencies: Schema.optional(frequencies),
  }).pipe(
    Schema.filter(
      (value) => Boolean(value.path) !== Boolean(value.frequencies),
    ),
  ),
);
export const BlackboxScenarioEffectSchema = Schema.Struct({
  fixture: Schema.optional(
    Schema.Struct({
      port: Schema.optional(
        Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
      ),
    }),
  ),
  timeoutMs: Schema.optional(TimeoutMs),
  steps: Schema.Array(StepEffectSchema).pipe(
    Schema.filter((steps) => steps.length > 0),
  ),
});
export type BlackboxScenario = typeof BlackboxScenarioEffectSchema.Type;

export async function readBlackboxScenario(
  path: string,
): Promise<BlackboxScenario> {
  try {
    return decodeBlackboxExternal(
      BlackboxScenarioEffectSchema,
      JSON.parse(await readFile(resolve(path), "utf8")),
    );
  } catch (cause) {
    throw errors.invalid("invalid black-box scenario", {
      cause: String(cause),
    });
  }
}

export async function runBlackboxScenario(
  url: string,
  scenario: BlackboxScenario,
  artifactRoot: string,
  lifecycle?: {
    starting?: (cancel: (reason: unknown) => Promise<void>) => void;
    started?: (session: BrowserAudioSession) => void;
    finished?: () => void;
  },
) {
  let startupCancel: ((reason: unknown) => Promise<void>) | undefined;
  lifecycle?.starting?.(
    (reason) => startupCancel?.(reason) ?? Promise.resolve(),
  );
  const session = await startDecodedBlackboxSession(
    {
      url: decodeBlackboxExternal(HttpUrl, url),
      artifactRoot: decodeBlackboxExternal(AbsolutePath, resolve(artifactRoot)),
      ...(scenario.timeoutMs ? { timeoutMs: scenario.timeoutMs } : {}),
    },
    (cancel) => {
      startupCancel = cancel;
    },
  );
  lifecycle?.started?.(session);
  let temporary: string | undefined;
  try {
    for (const step of scenario.steps) {
      if (step.method === "observe") await runBlackboxEffect(session.observe());
      else if (step.method === "act")
        await runBlackboxEffect(session.act(step.action));
      else if (step.method === "waitForPage")
        await runBlackboxEffect(
          session.waitForPage(
            step.condition,
            step.timeoutMs ? { timeoutMs: step.timeoutMs } : {},
          ),
        );
      else if (step.method === "captureNextOutput")
        await runBlackboxEffect(session.captureNextOutput(step.options));
      else {
        let path = step.path;
        if (!path) {
          temporary ??= await mkdtemp(join(tmpdir(), "bab-scenario-"));
          const generated = join(temporary, `tone-${Math.random()}.wav`);
          await writeFile(generated, toneWav(step.frequencies!));
          path = decodeBlackboxExternal(AbsolutePath, generated);
        }
        await runBlackboxEffect(session.playMicrophone({ path }));
      }
    }
    return await runBlackboxEffect(session.finish());
  } catch (cause) {
    await session.cancel(cause);
    throw cause;
  } finally {
    lifecycle?.finished?.();
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}
