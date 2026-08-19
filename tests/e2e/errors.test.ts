import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { pulseDefaults } from "../../src/blackbox/pulse/router.js";

const unreachable = "http://127.0.0.1:1";

async function failedReport(root: string) {
  const directories = await readdir(root);
  const directory = join(
    root,
    directories.find((entry) => entry.startsWith("session-"))!,
  );
  const files = await readdir(directory);
  const reportPath = join(
    directory,
    files.find((file) => file.startsWith("json-failed-report"))!,
  );
  const bytes = await readFile(reportPath);
  return {
    bytes,
    report: JSON.parse(bytes.toString()),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    filename: reportPath,
  };
}

describe("black-box error transport fidelity", () => {
  it("preserves NavigationError and report evidence through batch CLI", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-navigation-batch-"));
    const scenario = join(root, "scenario.json");
    await writeFile(
      scenario,
      JSON.stringify({ steps: [{ method: "observe" }] }),
    );
    const defaults = await pulseDefaults();
    const child = spawn(
      process.execPath,
      [
        "dist/cli.js",
        "run",
        "--url",
        unreachable,
        "--scenario",
        scenario,
        "--artifacts",
        root,
      ],
      { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    child.stdout!.on("data", (chunk) => (stdout += String(chunk)));
    try {
      const code = await new Promise<number | null>((resolveExit) =>
        child.once("exit", resolveExit),
      );
      expect(code).toBe(5);
      expect(JSON.parse(stdout)).toMatchObject({
        ok: false,
        error: { tag: "NavigationError" },
      });
      const failed = await failedReport(root);
      expect(failed.report).toMatchObject({ status: "failed" });
      expect(
        failed.report.events.map((event: { tag: string }) => event.tag),
      ).toContain("session.failed");
      expect(failed.filename).toContain(failed.sha256);
      expect(await pulseDefaults()).toEqual(defaults);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("preserves NavigationError through default NDJSON", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-navigation-ndjson-"));
    const child = spawn(
      process.execPath,
      ["dist/cli.js", "session", "--stdio"],
      {
        cwd: process.cwd(),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const lines = createInterface({ input: child.stdout! });
    const response = new Promise<Record<string, unknown>>((resolveLine) =>
      lines.once("line", (line) => resolveLine(JSON.parse(line))),
    );
    child.stdin!.end(
      `${JSON.stringify({ id: "nav", method: "start_session", params: { url: unreachable, artifactRoot: root, timeoutMs: 5000 } })}\n`,
    );
    try {
      await expect(response).resolves.toMatchObject({
        id: "nav",
        ok: false,
        error: { tag: "NavigationError" },
      });
      await new Promise<void>((resolveExit) =>
        child.once("exit", () => resolveExit()),
      );
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
      lines.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("preserves NavigationError through real stdio MCP", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-navigation-mcp-"));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve("dist/cli.js"), "mcp", "--stdio"],
      cwd: process.cwd(),
      stderr: "pipe",
    });
    const client = new Client({ name: "blackbox-error-e2e", version: "1" });
    try {
      await client.connect(transport);
      const response = await client.callTool({
        name: "start_session",
        arguments: { url: unreachable, artifactRoot: root, timeoutMs: 5000 },
      });
      expect(response.isError).toBe(true);
      expect(
        JSON.parse(
          (response as { content: { text: string }[] }).content[0]!.text,
        ),
      ).toMatchObject({
        error: "NavigationError",
      });
    } finally {
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});
