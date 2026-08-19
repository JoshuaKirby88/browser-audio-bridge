import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startSpeakingFixture } from "../../fixtures/speaking-site/server.js";
import { pulseDefaults } from "../../src/blackbox/pulse/router.js";

describe("default NDJSON transport", () => {
  it("rejects oversized microphone deadlines through the Effect boundary", async () => {
    const child = spawn(
      process.execPath,
      ["dist/cli.js", "session", "--stdio"],
      { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] },
    );
    const lines = createInterface({ input: child.stdout! });
    try {
      const response = new Promise<Record<string, unknown>>((resolve) =>
        lines.once("line", (line) => resolve(JSON.parse(line))),
      );
      child.stdin!.write(
        `${JSON.stringify({
          id: "oversized",
          method: "inject_microphone_audio",
          params: {
            sessionId: "not-started",
            input: { path: "/tmp/answer.wav", timeoutMs: 120_001 },
          },
        })}\n`,
      );
      expect(await response).toMatchObject({
        id: "oversized",
        ok: false,
        error: { tag: "InvalidInputError" },
      });
      child.stdin!.end();
      expect(
        await new Promise<number | null>((resolveExit) =>
          child.once("exit", resolveExit),
        ),
      ).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      lines.close();
    }
  });

  it("starts, observes, and finishes black-box mode without a mode flag", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-ndjson-"));
    const fixture = await startSpeakingFixture({ mode: "blackbox" });
    const defaults = await pulseDefaults();
    const child = spawn(
      process.execPath,
      ["dist/cli.js", "session", "--stdio"],
      { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"] },
    );
    const lines = createInterface({ input: child.stdout! });
    const pending: ((value: Record<string, unknown>) => void)[] = [];
    lines.on("line", (line) => pending.shift()?.(JSON.parse(line)));
    const command = (value: Record<string, unknown>) => {
      const response = new Promise<Record<string, unknown>>((resolve) =>
        pending.push(resolve),
      );
      child.stdin!.write(`${JSON.stringify(value)}\n`);
      return response;
    };
    try {
      const started = await command({
        id: "1",
        method: "start_session",
        params: { url: fixture.url, artifactRoot: root, timeoutMs: 10_000 },
      });
      expect(started.ok).toBe(true);
      const sessionId = (started.result as { sessionId: string }).sessionId;
      const observation = await command({
        id: "2",
        method: "observe_page",
        params: { sessionId },
      });
      expect(observation).toMatchObject({ ok: true, id: "2" });
      const finished = await command({
        id: "3",
        method: "finish_session",
        params: { sessionId },
      });
      expect(finished).toMatchObject({
        ok: true,
        result: { mode: "blackbox", status: "finished" },
      });
      child.stdin!.end();
      const code = await new Promise<number | null>((resolveExit) =>
        child.once("exit", resolveExit),
      );
      expect(code).toBe(0);
      expect(await pulseDefaults()).toEqual(defaults);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      lines.close();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
