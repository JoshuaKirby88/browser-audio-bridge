import { execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { normalizeAudio } from "../../src/audio/codec.js";
import { analyzeSignature } from "../../src/audio/oracle.js";
import { durationMs, toneWav } from "../../src/audio/wav.js";
import { runProcess } from "../../src/blackbox/process.js";
import { pulseDefaults } from "../../src/blackbox/pulse/router.js";
import { requestBody, serve } from "../support/http.js";

const execute = promisify(execFile);
const questions = [
  [440, 554, 659],
  [784, 880, 988],
] as const;
const answers = [
  [440, 659, 988],
  [554, 784, 880],
] as const;
const prompts = ["When does the meeting start?", "What room should we use?"];
const replies = [
  "The meeting starts at nine.",
  "Let's use the room next to reception.",
];
const app = `<!doctype html><meta charset="utf-8"><title>Voice notes</title>
<label for="title">Session title</label><input id="title">
<button id="listen" aria-label="Play prompt">▶</button>
<button id="rec">Record</button>
<p aria-live="polite">Loading</p><audio></audio><ol></ol>
<script>
const listen = document.querySelector('#listen');
const rec = document.querySelector('#rec');
const audio = document.querySelector('audio');
const state = document.querySelector('p');
const history = document.querySelector('ol');
let turn = 0, recorder, chunks;
function play(path) {
  return new Promise((resolve, reject) => {
    audio.addEventListener('ended', resolve, {once:true});
    audio.src = path;
    audio.play().catch(reject);
  });
}
listen.onclick = async () => {
  state.textContent = 'Playing prompt';
  await play('/prompt/' + turn);
  state.textContent = 'Prompt played';
};
rec.onclick = async () => {
  if (!recorder || recorder.state === 'inactive') {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recorder = new MediaRecorder(stream);
    chunks = [];
    recorder.ondataavailable = (event) => chunks.push(event.data);
    recorder.start();
    rec.textContent = 'Stop';
    state.textContent = 'Recording';
    return;
  }
  rec.disabled = true;
  const done = new Promise((resolve) => { recorder.onstop = resolve; });
  recorder.stop();
  await done;
  recorder.stream.getTracks().forEach((track) => track.stop());
  const title = document.querySelector('#title').value;
  state.textContent = 'Saving recording';
  const response = await fetch('/upload/' + turn, {
    method: 'POST',
    headers: { 'X-Session-Title': title },
    body: new Blob(chunks, {type: recorder.mimeType}),
  });
  if (!response.ok) { state.textContent = 'Upload failed'; return; }
  const item = document.createElement('li');
  item.textContent = 'Saved recording ' + ++turn;
  history.append(item);
  state.textContent = turn === 2 ? 'All recordings saved' : 'Ready for next prompt';
  listen.disabled = turn === 2;
  rec.disabled = turn === 2;
  rec.textContent = 'Record';
};
play('/chime').then(() => { state.textContent = 'Ready'; });
</script>`;

describe("npm-installed MCP in a text-only coding client", () => {
  it("uses real Chromium audio for two rounds of hosted speech and verifies native uploads", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-installed-mcp-"));
    const artifacts = join(root, "artifacts");
    const uploads = new Map<
      string,
      { title: string | undefined; bytes: Buffer }
    >();
    const appServer = await serve(async (request, response) => {
      if (request.url?.startsWith("/upload/")) {
        uploads.set(request.url, {
          title: request.headers["x-session-title"] as string | undefined,
          bytes: await requestBody(request),
        });
        response.writeHead(200).end();
      } else if (request.url === "/chime") {
        response
          .writeHead(200, { "Content-Type": "audio/wav" })
          .end(toneWav([880, 440, 880]));
      } else if (request.url === "/prompt/0" || request.url === "/prompt/1") {
        const turn = Number(request.url.at(-1)) as 0 | 1;
        response
          .writeHead(200, { "Content-Type": "audio/wav" })
          .end(toneWav(questions[turn]));
      } else {
        response
          .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
          .end(app);
      }
    });
    const requests: { endpoint?: string; auth?: string; valid: boolean }[] = [];
    let throttled = false;
    const mp3 = await Promise.all(
      answers.map(
        async (signature) =>
          (
            await runProcess(
              "ffmpeg",
              [
                "-hide_banner",
                "-loglevel",
                "error",
                "-f",
                "wav",
                "-i",
                "pipe:0",
                "-codec:a",
                "libmp3lame",
                "-f",
                "mp3",
                "pipe:1",
              ],
              { stdin: toneWav(signature), timeoutMs: 5000 },
            )
          ).stdout,
      ),
    );
    const speech = await serve(async (request, response) => {
      const header = {
        ...(request.url ? { endpoint: request.url } : {}),
        ...(request.headers.authorization
          ? { auth: request.headers.authorization }
          : {}),
      };
      const body = await requestBody(request);
      if (request.url === "/v1/audio/transcriptions") {
        const form = await new Response(new Uint8Array(body), {
          headers: { "Content-Type": request.headers["content-type"]! },
        }).formData();
        const bytes = Buffer.from(
          await (form.get("file") as File).arrayBuffer(),
        );
        const turn = questions.findIndex(
          (signature) => analyzeSignature(bytes, signature).pass,
        );
        const valid = turn !== -1 && form.get("model") === "stt-fixture";
        requests.push({ ...header, valid });
        response
          .writeHead(valid ? 200 : 422, { "Content-Type": "application/json" })
          .end(JSON.stringify({ text: prompts[turn] }));
      } else if (request.url === "/v1/audio/speech") {
        const payload = JSON.parse(body.toString());
        const turn = replies.indexOf(payload.input);
        const valid =
          turn !== -1 &&
          payload.model === "tts-fixture" &&
          payload.voice === "fixture" &&
          payload.response_format === "mp3";
        requests.push({ ...header, valid });
        if (!throttled) {
          throttled = true;
          response.writeHead(429).end("slow down");
        } else {
          response
            .writeHead(valid ? 200 : 422, { "Content-Type": "audio/mpeg" })
            .end(mp3[turn]);
        }
      } else response.writeHead(404).end();
    });
    const defaults = await pulseDefaults();
    const modules = async () =>
      (await execute("pactl", ["list", "short", "modules"])).stdout
        .split("\n")
        .filter((line) => line.includes("bab_"));
    const initialModules = await modules();
    const client = new Client({ name: "text-only-harness", version: "1.0.0" });
    let transport: StdioClientTransport | undefined;
    try {
      const { stdout } = await execute("npm", [
        "pack",
        "--json",
        "--pack-destination",
        root,
      ]);
      const [{ filename }] = JSON.parse(stdout) as [{ filename: string }];
      await writeFile(join(root, "package.json"), '{"private":true}');
      await execute(
        "npm",
        [
          "install",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--prefer-offline",
          join(root, filename),
        ],
        {
          cwd: root,
          timeout: 45_000,
        },
      );
      const bin = join(root, "node_modules", ".bin", "browser-audio-bridge");
      expect(
        (await execute(bin, ["--version"], { cwd: root })).stdout.trim(),
      ).toBe("0.1.0");
      expect(
        (await execute(bin, ["install-browser", "--dry-run"], { cwd: root }))
          .stdout,
      ).toMatch(/Chromium|Chrome for Testing/);
      const environment = {
        ...Object.fromEntries(
          [
            "PATH",
            "HOME",
            "XDG_RUNTIME_DIR",
            "PULSE_SERVER",
            "BAB_CHROMIUM_SANDBOX",
            "PLAYWRIGHT_BROWSERS_PATH",
          ].flatMap((key) =>
            process.env[key] ? [[key, process.env[key]!]] : [],
          ),
        ),
        BAB_ARTIFACT_ROOT: artifacts,
        BAB_SPEECH_PROVIDER: "compatible",
        BAB_SPEECH_BASE_URL: `${speech.url}/v1`,
        BAB_SPEECH_API_KEY: "fake-key",
        BAB_TTS_MODEL: "tts-fixture",
        BAB_TTS_VOICE: "fixture",
        BAB_STT_MODEL: "stt-fixture",
      };
      transport = new StdioClientTransport({
        command: bin,
        args: ["mcp"],
        cwd: root,
        env: environment,
        stderr: "pipe",
      });
      await client.connect(transport);
      expect(
        (await client.listTools()).tools.find(
          (tool) => tool.name === "act_on_page",
        )?.inputSchema,
      ).toMatchObject({
        required: ["sessionId", "action"],
        properties: { action: { anyOf: expect.any(Array) } },
      });
      function call(name: string, args: Record<string, unknown>) {
        return client.callTool({ name, arguments: args });
      }
      async function tool(name: string, args: Record<string, unknown>) {
        const result = await call(name, args);
        if (result.isError)
          throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
        return result.structuredContent as Record<string, unknown>;
      }
      const unknown = await call("speak_into_microphone", {
        sessionId: "unknown",
        text: "should not leave the process",
      });
      expect(unknown.isError).toBe(true);
      expect(requests).toHaveLength(0);
      const { sessionId } = await tool("start_session", { url: appServer.url });
      const observe = await tool("observe_page", { sessionId });
      const controls = observe.interactiveElements as {
        name: string;
        locator?: object;
      }[];
      const actionLocator = (name: string) => {
        const control = controls.find((candidate) => candidate.name === name);
        expect(control?.locator).toBeDefined();
        return control!.locator;
      };
      await tool("act_on_page", {
        sessionId,
        action: {
          type: "fill",
          locator: actionLocator("Session title"),
          value: "Team planning",
        },
      });
      await tool("wait_for_page", {
        sessionId,
        condition: { type: "textPresent", value: "Ready" },
      });
      for (const [turn, reply] of replies.entries()) {
        const { operationId } = await tool("start_capture", {
          sessionId,
          options: { fromNow: true, trailingSilenceMs: 800, timeoutMs: 10_000 },
        });
        await tool("act_on_page", {
          sessionId,
          action: { type: "click", locator: actionLocator("Play prompt") },
        });
        const captured = await tool("await_capture", {
          sessionId,
          operationId,
        });
        const transcript = await tool("transcribe_audio", {
          sessionId,
          artifactId: captured.id,
        });
        expect(transcript).toMatchObject({
          text: prompts[turn],
          sourceSha256: captured.sha256,
        });
        const input = {
          sessionId,
          text: reply,
          recording: {
            start: { by: "role", role: "button", name: "Record" },
            ready: { type: "textPresent", value: "Recording" },
            stop: { by: "role", role: "button", name: "Stop" },
          },
        };
        if (turn === 0) {
          const failed = await call("speak_into_microphone", input);
          expect(failed.isError).toBe(true);
          expect(JSON.stringify(failed.content)).toContain("HTTP 429");
          const stillReady = await tool("observe_page", { sessionId });
          expect(stillReady.visibleText).toContain("Prompt played");
          expect(uploads.size).toBe(0);
        }
        await tool("speak_into_microphone", input);
        await tool("wait_for_page", {
          sessionId,
          condition: {
            type: "textPresent",
            value:
              turn === 0 ? "Ready for next prompt" : "All recordings saved",
          },
        });
        const upload = uploads.get(`/upload/${turn}`)!;
        const decoded = await normalizeAudio(upload.bytes);
        expect(upload.title).toBe("Team planning");
        expect(
          analyzeSignature(decoded, answers[turn]!, answers[1 - turn]),
        ).toMatchObject({
          pass: true,
          crossTurnMatch: false,
        });
        expect(durationMs(decoded)).toBeLessThan(2600);
      }
      expect(requests.map((r) => [r.endpoint, r.auth, r.valid])).toEqual([
        ["/v1/audio/transcriptions", "Bearer fake-key", true],
        ["/v1/audio/speech", "Bearer fake-key", true],
        ["/v1/audio/speech", "Bearer fake-key", true],
        ["/v1/audio/transcriptions", "Bearer fake-key", true],
        ["/v1/audio/speech", "Bearer fake-key", true],
      ]);
      const report = await tool("finish_session", { sessionId });
      expect(report.status).toBe("finished");
      expect(await readdir(join(artifacts, sessionId as string))).not.toContain(
        ".speaker.raw",
      );

      await client.close();
      const child = spawn(bin, ["mcp"], {
        cwd: root,
        env: environment,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const exit = new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      const lines = createInterface({ input: child.stdout });
      const messages = lines[Symbol.asyncIterator]();
      let id = 0;
      async function request(method: string, params: Record<string, unknown>) {
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n",
        );
        const message = JSON.parse((await messages.next()).value ?? "{}");
        if (message.id !== id || message.error || message.result?.isError)
          throw new Error(
            `unexpected ${method} response: ${JSON.stringify(message)}`,
          );
        return message.result;
      }
      try {
        await request("initialize", {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "eof-test", version: "1" },
        });
        child.stdin.write(
          '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
        );
        const opened = await request("tools/call", {
          name: "start_session",
          arguments: { url: appServer.url },
        });
        await request("tools/call", {
          name: "start_capture",
          arguments: {
            sessionId: opened.structuredContent.sessionId,
            options: { timeoutMs: 120_000, fromNow: true },
          },
        });
        child.stdin.end();
        await expect(exit).resolves.toEqual({ code: 0, signal: null });
        const files = await readdir(
          join(artifacts, opened.structuredContent.sessionId),
        );
        expect(
          files.some((file) => file.startsWith("json-failed-report-")),
        ).toBe(true);
        expect(files.some((file) => file.endsWith(".tmp"))).toBe(false);
      } finally {
        if (child.exitCode === null) child.kill();
        lines.close();
      }
      expect(await modules()).toEqual(initialModules);
      expect(await pulseDefaults()).toEqual(defaults);
    } finally {
      await client.close();
      await transport?.close();
      await speech.close();
      await appServer.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 100_000);
});
