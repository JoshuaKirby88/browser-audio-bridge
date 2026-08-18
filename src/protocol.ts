import type { LiveSession } from "./session/harness.js";
import { runSessionEffect, startSession } from "./session/harness.js";
import { asId, errors, type HarnessError } from "./domain.js";
import { ArtifactStore } from "./artifacts/store.js";
import { Effect } from "effect";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SpeechRecognizer,
  SpeechSynthesizer,
  answerWithText,
  makeManifestSpeechRecognizer,
  makeToneSpeechSynthesizer,
  transcribeQuestion,
  type SpeechRecognizerService,
  type SpeechSynthesizerService,
} from "./providers/index.js";
import { z } from "zod";

export type Command = {
  id?: string | undefined;
  method: string;
  params?: Record<string, any> | undefined;
};
export const CommandSchema = z
  .object({
    id: z.string().optional(),
    method: z.string().min(1),
    params: z.record(z.unknown()).optional(),
  })
  .strict();

const sessionInput = z.object({ sessionId: z.string().min(1) }).strict();
const frequencies = z
  .array(
    z.union([
      z.literal(440),
      z.literal(554),
      z.literal(659),
      z.literal(784),
      z.literal(880),
      z.literal(988),
    ]),
  )
  .length(3);
const artifactOutput = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    turnId: z.string().min(1).optional(),
    path: z.string().min(1),
    uri: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    kind: z.string().min(1),
    bytes: z.number().nonnegative(),
    mimeType: z.string().min(1),
  })
  .passthrough();
const resultOutput = z
  .object({
    turnId: z.string().min(1),
    status: z.string().min(1),
    upload: artifactOutput,
    oracle: z.object({ pass: z.boolean() }).passthrough(),
  })
  .strict();

