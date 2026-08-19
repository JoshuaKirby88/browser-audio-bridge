import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { toneWav } from "../../src/audio/wav.js";
import { startFixture } from "../../src/fixture.js";
import { readScenario, runScenario } from "../../src/application.js";
import { createControlledMcpServer } from "../../src/mcp/server.js";

describe("two-turn browser audio bridge", () => {
  it("captures questions and records two isolated synthetic microphone answers", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-e2e-"));
    const fixture = await startFixture(0);
    try {
      const scenario = await readScenario(
        "fixtures/speaking-site/scenarios/two-turn.json",
      );
      const report = await runScenario(fixture.url, scenario, root);
      expect(report.status).toBe("finished");
      expect(report.turns).toHaveLength(2);
      expect(
        report.turns.every((t) => t.oracle.pass && !t.oracle.crossTurnMatch),
      ).toBe(true);
      const questions = report.events.filter(
        (e) => e.tag === "question.sourceCaptured",
      );
      expect(new Set(questions.map((e) => e.sha256)).size).toBe(2);
      for (const tag of [
        "question.declared",
        "question.playbackStarted",
        "question.playbackEnded",
        "answer.queued",
        "answer.dequeued",
        "answer.playbackStarted",
        "answer.playbackEnded",
        "submission.observed",
      ] as const)
        expect(report.events.filter((e) => e.tag === tag)).toHaveLength(2);
      const tracks = report.events
        .filter((e) => e.tag === "answer.playbackEnded")
        .map((e) => e.detail?.trackId);
      expect(new Set(tracks).size).toBe(2);
      expect(report.diagnostics.networkFailures).toEqual([]);
      const reportArtifacts = report.artifacts.filter(
        (artifact) => artifact.kind === "json",
      );
      expect(reportArtifacts.length).toBeGreaterThanOrEqual(2);
      const finished = report.events.find(
        (event) => event.tag === "session.finished",
      );
      expect(finished?.artifactId).toBe(reportArtifacts.at(-2)?.id);
      expect(finished?.artifactId).not.toBe("report-pending");
      const finalReportOnDisk = JSON.parse(
        await readFile(reportArtifacts.at(-1)!.path, "utf8"),
      );
      expect(
        finalReportOnDisk.artifacts.some(
          (artifact: any) => artifact.id === finished?.artifactId,
        ),
      ).toBe(true);
      for (const artifact of report.artifacts)
        expect(
          createHash("sha256")
            .update(await readFile(artifact.path))
            .digest("hex"),
        ).toBe(artifact.sha256);
    } finally {
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
  it("bounds failure and cleans up the browser scope", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-fail-"));
    const fixture = await startFixture(0);
    try {
      await expect(
        runScenario(
          fixture.url,
          {
            turns: [{ answerText: "x", frequencies: [440, 554, 659] }],
            timeoutMs: 10,
          },
          root,
        ),
      ).rejects.toThrow();
      const [sessionDirectory] = await readdir(root);
      const files = await readdir(join(root, sessionDirectory!));
      const reports = files.filter((name) => name.startsWith("json-"));
      expect(reports.length).toBeGreaterThan(0);
      const failed = JSON.parse(
        await readFile(join(root, sessionDirectory!, reports[0]!), "utf8"),
      );
      expect(failed.status).toBe("failed");
      expect(failed.events.at(-1).tag).toBe("session.failed");
    } finally {
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 10000);
  it("drives a complete session through an MCP SDK client", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-mcp-e2e-"));
    const answer1 = join(root, "answer-1.wav");
    const answer2 = join(root, "answer-2.wav");
    await writeFile(answer1, toneWav([440, 554, 659]));
    await writeFile(answer2, toneWav([784, 880, 988]));
    const fixture = await startFixture(0);
    const server = await createControlledMcpServer();
    const client = new Client({ name: "e2e", version: "1" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const call = async (name: string, args: Record<string, unknown>) => {
        const response = await client.callTool({ name, arguments: args });
        expect(response.isError, JSON.stringify(response.content)).not.toBe(
          true,
        );
        return response.structuredContent as Record<string, any>;
      };
      const started = await call("start_session", {
        url: fixture.url,
        artifactRoot: root,
        timeoutMs: 20_000,
      });
      const sessionId = started.sessionId;
      await call("observe_page", { sessionId });
      for (const [index, path] of [answer1, answer2].entries()) {
        const expected = index === 0 ? [440, 554, 659] : [784, 880, 988];
        const other = index === 0 ? [784, 880, 988] : [440, 554, 659];
        await call("wait_for_question", { sessionId });
        await call("queue_microphone_audio", {
          sessionId,
          audioPath: path,
          expectedFrequencies: expected,
          otherFrequencies: other,
        });
        const result = await call("wait_for_submission_result", { sessionId });
        expect(result.oracle.pass).toBe(true);
      }
      const report = await call("finish_session", { sessionId });
      expect(report.status).toBe("finished");
      expect(report.turns).toHaveLength(2);
    } finally {
      await client.close();
      await server.close();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 30000);
});
