import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { Effect, Schema } from "effect";
import { ArtifactStore, assertSafeCleanup } from "../../src/artifacts/store.js";
import { SensitiveDataRedactor } from "../../src/artifacts/redactor.js";
import { analyzeSignature } from "../../src/audio/oracle.js";
import { normalizeAudio } from "../../src/audio/codec.js";
import {
  parseCanonicalWav,
  signatureForText,
  toneWav,
} from "../../src/audio/wav.js";
import {
  asId,
  errors,
  InvalidInputError,
  MicrophoneEventV1Schema,
  QuestionDeclarationV1Schema,
  SessionStateSchema,
  TimelineEventSchema,
  type AudioArtifact,
  type QuestionTurn,
  type SessionState,
  type SynthesisError,
} from "../../src/domain.js";
import { reduce } from "../../src/controlled-site/reducer.js";
import { runSessionEffect } from "../../src/session/harness.js";
import type { SpeakingSession } from "../../src/session/harness.js";
import {
  ManifestSpeechRecognizerLive,
  SpeechRecognizer,
  SpeechSynthesizer,
  ToneSpeechSynthesizerLive,
  type SpeechSynthesizerService,
} from "../../src/providers/index.js";
import { McpToolSchemas, SessionDispatcher } from "../../src/protocol.js";

