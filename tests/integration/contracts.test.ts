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
  it("advertises only the eight audio tools by default", async () => {
    const server = createMcpServer();
    const client = new Client({ name: "test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual(
      [
        "connect",
        "listen",
        "start_recording",
        "stop_recording",
        "play_microphone",
        "stop_microphone",
        "status",
        "disconnect",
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
