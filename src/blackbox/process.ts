import { spawn } from "node:child_process";
import { errors } from "../domain.js";

export interface ProcessEvidence {
  command: string;
  args: readonly string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  startedAt: string;
  endedAt: string;
}

export function runProcess(
  command: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; stdin?: Buffer } = {},
): Promise<{ stdout: Buffer; evidence: ProcessEvidence }> {
  return new Promise((resolve, reject) => {
    const startedAt = new Date().toISOString();
    const child = spawn(command, [...args], {
      env: options.env,
      stdio: [options.stdin ? "pipe" : "ignore", "pipe", "pipe"],
      detached: true,
    });
    const out: Buffer[] = [],
      err: Buffer[] = [];
    let timedOut = false;
    child.stdout?.on("data", (b) => out.push(Buffer.from(b)));
    child.stderr?.on("data", (b) => err.push(Buffer.from(b)));
    if (options.stdin) child.stdin?.end(options.stdin);
    let killTimer: NodeJS.Timeout | undefined;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          try {
            process.kill(-child.pid!, "SIGTERM");
          } catch {
            // The process may have exited between the timeout and signal.
          }
          killTimer = setTimeout(() => {
            try {
              process.kill(-child.pid!, "SIGKILL");
            } catch {
              // Already exited.
            }
          }, 2000);
        }, options.timeoutMs)
      : undefined;
    child.once("error", reject);
    child.once("exit", (exitCode, signal) => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const evidence = {
        command,
        args: [...args],
        exitCode,
        signal,
        stderr: Buffer.concat(err).toString().slice(-4000),
        startedAt,
        endedAt: new Date().toISOString(),
      };
      if (timedOut) reject(errors.timeout(command, options.timeoutMs!));
      else if (exitCode === 0)
        resolve({ stdout: Buffer.concat(out), evidence });
      else
        reject(
          Object.assign(
            new Error(`${command} exited ${exitCode}: ${evidence.stderr}`),
            { evidence },
          ),
        );
    });
  });
}

export async function terminate(
  child: import("node:child_process").ChildProcess | undefined,
): Promise<void> {
  if (!child || child.exitCode !== null) return;
  try {
    process.kill(-child.pid!, "SIGTERM");
  } catch {
    // Already exited.
  }
  await Promise.race([
    new Promise<void>((r) => child.once("exit", () => r())),
    new Promise<void>((r) => setTimeout(r, 2000)),
  ]);
  if (child.exitCode === null)
    try {
      const exited = new Promise<void>((resolve) =>
        child.once("exit", () => resolve()),
      );
      process.kill(-child.pid!, "SIGKILL");
      await exited;
    } catch {
      // Already exited.
    }
}
