import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { analyzeSignature } from "../../src/audio/oracle.js";
import { encodePcm16Wav, toneWav } from "../../src/audio/wav.js";
import { prompts, startPortableMcpSite } from "../support/portable-mcp-site.js";

const execute = promisify(execFile);
const answers = [
  [440, 659, 988],
  [554, 784, 880],
] as const;

function npm(args: string[], cwd: string) {
  // Node's Windows distribution places the npm CLI next to node.exe. Invoke
  // it with Node so arguments do not pass through the npm.cmd shell shim.
  const options = { cwd, timeout: 120_000 };
  if (process.platform === "win32") {
    const cli = join(
      dirname(process.execPath),
      "node_modules/npm/bin/npm-cli.js",
    );
    return execute(process.execPath, [cli, ...args], options);
  }
  return execute("npm", args, options);
}

describe("npm-installed browser MCP", () => {
  it("captures the target tab and supplies two WAVs to one open microphone stream", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-portable-mcp-"));
    try {
      const consumer = join(root, "consumer");
      await mkdir(consumer);
      const { stdout } = await npm(
        ["pack", "--json", "--pack-destination", root],
        process.cwd(),
      );
      const [{ filename }] = JSON.parse(stdout) as [{ filename: string }];
      await writeFile(join(consumer, "package.json"), '{"private":true}');
      await npm(
        [
          "install",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--prefer-offline",
          join(root, filename),
        ],
        consumer,
      );

      const installed = join(consumer, "node_modules", "browser-audio-bridge");
      const manifest = JSON.parse(
        await readFile(join(installed, "package.json"), "utf8"),
      ) as { bin: Record<string, string>; version: string };
      const cli = join(installed, manifest.bin["browser-audio-bridge"]!);
      const environment = Object.fromEntries(
        [
          "BAB_BROWSER_EXECUTABLE",
          "BAB_CHROMIUM_SANDBOX",
          "PLAYWRIGHT_BROWSERS_PATH",
        ].flatMap((key) => {
          const value = process.env[key];
          return value === undefined ? [] : [[key, value]];
        }),
      );

      const site = await startPortableMcpSite();
      const client = new Client({
        name: "portable-mcp-test",
        version: "1.0.0",
      });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [cli, "mcp"],
        cwd: consumer,
        env: environment,
        stderr: "inherit",
      });
      try {
        await client.connect(transport);
        expect(client.getServerVersion()).toMatchObject({
          name: "browser-audio-bridge",
          version: manifest.version,
        });
        const start = (await client.listTools()).tools.find(
          ({ name }) => name === "start_session",
        );
        expect(start?.inputSchema.properties).toHaveProperty("audioBackend");
        expect(start?.inputSchema.required ?? []).not.toContain("audioBackend");

        function call(name: string, args: Record<string, unknown>) {
          return client.callTool({ name, arguments: args });
        }
        async function tool(name: string, args: Record<string, unknown>) {
          const result = await call(name, args);
          if (result.isError)
            throw new Error(
              `${name} failed: ${JSON.stringify(result.content)}`,
            );
          return result.structuredContent as Record<string, unknown>;
        }

        // Exercise default backend selection on macOS and Windows.
        const { sessionId } = await tool("start_session", {
          url: site.url,
          artifactRoot: join(root, "artifacts"),
          ...(process.platform === "linux" ? { audioBackend: "browser" } : {}),
        });
        const button = (name: string) => ({ by: "role", role: "button", name });
        const text = (value: string) => ({ type: "textPresent", value });
        const click = (locator: object) =>
          tool("act_on_page", {
            sessionId,
            action: { type: "click", locator },
          });
        const waitForText = (value: string) =>
          tool("wait_for_page", { sessionId, condition: text(value) });

        await click(button("Connect microphone"));
        await waitForText("Microphone connected");
        await click({ by: "role", role: "link", name: "Open unrelated tab" });
        await expect.poll(site.isNoisePlaying, { timeout: 10_000 }).toBe(true);
        const silence = await tool("start_capture", {
          sessionId,
          // If the looping noise leaks into the capture, it must exceed the
          // clip limit before the wait can expire looking for trailing silence.
          options: {
            fromNow: true,
            maxClipMs: 600,
            trailingSilenceMs: 300,
            timeoutMs: 2500,
          },
        });
        const excluded = await call("await_capture", {
          sessionId,
          operationId: silence.operationId,
        });
        expect(excluded.isError, JSON.stringify(excluded.content)).toBe(true);
        expect(excluded.content).toMatchObject([
          {
            type: "text",
            text: expect.stringContaining('"error":"NoOutputAudioError"'),
          },
        ]);

        for (const slot of [0, 1] as const) {
          const other = slot === 0 ? 1 : 0;
          const { operationId } = await tool("start_capture", {
            sessionId,
            options: {
              fromNow: true,
              trailingSilenceMs: 800,
              timeoutMs: 10_000,
            },
          });
          await click(button("Play prompt"));
          const captured = await tool("await_capture", {
            sessionId,
            operationId,
          });
          const speaker = analyzeSignature(
            await readFile(captured.path as string),
            prompts[slot],
            prompts[other],
          );
          expect(
            speaker.pass,
            `Prompt ${slot + 1}: ${JSON.stringify(speaker)}`,
          ).toBe(true);

          const path = join(root, `answer-${slot}.wav`);
          await writeFile(path, toneWav(answers[slot]));
          await tool("inject_microphone_audio", {
            sessionId,
            input: {
              path,
              recording: {
                start: button("Record"),
                ready: text("Recorder active"),
                stop: button("Stop"),
                postrollMs: 150,
              },
            },
          });
          await waitForText(`Saved recording ${slot + 1}`);
          const upload = site.uploads.get(String(slot));
          expect(upload?.contentType).toMatch(/^audio\/webm/);
          expect(upload?.trackId).toBeTruthy();
          if (slot === 1)
            expect(upload?.trackId).toBe(site.uploads.get("0")?.trackId);
          const pcm = site.decoded.get(String(slot));
          expect(pcm?.length).toBeGreaterThan(0);
          const wav = encodePcm16Wav(pcm!);
          const microphone = analyzeSignature(
            wav,
            answers[slot],
            answers[other],
          );
          expect(
            microphone.pass,
            `Recording ${slot + 1}: ${JSON.stringify(microphone)}`,
          ).toBe(true);
        }

        expect(await tool("finish_session", { sessionId })).toMatchObject({
          status: "finished",
          routes: { moduleIds: [] },
        });
      } finally {
        try {
          await client.close();
        } finally {
          await site.close();
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 240_000);
});
