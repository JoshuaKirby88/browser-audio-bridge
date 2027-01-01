import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArtifactStore } from "../../src/artifacts/store.js";
import { toneWav } from "../../src/audio/wav.js";
import { asId } from "../../src/domain.js";
import { hostedSpeechFromEnv } from "../../src/providers/hosted.js";
import { requestBody, serve } from "../support/http.js";

const env = (url: string) => ({
  BAB_SPEECH_PROVIDER: "compatible",
  BAB_SPEECH_API_KEY: "test-only-credential",
  BAB_SPEECH_BASE_URL: `${url}/api/v1/`,
  BAB_TTS_MODEL: "demo-tts",
  BAB_TTS_VOICE: "demo-voice",
  BAB_STT_MODEL: "demo-stt",
});

describe("hosted speech HTTP boundary", () => {
  it("is opt-in and verifies the provider configuration", () => {
    expect(
      hostedSpeechFromEnv({ OPENROUTER_API_KEY: "unused" }),
    ).toBeUndefined();
    expect(() =>
      hostedSpeechFromEnv({ BAB_SPEECH_PROVIDER: "openrouter" }),
    ).toThrow("OPENROUTER_API_KEY");
    expect(() => hostedSpeechFromEnv(env("http://other.example"))).toThrow(
      "HTTPS",
    );
    expect(() =>
      hostedSpeechFromEnv({
        ...env("https://example.test"),
        BAB_TTS_VOICE: "",
      }),
    ).toThrow("BAB_TTS_VOICE");
    expect(
      hostedSpeechFromEnv({
        BAB_SPEECH_PROVIDER: "openai",
        OPENAI_API_KEY: "test-only-credential",
      }),
    ).toMatchObject({ synthesisEnabled: false, transcriptionEnabled: true });
  });

  it("uploads a multipart WAV and handles a JSON transcript with extra fields", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-stt-test-"));
    const wav = toneWav([440, 659, 988]);
    const store = new ArtifactStore(root, asId.session("speech-tests"));
    await store.initialize();
    const artifact = await store.putAudio(wav);
    let received: unknown;
    const http = await serve(async (request, reply) => {
      const body = await requestBody(request);
      const form = await new Response(new Uint8Array(body), {
        headers: { "Content-Type": request.headers["content-type"]! },
      }).formData();
      const file = form.get("file") as File;
      received = {
        url: request.url,
        authorization: request.headers.authorization,
        model: form.get("model"),
        type: file.type,
        file: Buffer.from(await file.arrayBuffer()),
      };
      reply.writeHead(200, { "Content-Type": "application/json" });
      reply.end(
        JSON.stringify({
          text: "The meeting starts at nine.",
          usage: { seconds: 1 },
        }),
      );
    });
    try {
      const speech = hostedSpeechFromEnv(env(http.url))!;
      await expect(
        speech.transcribe(artifact, new AbortController().signal),
      ).resolves.toEqual({
        text: "The meeting starts at nine.",
        sourceSha256: artifact.sha256,
      });
      expect(received).toEqual({
        url: "/api/v1/audio/transcriptions",
        authorization: "Bearer test-only-credential",
        model: "demo-stt",
        type: "audio/wav",
        file: wav,
      });
    } finally {
      await http.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not expose provider response bodies and rejects invalid audio and redirects", async () => {
    let kind = "error";
    let requests = 0;
    const http = await serve((_, reply) => {
      requests += 1;
      if (kind === "error") reply.writeHead(429).end("echoed sensitive input");
      else if (kind === "redirect")
        reply.writeHead(307, { location: "/redirect-target" }).end();
      else
        reply
          .writeHead(200, { "Content-Type": "application/json" })
          .end('{"error":"not audio"}');
    });
    try {
      const speech = hostedSpeechFromEnv(env(http.url))!;
      const call = () =>
        speech.synthesize("hello", new AbortController().signal);
      await expect(call()).rejects.toMatchObject({
        message: "speech provider returned HTTP 429",
        context: { status: 429 },
      });
      kind = "bad";
      await expect(call()).rejects.toMatchObject({ _tag: "SynthesisError" });
      kind = "redirect";
      await expect(call()).rejects.toMatchObject({ _tag: "SynthesisError" });
      expect(requests).toBe(3);
    } finally {
      await http.close();
    }
  });

  it("bounds a stalled response and propagates caller cancellation", async () => {
    const http = await serve((_, reply) => {
      reply.writeHead(200, { "Content-Type": "audio/mpeg" });
      reply.write(Buffer.from([1, 2, 3]));
    });
    try {
      const speech = hostedSpeechFromEnv({
        ...env(http.url),
        BAB_SPEECH_TIMEOUT_MS: "200",
      })!;
      await expect(
        speech.synthesize("hello", new AbortController().signal),
      ).rejects.toMatchObject({
        message: "speech request timed out",
      });
      const abort = new AbortController();
      const pending = speech.synthesize("hello", abort.signal);
      abort.abort();
      await expect(pending).rejects.toMatchObject({
        message: "speech request cancelled",
      });
    } finally {
      await http.close();
    }
  });
});
