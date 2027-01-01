# Install Browser Audio Bridge

The MCP server runs on the machine that runs the coding agent. Chromium, the WAV files, and the saved session artifacts are local to that machine. The website can be local or remote.

On macOS and Windows, the browser backend uses an installed Chrome browser or Edge on Windows. It opens a fresh browser profile. There is no audio driver or FFmpeg setup. In a managed Chromium environment, `BAB_BROWSER_EXECUTABLE` can select the browser binary.

Linux uses PulseAudio or PipeWire-Pulse by default. Pass `audioBackend: "browser"` to `start_session` to exercise the browser backend on Linux. It uses the same WAV tools and captures the session tab. The synthetic microphone supports audio-only requests from configured origins. A device picker that requires a physical device ID needs a hardware test.

## Install from source

```bash
git clone --branch ci/portable-mcp https://github.com/JoshuaKirby88/browser-audio-bridge.git
cd browser-audio-bridge
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js doctor --loopback
node dist/cli.js demo
```

On Linux, run `node dist/cli.js install-browser` before the loopback check. On macOS and Windows, use the same command if there is no compatible browser already installed.

When using a source checkout, set the MCP command to `node` and its arguments to `["/absolute/path/to/browser-audio-bridge/dist/cli.js", "mcp"]`.

## Other MCP hosts

Most stdio clients accept configuration similar to this:

```json
{
  "mcpServers": {
    "browser-audio": {
      "command": "npx",
      "args": ["-y", "browser-audio-bridge@0.2.2", "mcp"]
    }
  }
}
```

If the client launches with a different PATH, use the absolute path to your Node.js or npx executable.

## Artifacts and troubleshooting

The default artifact directory is `~/.local/state/browser-audio-bridge`. Set `BAB_ARTIFACT_ROOT` or pass an absolute `artifactRoot` in `start_session` to choose another location. Paths refer to the machine running the MCP server.

- **Cannot connect to PulseAudio.** Run `pactl info` as the same user that starts the MCP. If the harness strips inherited variables, forward `XDG_RUNTIME_DIR` or `PULSE_SERVER` when your setup uses a nonstandard socket.
- **Chromium cannot launch.** Run `doctor --loopback`. Install the pinned Chromium and its libraries. Sandbox configuration varies by Linux distribution. Keep sandboxing enabled for untrusted websites. An explicit `BAB_CHROMIUM_SANDBOX=off` override is available for isolated test environments.
- **No microphone permission.** Use localhost or HTTPS. Microphone access is granted to the initial origin. For a trusted secondary origin declared in advance, pass `additionalMicrophoneOrigins` at session startup.
- **Audio is clipped between phrases.** Raise `trailingSilenceMs` and give capture enough `timeoutMs` to finish. Use `fromNow: true` on a capture armed before the playback action when the page has earlier audio in the buffer.
- **Microphone selection.** In the browser backend, open the test microphone before injecting a WAV. The same stream can accept multiple clips. Use the Linux Pulse backend or a hardware test when the website must select a physical device.
