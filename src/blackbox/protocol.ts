import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Schema } from "effect";
import {
  errors,
  SessionId,
  OperationId,
  type HarnessError,
} from "../domain.js";
import {
  BrowserAudioSession,
  runBlackboxEffect,
  startDecodedBlackboxSession,
} from "./session.js";
import {
  BlackboxActionReceiptEffectSchema,
  BlackboxAudioArtifactEffectSchema,
  BlackboxMicrophoneInputEffectSchema,
  BlackboxObservationEffectSchema,
  BlackboxOutputWaitInputEffectSchema,
  BlackboxPageActionEffectSchema,
  BlackboxPageConditionEffectSchema,
  BlackboxPlaybackReceiptEffectSchema,
  BlackboxReportEffectSchema,
  BlackboxSessionStartedEffectSchema,
  BlackboxStartSessionEffectSchema,
  TimeoutMs,
  decodeBlackboxExternal,
} from "./types.js";
import { asId } from "../domain.js";
const id = { id: Schema.optional(Schema.String) };
const command = <M extends string, P extends Schema.Schema.Any>(
  method: M,
  params: P,
) => Schema.Struct({ ...id, method: Schema.Literal(method), params });
const sessionReference = Schema.Struct({ sessionId: SessionId });
const observationEnvelope = Schema.Struct({
  sessionId: SessionId,
  includeUnavailable: Schema.optional(Schema.Boolean),
});
const captureReference = Schema.Struct({
  sessionId: SessionId,
  operationId: OperationId,
});
const actionEnvelope = Schema.Struct({
  sessionId: SessionId,
  action: BlackboxPageActionEffectSchema,
});
const waitEnvelope = Schema.Struct({
  sessionId: SessionId,
  condition: BlackboxPageConditionEffectSchema,
  timeoutMs: Schema.optional(TimeoutMs),
});
const outputEnvelope = Schema.Struct({
  sessionId: SessionId,
  options: Schema.optional(BlackboxOutputWaitInputEffectSchema),
});
const microphoneEnvelope = Schema.Struct({
  sessionId: SessionId,
  input: BlackboxMicrophoneInputEffectSchema,
});
const { artifactRoot: ArtifactRoot, ...startFields } =
  BlackboxStartSessionEffectSchema.fields;
const startEnvelope = Schema.Struct({
  ...startFields,
  artifactRoot: Schema.optional(ArtifactRoot),
});

export const BlackboxToolInputSchemas = {
  start_session: startEnvelope,
  observe_page: observationEnvelope,
  act_on_page: actionEnvelope,
  wait_for_page: waitEnvelope,
  start_capture: outputEnvelope,
  await_capture: captureReference,
  capture_site_audio: outputEnvelope,
  inject_microphone_audio: microphoneEnvelope,
  finish_session: sessionReference,
} as const;
export const BlackboxCommandEffectSchema = Schema.Union(
  command("start", startEnvelope),
  command("start_session", startEnvelope),
  command("observe", observationEnvelope),
  command("observe_page", observationEnvelope),
  command("act", actionEnvelope),
  command("act_on_page", actionEnvelope),
  command("waitForPage", waitEnvelope),
  command("wait_for_page", waitEnvelope),
  command("captureNextOutput", outputEnvelope),
  command("capture_site_audio", outputEnvelope),
  command("start_capture", outputEnvelope),
  command("await_capture", captureReference),
  command("playMicrophone", microphoneEnvelope),
  command("inject_microphone_audio", microphoneEnvelope),
  command("finish", sessionReference),
  command("finish_session", sessionReference),
);
export type BlackboxCommand = typeof BlackboxCommandEffectSchema.Type;

export function decodeBlackboxCommand(input: unknown): BlackboxCommand {
  try {
    return decodeBlackboxExternal(BlackboxCommandEffectSchema, input);
  } catch (cause) {
    throw errors.invalid("invalid black-box command", { cause: String(cause) });
  }
}

