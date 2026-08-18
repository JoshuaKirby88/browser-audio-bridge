import { Effect } from "effect";
import type { AudioArtifact, HarnessError } from "../domain.js";
import { errors, isHarnessError } from "../domain.js";

export interface ProviderSessionPort {
  readonly createAnswerArtifact: (
    bytes: Buffer,
    metadata?: Record<string, unknown>,
  ) => Promise<AudioArtifact>;
  readonly importSynthesizedArtifact: (
    artifact: AudioArtifact,
  ) => Promise<AudioArtifact>;
}

export function createSessionAnswerArtifact(
  session: object,
  bytes: Buffer,
  metadata?: Record<string, unknown>,
): Effect.Effect<AudioArtifact, HarnessError> {
  const port = ports.get(session);
  if (!port)
    return Effect.fail(
      errors.protocol("session does not support answer artifact creation"),
    );
  return Effect.tryPromise({
    try: () => port.createAnswerArtifact(bytes, metadata),
    catch: (cause) =>
      isHarnessError(cause)
        ? cause
        : errors.audio("answer artifact creation failed"),
  });
}

const ports = new WeakMap<object, ProviderSessionPort>();

export function registerProviderSessionPort(
  session: object,
  port: ProviderSessionPort,
): void {
  ports.set(session, port);
}

export function importSynthesizedArtifact(
  session: object,
  artifact: AudioArtifact,
): Effect.Effect<AudioArtifact, HarnessError> {
  const port = ports.get(session);
  if (!port)
    return Effect.fail(
      errors.protocol("session does not support synthesized audio import"),
    );
  return Effect.tryPromise({
    try: () => port.importSynthesizedArtifact(artifact),
    catch: (cause) =>
      isHarnessError(cause)
        ? cause
        : errors.provider("synthesized audio association failed"),
  });
}
