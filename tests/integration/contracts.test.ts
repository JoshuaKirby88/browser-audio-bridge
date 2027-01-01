import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { CONTROLLED_SITE_INIT_SCRIPT } from "../../src/controlled-site/init-script.js";
const run = promisify(execFile);
describe("contracts", () => {
  it("documents the selective dynamic microphone wrapper", () => {
    expect(CONTROLLED_SITE_INIT_SCRIPT).toContain(
      "!audio || (video !== undefined && video !== false)",
    );
    expect(CONTROLLED_SITE_INIT_SCRIPT).toContain(
      "createMediaStreamDestination",
    );
    expect(CONTROLLED_SITE_INIT_SCRIPT).toContain("context.currentTime + 0.25");
  });
  it("exposes the generic black-box MCP tools by default", async () => {
    const server = createMcpServer();
    const client = new Client({ name: "test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual(
      [
        "act_on_page",
        "capture_site_audio",
        "start_capture",
        "await_capture",
        "finish_session",
        "inject_microphone_audio",
        "observe_page",
        "speak_into_microphone",
        "start_session",
        "transcribe_audio",
        "wait_for_page",
      ].sort(),
    );
    await client.close();
    await server.close();
  });
  it("doctor emits one valid JSON payload from the executable", async () => {
    const { stdout } = await run(
      process.execPath,
      ["--import", "tsx", "src/cli.ts", "doctor", "--json"],
      { cwd: process.cwd() },
    );
    expect(JSON.parse(stdout)).toMatchObject({ ok: true });
  });
});
