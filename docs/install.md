# Install Browser Audio Bridge

The MCP server runs on the machine that runs the coding agent. Chromium, the WAV files, and the saved session artifacts are local to that machine. The website can be local or remote.

## Install the MCP on Linux, macOS or Windows

Use Node.js 22 or later. Run `npx -y browser-audio-bridge@0.3.0 mcp` from your harness on the same machine as the browser. [Connect your client](#connect-an-mcp-client) and [attach to a tab](cli-and-mcp.md#attach-audio-to-an-open-tab).

## Legacy Linux CLI

Use Node.js 22 or later, FFmpeg, and a running PulseAudio or PipeWire-Pulse user session. On Debian or Ubuntu, `sudo apt-get install ffmpeg pulseaudio-utils` installs the command-line audio tools.

```bash
npx -y browser-audio-bridge@0.3.0 install-browser
npx -y browser-audio-bridge@0.3.0 doctor --loopback
npx -y browser-audio-bridge@0.3.0 demo
```

The demo runs a two-turn audio check against a local test page and saves the resulting clips. If Chromium reports missing system libraries on Linux, run `install-browser --with-deps`.

## Install from source

Use Node.js 22 or later and pnpm.

On macOS and Windows, the browser backend uses Chrome, Edge on Windows, or Playwright Chromium. It opens a fresh browser profile and requires no extra audio drivers or FFmpeg. In a managed Chromium environment, `BAB_BROWSER_EXECUTABLE` can select the browser binary.

Linux uses PulseAudio or PipeWire-Pulse for standalone sessions by default. Pass `audioBackend: "browser"` to use the browser backend on Linux, or [attach to a tab your agent already opened](cli-and-mcp.md#attach-audio-to-an-open-tab). The browser backend also supplies blank video to sites that request a camera along with the microphone.

```bash
git clone https://github.com/JoshuaKirby88/browser-audio-bridge.git
cd browser-audio-bridge
pnpm install --frozen-lockfile
pnpm build
```

On Linux, run `node dist/cli.js install-browser` before the loopback check. On macOS and Windows, use the same command if there is no compatible browser already installed. Then run `node dist/cli.js doctor --loopback` or `node dist/cli.js demo` to exercise the setup. On Linux those CLI checks use the PulseAudio route. To test the browser backend on Linux, run the speech regression below.

When using a source checkout, set the MCP command to `node` and its arguments to `["/absolute/path/to/browser-audio-bridge/dist/cli.js", "mcp"]`.

## Connect an MCP client

Register the MCP server as a local stdio command. This is a JSON configuration example for the published Linux release.

```json
{
  "mcpServers": {
    "browser-audio": {
      "command": "npx",
      "args": ["-y", "browser-audio-bridge@0.3.0", "mcp"]
    }
  }
}
```

If the client launches with a different PATH, use the absolute path to your Node.js or npx executable.

For clients that use TOML, such as Codex, the same registration looks like this.

```toml
[mcp_servers.browser_audio]
command = "npx"
args = ["-y", "browser-audio-bridge@0.3.0", "mcp"]
startup_timeout_sec = 30
tool_timeout_sec = 135
```

## Reproduce the speech regression

From the cross-platform source checkout, run the installed-package test after `pnpm build`.

```bash
pnpm exec vitest run tests/e2e/portable-mcp.test.ts -t "detects a lost final word"
```

The speech was synthesized with Flite and is checked into the test fixtures. The test runs with local WAVs and needs no speech service credentials.

## Artifacts and troubleshooting

The default artifact directory is `~/.local/state/browser-audio-bridge`. Set `BAB_ARTIFACT_ROOT` or pass an absolute `artifactRoot` in `connect` to choose another location. Paths refer to the machine running the MCP server.

- **Cannot connect to PulseAudio.** Run `pactl info` as the same user that starts the MCP. If the harness strips inherited variables, forward `XDG_RUNTIME_DIR` or `PULSE_SERVER` when your setup uses a nonstandard socket.
- **Chromium cannot launch.** Run `doctor --loopback`. Install the pinned Chromium and its libraries. Sandbox configuration varies by Linux distribution. Keep sandboxing enabled for untrusted websites. An explicit `BAB_CHROMIUM_SANDBOX=off` override is available for isolated test environments.
- **No microphone permission.** Use localhost or HTTPS. Microphone access is granted to the initial origin. For a trusted secondary origin declared in advance, pass `additionalMicrophoneOrigins` at session startup.
- **Audio between phrases.** Use `listen` with explicit offsets or start a recording. Both preserve the entire interval.
- **Microphone selection.** In the browser backend, start the site's recording before sending a WAV. The same virtual microphone stream can accept multiple clips. Use a hardware setup when a website requires a physical device ID.
