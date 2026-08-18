import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { Schema } from "effect";
import { toneWav } from "./audio/wav.js";
import type { SessionReport } from "./domain.js";
import { errors, FrequencySignatureSchema } from "./domain.js";
import {
  runSessionEffect,
  startSession,
  type LiveSession,
} from "./session/harness.js";
import { createSessionAnswerArtifact } from "./session/provider-port.js";

export interface Scenario {
  readonly turns: readonly {
    readonly answerText?: string | undefined;
    readonly answerPath?: string | undefined;
    readonly frequencies: readonly number[];
  }[];
  readonly timeoutMs?: number | undefined;
  readonly fixture?: { readonly port?: number | undefined } | undefined;
}
const ScenarioSchema = Schema.Struct({
  turns: Schema.Array(
    Schema.Struct({
      answerPath: Schema.optional(Schema.String),
      answerText: Schema.optional(Schema.String),
      frequencies: FrequencySignatureSchema,
    }),
  ),
  timeoutMs: Schema.optional(Schema.Number.pipe(Schema.positive())),
  fixture: Schema.optional(
    Schema.Struct({
      port: Schema.optional(
        Schema.Number.pipe(Schema.int(), Schema.nonNegative()),
      ),
    }),
  ),
});
export async function readScenario(path: string): Promise<Scenario> {
  try {
    const parsed = Schema.decodeUnknownSync(ScenarioSchema)(
      JSON.parse(await readFile(resolve(path), "utf8")),
    );
    if (parsed.turns.length === 0) throw new Error("empty turns");
    return parsed;
  } catch {
    throw errors.invalid("scenario is not valid protocol JSON");
  }
}
export async function runScenario(
  url: string,
  scenario: Scenario,
  artifactRoot: string,
  lifecycle?: {
    readonly started?: (session: LiveSession) => void;
    readonly finished?: (session: LiveSession) => void;
  },
): Promise<SessionReport> {
  const session = await startSession(
    {
      url,
      artifactRoot: resolve(artifactRoot),
      timeoutMs: scenario.timeoutMs,
      expectedSignatures: scenario.turns.map((t) => t.frequencies),
    },
    lifecycle?.started,
  );
  try {
    await runSessionEffect(session.observe());
    for (let i = 0; i < scenario.turns.length; i++) {
      const turn = scenario.turns[i]!;
      await runSessionEffect(session.waitForQuestion());
      const path = turn.answerPath;
      if (!path) {
        const artifact = await runSessionEffect(
          createSessionAnswerArtifact(session, toneWav(turn.frequencies), {
            role: "scenario-answer",
            text: turn.answerText ?? "",
            signature: turn.frequencies,
          }),
        );
        await runSessionEffect(
          session.answerWithAudio({
            artifact,
            text: turn.answerText,
            expectedFrequencies: turn.frequencies,
            otherFrequencies: scenario.turns.find((_, n) => n !== i)
              ?.frequencies,
          }),
        );
      } else
        await runSessionEffect(
          session.answerWithAudio({
            path,
            text: turn.answerText,
            expectedFrequencies: turn.frequencies,
            otherFrequencies: scenario.turns.find((_, n) => n !== i)
              ?.frequencies,
          }),
        );
      await runSessionEffect(session.waitForResult());
    }
    return await runSessionEffect(session.finish());
  } catch (error) {
    await session.abort();
    throw error;
  } finally {
    lifecycle?.finished?.(session);
  }
}
