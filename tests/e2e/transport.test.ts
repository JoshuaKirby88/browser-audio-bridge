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

  it("recovers from UI errors and captures audio asynchronously over NDJSON", async () => {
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
        params: {
          url: fixture.url,
          artifactRoot: root,
          timeoutMs: 10_000,
          viewport: { width: 900, height: 700 },
        },
      });
      expect(started.ok).toBe(true);
      const sessionId = (started.result as { sessionId: string }).sessionId;
      const observation = await command({
        id: "2",
        method: "observe_page",
        params: { sessionId },
      });
      expect(observation).toMatchObject({ ok: true, id: "2" });
      const missing = await command({
        id: "missing",
        method: "act_on_page",
        params: {
          sessionId,
          action: {
            type: "click",
            locator: { by: "css", value: "#does-not-exist" },
          },
        },
      });
      expect(missing).toMatchObject({
        ok: false,
        error: { tag: "LocatorNotFoundError" },
      });
      const waitFailure = await command({
        id: "wait-failure",
        method: "wait_for_page",
        params: {
          sessionId,
          condition: {
            type: "visibleInViewport",
            locator: { by: "css", value: "#does-not-exist" },
          },
          timeoutMs: 100,
        },
      });
      expect(waitFailure.ok).toBe(false);
      const initial = await command({
        id: "initial-audio",
        method: "capture_site_audio",
        params: { sessionId, options: { timeoutMs: 10000 } },
      });
      expect(initial.ok).toBe(true);
      const capture = await command({
        id: "capture",
        method: "start_capture",
        params: { sessionId, options: { timeoutMs: 10000 } },
      });
      expect(capture.ok).toBe(true);
      const operationId = (capture.result as { operationId: string })
        .operationId;
      const replay = await command({
        id: "replay",
        method: "act_on_page",
        params: {
          sessionId,
          action: {
            type: "click",
            locator: { by: "role", role: "button", name: "Replay prompt" },
          },
        },
      });
      expect(replay.ok).toBe(true);
      const audio = await command({
        id: "audio",
        method: "await_capture",
        params: { sessionId, operationId },
      });
      expect(audio).toMatchObject({
        ok: true,
        result: { kind: "audio", metadata: { operationId } },
      });
      const pendingCapture = await command({
        id: "pending",
        method: "start_capture",
        params: { sessionId, options: { timeoutMs: 10000 } },
      });
      expect(pendingCapture.ok).toBe(true);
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
  }, 30_000);
});
