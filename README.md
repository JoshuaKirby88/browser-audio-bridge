# Browser Audio Bridge

Give a coding agent a microphone and speaker capture in Chromium. The agent can open a website, click and type, record what the browser actually plays, and send audio through the site's microphone input. The website uses its normal recording and playback code.

- **Listen.** Capture Chromium's speaker output as a WAV. With hosted speech configured, the agent can ask for a transcript and read it as text.
- **Speak.** Supply a WAV or pass text to a hosted speech endpoint. The resulting audio plays through the virtual microphone while the website records.
- **Verify.** Save audio clips, screenshots, and a timestamped session report. One call can start the site's recorder, play an answer, and stop recording, keeping delays between model turns out of the submission.

## Install on Linux

Use Node.js 22 or later, FFmpeg, and a running PulseAudio or PipeWire-Pulse user session. On Debian or Ubuntu, `sudo apt-get install ffmpeg pulseaudio-utils` installs the command-line audio tools. Keep your distribution's existing audio server.

With an npm release, install its matching Chromium and test your setup:

```bash
npx -y browser-audio-bridge@0.1.0 install-browser
npx -y browser-audio-bridge@0.1.0 doctor --loopback
npx -y browser-audio-bridge@0.1.0 demo
```

If Chromium reports missing system libraries, run `install-browser --with-deps` on a supported Linux distribution. The demo runs a local two-turn browser test without credentials. It plays test tones into the microphone and saves the evidence. See [installation and troubleshooting](docs/install.md) for source installation and help with audio or Chromium.

## Connect a coding agent

For Codex, add this to `~/.codex/config.toml`:

```toml
[mcp_servers.browser_audio]
command = "npx"
args = ["-y", "browser-audio-bridge@0.1.0", "mcp"]
startup_timeout_sec = 30
tool_timeout_sec = 120
env_vars = ["OPENROUTER_API_KEY"]

[mcp_servers.browser_audio.env]
BAB_SPEECH_PROVIDER = "openrouter"
```

Set `OPENROUTER_API_KEY` in the environment that launches Codex. Remove the two speech settings to use WAV files locally. Generic MCP client configuration, custom provider URLs, and model options are in the [installation guide](docs/install.md).

Try asking the agent:

> Use Browser Audio Bridge to test my voice notes app on http://localhost:3000. Start capture before clicking Play, transcribe the clip, record a short reply, then confirm the site saved it. Report the transcript and link to the session artifacts.

Use localhost or HTTPS so Chromium exposes the microphone API. The browser is separate from your everyday Chrome profile. Current native support is Linux.

## Development

```bash
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js install-browser
node dist/cli.js doctor --loopback
pnpm test
pnpm test:e2e
pnpm test:e2e:controlled-regressions
```

The installed-package test drives a two-turn website through the stdio MCP server, exercises the hosted speech API contract against local fixtures, and checks what the website uploaded. [CLI and tool reference](docs/cli-and-mcp.md) · [Artifact and audio handling](docs/artifacts-security.md) · [Releases](docs/releasing.md)
