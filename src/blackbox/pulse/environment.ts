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
  const environment = Object.fromEntries(
    Object.entries(base).filter(([name]) =>
      /^(?:PATH|HOME|USER|LOGNAME|LANG|LANGUAGE|LC_.+|TMPDIR|TZ|XDG_.+|PULSE_.+|PLAYWRIGHT_BROWSERS_PATH|DBUS_SESSION_BUS_ADDRESS|SSL_CERT_FILE|SSL_CERT_DIR)$/.test(
        name,
      ),
    ),
  );
  return {
    ...environment,
    ...(runtimeDirectory ? { XDG_RUNTIME_DIR: runtimeDirectory } : {}),
  };
}