export const McpToolSchemas = {
  start_session: {
    input: z
      .object({
        url: z.string().url(),
        artifactRoot: z.string().min(1),
        timeoutMs: z.number().positive().optional(),
      })
      .strict(),
    output: z.object({ sessionId: z.string().min(1) }).strict(),
  },
  observe_page: {
    input: sessionInput,
    output: z
      .object({
        url: z.string().url(),
        title: z.string(),
        text: z.string(),
        screenshot: artifactOutput,
      })
      .strict(),
  },
  wait_for_question: {
    input: sessionInput
      .extend({ timeoutMs: z.number().positive().optional() })
      .strict(),
    output: z
      .object({
        turnId: z.string().min(1),
        questionId: z.string().min(1),
        source: artifactOutput,
        transcript: z.string().optional(),
      })
      .strict(),
  },
  queue_microphone_audio: {
    input: sessionInput
      .extend({
        audioPath: z.string().min(1),
        expectedFrequencies: frequencies.optional(),
        otherFrequencies: frequencies.optional(),
      })
      .strict(),
    output: z
      .object({ turnId: z.string().min(1), audio: artifactOutput })
      .strict(),
  },
  speak_into_microphone: {
    input: sessionInput
      .extend({
        text: z.string().trim().min(1),
        otherFrequencies: frequencies.optional(),
      })
      .strict(),
    output: z
      .object({ turnId: z.string().min(1), audio: artifactOutput })
      .strict(),
  },
  transcribe_audio: {
    input: sessionInput.extend({ artifactId: z.string().min(1) }).strict(),
    output: z
      .object({
        text: z.string(),
        confidence: z.number().min(0).max(1),
        sourceSha256: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict(),
  },
  wait_for_submission_result: {
    input: sessionInput
      .extend({ timeoutMs: z.number().positive().optional() })
      .strict(),
    output: resultOutput,
  },
  finish_session: {
    input: sessionInput,
    output: z
      .object({
        protocolVersion: z.literal(1),
        sessionId: z.string().min(1),
        status: z.enum(["finished", "failed"]),
        startedAt: z.string(),
        finishedAt: z.string(),
        events: z.array(
          z.object({ tag: z.string(), sequence: z.number() }).passthrough(),
        ),
        artifacts: z.array(artifactOutput),
        turns: z.array(resultOutput),
        diagnostics: z.object({
          console: z.array(z.string()),
          networkFailures: z.array(z.string()),
        }),
      })
      .passthrough(),
  },
} as const;

type ToolName = keyof typeof McpToolSchemas;
function parse<T extends ToolName>(
  tool: T,
  value: unknown,
): z.output<(typeof McpToolSchemas)[T]["input"]> {
  try {
    return McpToolSchemas[tool].input.parse(value) as z.output<
      (typeof McpToolSchemas)[T]["input"]
    >;
  } catch {
    throw errors.invalid(`invalid ${tool} parameters`);
  }
}
function validateOutput<T extends ToolName>(tool: T, value: unknown) {
  try {
    return McpToolSchemas[tool].output.parse(value);
  } catch {
    throw errors.protocol(`invalid ${tool} output`);
  }
}
export class SessionDispatcher {
  private sessions = new Map<string, LiveSession>();
  private readonly providers: ProviderAdapters;
  private readonly offlineProviders: boolean;
  private providerSynthesizer:
    Promise<{ root: string; service: SpeechSynthesizerService }> | undefined;
  constructor(configuration: boolean | ProviderAdapters = false) {
    this.offlineProviders = configuration === true;
    this.providers =
      configuration === true
        ? {
            recognizer: makeManifestSpeechRecognizer(
              new Map([
                [
                  "4abb27a6cba84f5439064648f2deb971920387573dd9730d708b045d002ef28e",
                  "Fixture question one",
                ],
                [
                  "80e03c9322ac3491e7835be160c5ecc4d6289f84e47f015a3287bc2f9cd6bbb7",
                  "Fixture question two",
                ],
              ]),
            ),
          }
        : configuration === false
          ? {}
          : configuration;
  }
  async dispatch(command: Command): Promise<unknown> {
    try {
      command = CommandSchema.parse(command);
    } catch {
      throw errors.invalid("invalid session command");
    }
    const p = command.params ?? {};
    switch (command.method) {
      case "start":
      case "start_session": {
        const input = parse("start_session", p);
        const session = await startSession({
          url: input.url,
          artifactRoot: input.artifactRoot,
          timeoutMs: input.timeoutMs,
        });
        this.sessions.set(session.id, session);
        return validateOutput("start_session", { sessionId: session.id });
      }
      case "observe":
      case "observe_page": {
        const input = parse("observe_page", p);
        return validateOutput(
          "observe_page",
          await runSessionEffect(this.get(input).observe()),
        );
      }
      case "waitForQuestion":
      case "wait_for_question": {
        const input = parse("wait_for_question", p);
        return validateOutput(
          "wait_for_question",
          await runSessionEffect(
            this.get(input).waitForQuestion({ timeoutMs: input.timeoutMs }),
          ),
        );
      }
      case "answerAudio":
      case "queue_microphone_audio": {
        const normalized =
          command.method === "answerAudio" && typeof p.path === "string"
            ? { ...p, audioPath: p.path }
            : p;
        if ("path" in normalized) delete normalized.path;
        const input = parse("queue_microphone_audio", normalized);
        return validateOutput(
          "queue_microphone_audio",
          await runSessionEffect(
            this.get(input).answerWithAudio({
              path: input.audioPath,
              expectedFrequencies: input.expectedFrequencies,
              otherFrequencies: input.otherFrequencies,
            }),
          ),
        );
      }
      case "waitForResult":
      case "wait_for_submission_result": {
        const input = parse("wait_for_submission_result", p);
        return validateOutput(
          "wait_for_submission_result",
          await runSessionEffect(
            this.get(input).waitForResult({ timeoutMs: input.timeoutMs }),
          ),
        );
      }
      case "finish":
      case "finish_session": {
        const input = parse("finish_session", p);
        const session = this.get(input);
        const result = await runSessionEffect(session.finish());
        this.sessions.delete(session.id);
        return validateOutput("finish_session", result);
      }
      case "answerText":
      case "speak_into_microphone": {
        const synthesizer = await this.getSynthesizer();
        if (!synthesizer)
          throw errors.provider("text synthesis provider is not configured");
        const input = parse("speak_into_microphone", p);
        const session = this.get(input);
        return validateOutput(
          "speak_into_microphone",
          await runSessionEffect(
            answerWithText(session, {
              text: input.text,
              ...(input.otherFrequencies
                ? { otherFrequencies: input.otherFrequencies }
                : {}),
            }).pipe(Effect.provideService(SpeechSynthesizer, synthesizer)),
          ),
        );
      }
      case "transcribe":
      case "transcribe_audio": {
        if (!this.providers.recognizer)
          throw errors.transcription("speech recognizer is not configured");
        const input = parse("transcribe_audio", p);
        const artifact = this.get(input).getArtifact(input.artifactId);
        return validateOutput(
          "transcribe_audio",
          await runSessionEffect(
            transcribeQuestion(artifact).pipe(
              Effect.provideService(
                SpeechRecognizer,
                this.providers.recognizer,
              ),
            ),
          ),
        );
      }
      default:
        throw errors.invalid(`unknown method ${command.method}`);
    }
  }
  async close(
    reason: HarnessError = errors.closed("stdio/MCP client disconnected"),
  ) {
    await Promise.all([...this.sessions.values()].map((s) => s.cancel(reason)));
    this.sessions.clear();
    if (this.providerSynthesizer) {
      const temporary = await this.providerSynthesizer.catch(() => undefined);
      if (temporary) await rm(temporary.root, { recursive: true, force: true });
      this.providerSynthesizer = undefined;
    }
  }
  private async getSynthesizer(): Promise<
    SpeechSynthesizerService | undefined
  > {
    if (this.providers.synthesizer) return this.providers.synthesizer;
    if (!this.offlineProviders) return undefined;
    this.providerSynthesizer ??= (async () => {
      const root = await mkdtemp(join(tmpdir(), "browser-audio-providers-"));
      try {
        const store = new ArtifactStore(root, asId.session("provider"));
        await store.initialize();
        return { root, service: makeToneSpeechSynthesizer(store) };
      } catch (cause) {
        await rm(root, { recursive: true, force: true });
        throw cause;
      }
    })();
    return (await this.providerSynthesizer).service;
  }
  private get(p: { readonly sessionId: string }) {
    const session = this.sessions.get(p.sessionId);
    if (!session) throw errors.closed("unknown session");
    return session;
  }
}

export interface ProviderAdapters {
  readonly synthesizer?: SpeechSynthesizerService;
  readonly recognizer?: SpeechRecognizerService;
}