const temporaryRoots: string[] = [];
async function temporaryRoot(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  temporaryRoots.push(root);
  return root;
}
afterEach(async () => {
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("session reducer", () => {
  const sid = asId.session("session-test"),
    audio = {
      kind: "audio" as const,
      id: asId.artifact("a"),
      sessionId: sid,
      path: asId.path("/tmp/a.wav"),
      uri: "file:///tmp/a.wav",
      sha256: asId.sha("a".repeat(64)),
      bytes: 44,
      mimeType: "audio/wav",
      format: {
        encoding: "pcm_s16le" as const,
        sampleRate: 48000 as const,
        channels: 1 as const,
      },
    };
  const turn: QuestionTurn = {
    turnId: asId.turn("turn-1"),
    questionId: asId.question("question-1"),
    source: audio,
  };
  it("accepts every legal transition", () => {
    let s: SessionState = { _tag: "starting", sessionId: sid };
    s = reduce(s, { tag: "browser.ready" });
    s = reduce(s, { tag: "question.ready", turn });
    s = reduce(s, { tag: "answer.queued", turn: { ...turn, answer: audio } });
    s = reduce(s, { tag: "answer.playbackEnded" });
    s = reduce(s, { tag: "submission.observed", completedTurns: 1 });
    s = reduce(s, {
      tag: "session.finished",
      reportId: asId.artifact("report"),
    });
    expect(s._tag).toBe("finished");
    expect(() => reduce(s, { tag: "browser.ready" })).toThrow(/closed/);
  });
  it("rejects out-of-order and cross-turn events", () => {
    const start: SessionState = { _tag: "starting", sessionId: sid };
    expect(() => reduce(start, { tag: "answer.playbackEnded" })).toThrow(
      /invalid transition/,
    );
    const ready = reduce(reduce(start, { tag: "browser.ready" }), {
      tag: "question.ready",
      turn,
    });
    expect(() =>
      reduce(ready, {
        tag: "answer.queued",
        turn: { ...turn, turnId: asId.turn("turn-2"), answer: audio },
      }),
    ).toThrow(/current turn/);
  });
  it("tracks multiple completed turns without parsing branded identifiers", () => {
    let state: SessionState = reduce(
      { _tag: "starting", sessionId: sid },
      { tag: "browser.ready" },
    );
    for (let completed = 1; completed <= 2; completed++) {
      const current = { ...turn, turnId: asId.turn(`opaque-${completed}`) };
      state = reduce(state, { tag: "question.ready", turn: current });
      state = reduce(state, {
        tag: "answer.queued",
        turn: { ...current, answer: audio },
      });
      state = reduce(state, { tag: "answer.playbackEnded" });
      state = reduce(state, {
        tag: "submission.observed",
        completedTurns: completed,
      });
      expect(state).toMatchObject({
        completedTurns: completed,
        nextTurn: completed + 1,
      });
    }
  });
  it("allows failure from every nonterminal state and rejects both terminals", () => {
    const failure = { tag: "InterruptedError", message: "stopped" };
    const starting: SessionState = { _tag: "starting", sessionId: sid };
    const awaitingQuestion = reduce(starting, { tag: "browser.ready" });
    const questionReady = reduce(awaitingQuestion, {
      tag: "question.ready",
      turn,
    });
    const answering = reduce(questionReady, {
      tag: "answer.queued",
      turn: { ...turn, answer: audio },
    });
    const awaitingResult = reduce(answering, {
      tag: "answer.playbackEnded",
    });
    for (const state of [
      starting,
      awaitingQuestion,
      questionReady,
      answering,
      awaitingResult,
    ])
      expect(reduce(state, { tag: "session.failed", failure })._tag).toBe(
        "failed",
      );
    expect(() =>
      reduce(awaitingResult, {
        tag: "submission.observed",
        completedTurns: 0.5,
      }),
    ).toThrow(/positive integer/);
    const finished = reduce(
      reduce(awaitingResult, {
        tag: "submission.observed",
        completedTurns: 1,
      }),
      { tag: "session.finished", reportId: asId.artifact("report") },
    );
    const failed = reduce(starting, { tag: "session.failed", failure });
    expect(() => reduce(finished, { tag: "session.failed", failure })).toThrow(
      /closed/,
    );
    expect(() => reduce(failed, { tag: "session.failed", failure })).toThrow(
      /closed/,
    );
  });
  it("decodes concrete state and page payload schemas", () => {
    expect(() =>
      Schema.decodeUnknownSync(SessionStateSchema)({
        _tag: "questionReady",
        sessionId: sid,
        turn: null,
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(QuestionDeclarationV1Schema)({
        protocolVersion: 2,
        turnId: "t",
        questionId: "q",
        sourceUrl: "/q.wav",
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(MicrophoneEventV1Schema)({
        protocolVersion: 1,
        turnId: "t",
        phase: "bogus",
        streamId: "s",
        trackId: "x",
      }),
    ).toThrow();
  });
});
describe("public session contract", () => {
  it("exposes only the six documented members at compile time", () => {
    type Expected =
      | "id"
      | "observe"
      | "waitForQuestion"
      | "answerWithAudio"
      | "waitForResult"
      | "finish";
    expectTypeOf<keyof SpeakingSession>().toEqualTypeOf<Expected>();
  });
  it("keeps synthesizer persistence in the Effect artifact contract", () => {
    expectTypeOf<
      ReturnType<SpeechSynthesizerService["synthesize"]>
    >().toEqualTypeOf<Effect.Effect<AudioArtifact, SynthesisError>>();
  });
});
describe("audio", () => {
  it("generates and validates canonical WAV", () => {
    const wav = toneWav([440, 554, 659]);
    expect(parseCanonicalWav(wav).length).toBe(52800);
    expect(() => parseCanonicalWav(Buffer.from("bad"))).toThrow();
  });
  it("objectively recognizes and distinguishes signatures", () => {
    const result = analyzeSignature(
      toneWav([440, 554, 659]),
      [440, 554, 659],
      [784, 880, 988],
    );
    expect(result.pass).toBe(true);
    expect(result.observed).toEqual([440, 554, 659]);
    expect(result.marginDb.every((x) => x >= 6)).toBe(true);
  });
  it("maps text deterministically", () =>
    expect(signatureForText("hello")).toEqual(signatureForText(" HELLO ")));
  it("rejects absent and malformed expected signatures", () => {
    const wav = toneWav([440, 554, 659]);
    expect(analyzeSignature(wav, []).pass).toBe(false);
    expect(analyzeSignature(wav, [440, 554]).pass).toBe(false);
    expect(analyzeSignature(wav, [1, 2, 3]).pass).toBe(false);
  });
  it("maps FFmpeg process failures and timeouts to conversion errors", async () => {
    for (const cause of [new Error("conversion failed"), new Error("timeout")])
      await expect(
        normalizeAudio(Buffer.from("not audio"), 1, async () => {
          throw cause;
        }),
      ).rejects.toMatchObject({
        _tag: "AudioConversionError",
        exitCode: 8,
      });
  });
});
describe("artifacts and redaction", () => {
  it("writes private immutable content-addressed files", async () => {
    const root = await temporaryRoot("bab-test-");
    const store = new ArtifactStore(root, asId.session("session-a"));
    await store.initialize();
    const a = await store.putAudio(toneWav([440, 554, 659]));
    const b = await store.putAudio(toneWav([440, 554, 659]));
    expect(a.path).toBe(b.path);
    expect((await stat(store.sessionDir)).mode & 0o777).toBe(0o700);
    expect((await stat(a.path)).mode & 0o777).toBe(0o600);
    expect(
      createHash("sha256")
        .update(await readFile(a.path))
        .digest("hex"),
    ).toBe(a.sha256);
    const upload = await store.putAudio(
      toneWav([440, 554, 659]),
      asId.turn("turn-1"),
      { role: "upload" },
    );
    const answer = await store.putAudio(
      toneWav([440, 554, 659]),
      asId.turn("turn-1"),
      { role: "answer" },
    );
    expect(upload.id).not.toBe(answer.id);
    expect(upload.id).toContain(upload.sha256);
    const concurrent = await Promise.all(
      Array.from({ length: 8 }, () =>
        store.putAudio(toneWav([440, 554, 659]), asId.turn("turn-concurrent"), {
          role: "answer",
        }),
      ),
    );
    expect(new Set(concurrent.map((artifact) => artifact.id)).size).toBe(1);
    expect(
      store.artifacts.filter((artifact) =>
        artifact.id.includes("turn-concurrent"),
      ),
    ).toHaveLength(1);
  });
  it("removes temporary files when persistence fails before linking", async () => {
    const root = await temporaryRoot("bab-write-failure-");
    const store = new ArtifactStore(root, asId.session("session-failure"), {
      beforeLink: async () => {
        throw new Error("injected pre-link failure");
      },
    });
    await store.initialize();
    await expect(
      store.putAudio(toneWav([440, 554, 659])),
    ).rejects.toMatchObject({ _tag: "ArtifactStoreError" });
    expect(
      (await readdir(store.sessionDir)).filter((file) => file.endsWith(".tmp")),
    ).toEqual([]);
  });
  it("redacts URL and headers", () => {
    const r = new SensitiveDataRedactor();
    expect(
      r.redactUrl("https://u:p@x.test/a?token=secret&ok=yes"),
    ).not.toContain("secret");
    expect(
      r.redactHeaders({ authorization: "Bearer x", accept: "ok" }),
    ).toEqual({ accept: "ok" });
  });
  it("refuses unsafe cleanup", () => {
    expect(() => assertSafeCleanup("/", "/tmp/artifacts")).toThrow();
    expect(() => assertSafeCleanup(process.cwd(), "/tmp/artifacts")).toThrow();
    expect(() =>
      assertSafeCleanup("/tmp/elsewhere", "/tmp/artifacts"),
    ).toThrow();
  });
});
describe("typed failures", () => {
  it("uses Schema.TaggedError values and preserves defects", async () => {
    expect(errors.invalid("bad")).toBeInstanceOf(InvalidInputError);
    await expect(
      runSessionEffect(Effect.die(new Error("programmer boom")) as never),
    ).rejects.toThrow("programmer boom");
  });
  it("rejects malformed tool input and output without coercion", async () => {
    expect(
      McpToolSchemas.wait_for_question.input.safeParse({
        sessionId: "session",
        timeoutMs: "20",
      }).success,
    ).toBe(false);
    expect(
      McpToolSchemas.queue_microphone_audio.input.safeParse({
        sessionId: "session",
        audioPath: "/tmp/a.wav",
        expectedFrequencies: [1, 2, 3],
      }).success,
    ).toBe(false);
    expect(
      McpToolSchemas.finish_session.output.safeParse({ status: "finished" })
        .success,
    ).toBe(false);
    await expect(
      new SessionDispatcher().dispatch({
        method: "observe_page",
        params: { sessionId: 42 },
      }),
    ).rejects.toMatchObject({ _tag: "InvalidInputError" });
  });
  it("requires correlated fields for each discriminated timeline tag", () => {
    const base = {
      protocolVersion: 1,
      sessionId: "session",
      sequence: 1,
      timestampMs: 1,
    };
    expect(() =>
      Schema.decodeUnknownSync(TimelineEventSchema)({
        ...base,
        tag: "session.finished",
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(TimelineEventSchema)({
        ...base,
        tag: "question.sourceCaptured",
        turnId: "turn-1",
        questionId: "question-1",
      }),
    ).toThrow();
    expect(
      Schema.decodeUnknownSync(TimelineEventSchema)({
        ...base,
        tag: "browser.ready",
      }).tag,
    ).toBe("browser.ready");
  });
});
describe("offline providers", () => {
  it("synthesizes and recognizes without credentials", async () => {
    const root = await temporaryRoot("bab-provider-");
    const store = new ArtifactStore(root, asId.session("provider"));
    await store.initialize();
    const artifact = await Effect.runPromise(
      Effect.provide(
        Effect.flatMap(SpeechSynthesizer, (service) =>
          service.synthesize({ text: "hello" }),
        ),
        ToneSpeechSynthesizerLive(store),
      ),
    );
    const recognizer = ManifestSpeechRecognizerLive(
      new Map([[artifact.sha256, "hello"]]),
    );
    await expect(
      Effect.runPromise(
        Effect.provide(
          Effect.flatMap(SpeechRecognizer, (service) =>
            service.transcribe(artifact),
          ),
          recognizer,
        ),
      ),
    ).resolves.toMatchObject({ text: "hello" });
    await expect(
      Effect.runPromise(
        Effect.provide(
          Effect.flatMap(SpeechRecognizer, (service) =>
            service.transcribe(artifact),
          ),
          ManifestSpeechRecognizerLive(new Map()),
        ),
      ),
    ).rejects.toThrow(/no transcript/);
  });
});
