import { spawn, type ChildProcess } from "node:child_process";
import { dirname, resolve } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { errors } from "./domain.js";

export async function startFixture(
  port: number,
  onStateDirectory?: (path: string) => void,
  mode: "blackbox" | "controlled" = "controlled",
): Promise<{
  url: string;
  stateDirectory: string;
  close: () => Promise<void>;
}> {
  const here = dirname(fileURLToPath(import.meta.url));
  const serverPath = resolve(here, "../fixtures/speaking-site/server.js");
  const stateDirectory = await mkdtemp(
    resolve(tmpdir(), "browser-audio-fixture-"),
  );
  let child: ChildProcess | undefined;
  try {
    onStateDirectory?.(stateDirectory);
    child = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        FIXTURE_PORT: String(port),
        FIXTURE_STATE_DIR: stateDirectory,
        FIXTURE_MODE: mode,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const url = await waitLine(child, 5000);
    const runningChild = child;
    return {
      url,
      stateDirectory,
      close: async () => {
        await stop(runningChild);
        await rm(stateDirectory, { recursive: true, force: true });
      },
    };
  } catch (cause) {
    if (child) await stop(child);
    await rm(stateDirectory, { recursive: true, force: true });
    throw cause;
  }
}
function waitLine(child: ChildProcess, timeout: number): Promise<string> {
  return new Promise((resolveLine, reject) => {
    let output = "",
      err = "";
    const timer = setTimeout(() => {
      reject(errors.dependency(`fixture server did not start: ${err}`));
    }, timeout);
    child.stdout?.on("data", (chunk) => {
      output += String(chunk);
      const newline = output.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timer);
        try {
          resolveLine(JSON.parse(output.slice(0, newline)).url);
        } catch (e) {
          reject(e);
        }
      }
    });
    child.stderr?.on("data", (c) => (err += String(c)));
    child.once("error", (cause) => {
      clearTimeout(timer);
      reject(errors.dependency(`fixture server failed: ${String(cause)}`));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(errors.dependency(`fixture server exited ${code}: ${err}`));
    });
  });
}
async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolveStop) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolveStop();
    }, 2000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveStop();
    });
    child.kill("SIGTERM");
  });
}
