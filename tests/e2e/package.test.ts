import { execFile } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const execute = promisify(execFile);

describe("installed black-box package", () => {
  it("runs its default bundled workflow with controlled modules absent", async () => {
    const root = await mkdtemp(join(tmpdir(), "bab-packed-blackbox-"));
    try {
      const packed = JSON.parse(
        (
          await execute(
            "pnpm",
            ["pack", "--json", "--pack-destination", root],
            { cwd: process.cwd() },
          )
        ).stdout,
      ) as { filename: string };
      await writeFile(
        join(root, "package.json"),
        JSON.stringify({ private: true }),
      );
      await execute(
        "npm",
        [
          "install",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--prefer-offline",
          packed.filename,
        ],
        {
          cwd: root,
          timeout: 45_000,
        },
      );
      const packageRoot = join(root, "node_modules/browser-audio-bridge");
      await rm(join(packageRoot, "dist/controlled-site"), {
        recursive: true,
        force: true,
      });
      for (const file of [
        "application.js",
        "application.d.ts",
        "protocol.js",
        "protocol.d.ts",
      ])
        await rm(join(packageRoot, "dist", file), { force: true });
      const scenario = join(
        packageRoot,
        "fixtures/speaking-site/scenarios/blackbox-two-turn.json",
      );
      const artifacts = join(root, "artifacts");
      const { stdout } = await execute(
        join(root, "node_modules/.bin/browser-audio-bridge"),
        [
          "run",
          "--url",
          "http://127.0.0.1:4173",
          "--scenario",
          scenario,
          "--artifacts",
          artifacts,
        ],
        { cwd: root, timeout: 45_000 },
      );
      const result = JSON.parse(stdout);
      expect(result.ok).toBe(true);
      expect(result.report).toMatchObject({
        mode: "blackbox",
        status: "finished",
      });
      expect(
        result.report.artifacts.filter(
          (artifact: { kind: string }) => artifact.kind === "audio",
        ),
      ).toHaveLength(4);
      await expect(
        stat(join(packageRoot, "fixtures/speaking-site/server.js")),
      ).resolves.toBeDefined();
      await expect(
        stat(join(packageRoot, "fixtures/speaking-site/server.d.ts")),
      ).resolves.toBeDefined();
      const imported = JSON.parse(
        (
          await execute(
            process.execPath,
            [
              "--input-type=module",
              "--eval",
              'import { startSpeakingFixture } from "browser-audio-bridge/fixture"; const fixture = await startSpeakingFixture(); process.stdout.write(JSON.stringify({url: fixture.url, uploads: fixture.getUploads().size})); await fixture.close();',
            ],
            { cwd: root },
          )
        ).stdout,
      );
      expect(imported).toMatchObject({ uploads: 0 });
      expect(imported.url).toMatch(/^http:\/\/127\.0\.0\.1:/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 75_000);
});