export const BlackboxOutputEffectSchemas = {
  start_session: BlackboxSessionStartedEffectSchema,
  observe_page: BlackboxObservationEffectSchema,
  act_on_page: BlackboxActionReceiptEffectSchema,
  wait_for_page: BlackboxObservationEffectSchema,
  capture_site_audio: BlackboxAudioArtifactEffectSchema,
  start_capture: Schema.Struct({ operationId: OperationId }),
  await_capture: BlackboxAudioArtifactEffectSchema,
  inject_microphone_audio: BlackboxPlaybackReceiptEffectSchema,
  finish_session: BlackboxReportEffectSchema,
} as const;
export type BlackboxToolName = keyof typeof BlackboxOutputEffectSchemas;

export class BlackboxSessionDispatcher {
  private sessions = new Map<string, BrowserAudioSession>();
  private captures = new Map<
    string,
    {
      operationId: string;
      awaiting: boolean;
      result: Promise<
        { ok: true; value: unknown } | { ok: false; error: unknown }
      >;
    }
  >();
  private readonly pendingStarts = new Set<Promise<unknown>>();
  private readonly shutdown = new AbortController();
  private closePromise?: Promise<void>;
  constructor(
    private readonly defaultArtifactRoot = join(
      homedir(),
      ".local",
      "state",
      "browser-audio-bridge",
    ),
  ) {}
  async dispatch(raw: unknown, signal?: AbortSignal): Promise<unknown> {
    if (this.shutdown.signal.aborted || signal?.aborted)
      throw errors.closed("client disconnected or cancelled the request");
    const decoded = decodeBlackboxCommand(raw);
    try {
      return await this.dispatchDecoded(decoded, signal);
    } catch (cause) {
      const sessionId =
        "sessionId" in decoded.params ? decoded.params.sessionId : undefined;
      const session = sessionId ? this.sessions.get(sessionId) : undefined;
      if (session?.isClosed) {
        this.sessions.delete(session.id);
        this.captures.delete(session.id);
      }
      throw cause;
    }
  }
  private async dispatchDecoded(
    command: BlackboxCommand,
    requestSignal?: AbortSignal,
  ): Promise<unknown> {
    switch (command.method) {
      case "start":
      case "start_session": {
        const operation = this.start(command.params, requestSignal);
        this.pendingStarts.add(operation);
        try {
          return await operation;
        } finally {
          this.pendingStarts.delete(operation);
        }
      }
      case "observe":
      case "observe_page":
        return validateOutput(
          "observe_page",
          await runBlackboxEffect(
            this.get(command.params.sessionId).observe(command.params),
          ),
        );
      case "act":
      case "act_on_page":
        return validateOutput(
          "act_on_page",
          await runBlackboxEffect(
            this.get(command.params.sessionId).act(command.params.action),
          ),
        );
      case "waitForPage":
      case "wait_for_page":
        return validateOutput(
          "wait_for_page",
          await runBlackboxEffect(
            this.get(command.params.sessionId).waitForPage(
              command.params.condition,
              command.params.timeoutMs
                ? { timeoutMs: command.params.timeoutMs }
                : {},
            ),
          ),
        );
      case "start_capture": {
        const session = this.get(command.params.sessionId);
        if (this.captures.has(session.id))
          throw errors.output(
            "await the existing capture before starting another",
          );
        const operationId = asId.operation(`op-${randomUUID()}`);
        let ready: () => void = () => {};
        const armed = session.preparesCapture
          ? new Promise<{ ok: true }>((resolve) => {
              ready = () => resolve({ ok: true });
            })
          : undefined;
        const result = runBlackboxEffect(
          session.captureNextOutput(command.params.options, operationId, ready),
        ).then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
        this.captures.set(session.id, { operationId, result, awaiting: false });
        if (armed) {
          const startup = await Promise.race([armed, result]);
          if (!startup.ok) {
            this.captures.delete(session.id);
            throw startup.error;
          }
        }
        return validateOutput("start_capture", { operationId });
      }
      case "await_capture": {
        const session = this.get(command.params.sessionId);
        const capture = this.captures.get(session.id);
        if (!capture || capture.operationId !== command.params.operationId)
          throw errors.invalid("unknown capture operation", {
            operationId: command.params.operationId,
          });
        if (capture.awaiting)
          throw errors.output("this capture is already being awaited");
        capture.awaiting = true;
        const result = await capture.result;
        this.captures.delete(session.id);
        if (!result.ok) throw result.error;
        return validateOutput("await_capture", result.value);
      }
      case "captureNextOutput":
      case "capture_site_audio":
        return validateOutput(
          "capture_site_audio",
          await runBlackboxEffect(
            this.get(command.params.sessionId).captureNextOutput(
              command.params.options,
            ),
          ),
        );
      case "playMicrophone":
      case "inject_microphone_audio":
        return validateOutput(
          "inject_microphone_audio",
          await runBlackboxEffect(
            this.get(command.params.sessionId).playMicrophone(
              command.params.input,
              requestSignal,
            ),
          ),
        );
      case "finish":
      case "finish_session": {
        const session = this.get(command.params.sessionId);
        const report = await runBlackboxEffect(session.finish());
        this.sessions.delete(session.id);
        this.captures.delete(session.id);
        return validateOutput("finish_session", report);
      }
    }
  }
  private async start(
    params: typeof startEnvelope.Type,
    requestSignal?: AbortSignal,
  ) {
    const signal = requestSignal
      ? AbortSignal.any([requestSignal, this.shutdown.signal])
      : this.shutdown.signal;
    const artifactRoot =
      params.artifactRoot ??
      decodeBlackboxExternal(ArtifactRoot, this.defaultArtifactRoot);
    let cancel: ((reason: unknown) => Promise<void>) | undefined;
    const cancelled = () => errors.closed("session startup cancelled");
    const stop = () => {
      void cancel?.(cancelled()).catch(() => {});
    };
    try {
      const session = await startDecodedBlackboxSession(
        { ...params, artifactRoot },
        (finalizer) => {
          cancel = finalizer;
          if (signal.aborted) stop();
          else signal.addEventListener("abort", stop, { once: true });
        },
      );
      if (signal.aborted) {
        await session.cancel(cancelled());
        throw cancelled();
      }
      this.sessions.set(session.id, session);
      return validateOutput("start_session", { sessionId: session.id });
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
  private get(sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (!session) throw errors.closed("unknown black-box session");
    return session;
  }
  close(reason: HarnessError = errors.closed("client disconnected")) {
    this.shutdown.abort(reason);
    this.closePromise ??= (async () => {
      const sessions = await Promise.allSettled(
        [...this.sessions.values()].map((session) => session.cancel(reason)),
      );
      await Promise.allSettled(this.pendingStarts);
      this.sessions.clear();
      this.captures.clear();
      const failed = sessions.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    })();
    return this.closePromise;
  }
}

function validateOutput<N extends BlackboxToolName>(
  name: N,
  value: unknown,
): unknown {
  try {
    const schema = BlackboxOutputEffectSchemas[
      name
    ] as unknown as Schema.Schema<unknown, unknown>;
    return Schema.decodeUnknownSync(schema, {
      onExcessProperty: "error",
    })(value);
  } catch (cause) {
    throw errors.protocol(`${name} produced invalid output`, {
      tool: name,
      cause: String(cause),
    });
  }
}

export function blackboxDispatcherFromEnv(env = process.env) {
  const artifactRoot = env.BAB_ARTIFACT_ROOT;
  if (artifactRoot && !isAbsolute(artifactRoot))
    throw errors.invalid("BAB_ARTIFACT_ROOT must be an absolute path");
  return new BlackboxSessionDispatcher(artifactRoot);
}
