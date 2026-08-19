/**
 * Environment for owned Pulse clients.
 *
 * MCP stdio transports intentionally forward only a small environment allowlist
 * and commonly omit XDG_RUNTIME_DIR. Without one shared runtime directory,
 * pactl, parec, paplay, and Chromium can attach to different Pulse servers.
 */
export function pulseClientEnvironment(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const runtimeDirectory =
    base.XDG_RUNTIME_DIR ??
    (typeof process.getuid === "function"
      ? `/run/user/${process.getuid()}`
      : undefined);
  return {
    ...base,
    ...(runtimeDirectory ? { XDG_RUNTIME_DIR: runtimeDirectory } : {}),
  };
}
