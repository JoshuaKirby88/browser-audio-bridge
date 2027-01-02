import { createHash, randomUUID } from "node:crypto";
import { chmod, link, mkdir, open, readFile, unlink } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import type { Artifact, AudioArtifact, SessionId, TurnId } from "../domain.js";
import { asId, errors } from "../domain.js";

export class ArtifactStore {
  readonly sessionDir: string;
  readonly artifacts: Artifact[] = [];
  private readonly writes = new Set<Promise<Artifact>>();
  constructor(
    readonly root: string,
    readonly sessionId: SessionId,
    private readonly hooks: {
      readonly beforeLink?: (temporaryPath: string) => Promise<void>;
    } = {},
  ) {
    this.sessionDir = join(resolve(root), sessionId);
  }
  async initialize(): Promise<void> {
    try {
      await mkdir(this.sessionDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") await chmod(this.sessionDir, 0o700);
    } catch (cause) {
      throw errors.artifact(
        `cannot create artifact directory: ${String(cause)}`,
      );
    }
  }
  async put(
    kind: Artifact["kind"],
    bytes: Buffer,
    mimeType: string,
    turnId?: TurnId,
    metadata?: Record<string, unknown>,
  ): Promise<Artifact> {
    const write = this.write(kind, bytes, mimeType, turnId, metadata);
    this.writes.add(write);
    try {
      return await write;
    } finally {
      this.writes.delete(write);
    }
  }
  async flush(): Promise<void> {
    await Promise.allSettled(this.writes);
  }
  private async write(
    kind: Artifact["kind"],
    bytes: Buffer,
    mimeType: string,
    turnId?: TurnId,
    metadata?: Record<string, unknown>,
  ): Promise<Artifact> {
    const sha = createHash("sha256").update(bytes).digest("hex");
    const ext = mimeType.includes("wav")
      ? "wav"
      : mimeType.includes("png")
        ? "png"
        : mimeType.includes("zip")
          ? "zip"
          : "json";
    const correlation = turnId ?? this.sessionId;
    const role =
      typeof metadata?.role === "string"
        ? metadata.role.replace(/[^a-z0-9-]/gi, "-")
        : kind;
    const id = asId.artifact(`${kind}-${role}-${correlation}-${sha}`);
    const path = join(this.sessionDir, `${id}.${ext}`);
    const temp = join(this.sessionDir, `.${randomUUID()}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(temp, "wx", 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
        handle = undefined;
      }
      await this.hooks.beforeLink?.(temp);
      try {
        await link(temp, path);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause;
      }
      if (process.platform !== "win32") {
        await chmod(path, 0o600);
        const directory = await open(this.sessionDir, "r");
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      }
    } catch (cause) {
      throw errors.artifact(`artifact write failed: ${String(cause)}`);
    } finally {
      await handle?.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
    }
    const common = {
      id,
      sessionId: this.sessionId,
      ...(turnId ? { turnId } : {}),
      path: asId.path(path),
      uri: pathToFileURL(path).href,
      sha256: asId.sha(sha),
      bytes: bytes.length,
      mimeType,
    };
    const artifact: Artifact =
      kind === "audio"
        ? ({
            kind,
            ...common,
            format: { encoding: "pcm_s16le", sampleRate: 48000, channels: 1 },
            ...(metadata ? { metadata } : {}),
          } as AudioArtifact)
        : ({ kind, ...common } as Artifact);
    if (!this.artifacts.some((a) => a.id === artifact.id))
      this.artifacts.push(artifact);
    return artifact;
  }
  async putAudio(
    bytes: Buffer,
    turnId?: TurnId,
    metadata?: Record<string, unknown>,
  ): Promise<AudioArtifact> {
    return (await this.put(
      "audio",
      bytes,
      "audio/wav",
      turnId,
      metadata,
    )) as AudioArtifact;
  }
  async read(artifact: Artifact): Promise<Buffer> {
    return readFile(artifact.path);
  }
}

export function assertSafeCleanup(
  target: string,
  artifactRoot: string,
  repositoryRoot = process.cwd(),
): string {
  const resolved = resolve(target),
    root = resolve(artifactRoot),
    home = resolve(homedir());
  const child = relative(root, resolved);
  if (
    resolved === parse(resolved).root ||
    relative(home, resolved) === "" ||
    relative(resolve(repositoryRoot), resolved) === "" ||
    child === "" ||
    isAbsolute(child) ||
    child === ".." ||
    child.startsWith(`..${sep}`)
  )
    throw errors.invalid("refusing unsafe cleanup target", {
      target: resolved,
    });
  return resolved;
}
