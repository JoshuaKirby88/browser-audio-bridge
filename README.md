# Browser Audio Bridge

Give a coding agent a microphone and speaker capture in Chromium. The agent can open a website, click and type, record what the browser actually plays, and send audio through the site's microphone input. The website uses its normal recording and playback code.

- **Listen.** Capture Chromium's speaker output as a WAV.
- **Speak.** Play a WAV through the virtual microphone while the website records.
- **Verify.** Save audio clips, screenshots, and a timestamped session report. One call can start the site's recorder, play an answer, and stop recording, keeping delays between model turns out of the submission.

## Browser and audio backends

On macOS and Windows, this checkout uses an installed Chrome browser or Edge on Windows. It starts a separate browser profile and needs no virtual audio driver, FFmpeg, or system recording configuration. [Build from source](docs/install.md#install-from-source) to try this backend.

The browser backend feeds audio into a synthetic microphone stream inside Chromium. It exercises website playback and recording. Hardware device selection and operating-system microphone permissions require a separate test.

## Install the Linux release

Use Node.js 22 or later, FFmpeg, and a running PulseAudio or PipeWire-Pulse user session. On Debian or Ubuntu, `sudo apt-get install ffmpeg pulseaudio-utils` installs the command-line audio tools. Keep your distribution's existing audio server.

With an npm release, install its matching Chromium and test your setup:

```bash
npx -y browser-audio-bridge@0.2.2 install-browser
npx -y browser-audio-bridge@0.2.2 doctor --loopback
npx -y browser-audio-bridge@0.2.2 demo
```

If Chromium reports missing system libraries, run `install-browser --with-deps` on a supported Linux distribution. The demo runs a local two-turn browser test without credentials. It plays test tones into the microphone and saves the evidence. See [installation and troubleshooting](docs/install.md) for source installation and help with audio or Chromium.

## Connect a coding agent

To connect the published Linux release to Codex, add this to `~/.codex/config.toml`:

```toml
[mcp_servers.browser_audio]
command = "npx"
args = ["-y", "browser-audio-bridge@0.2.2", "mcp"]
startup_timeout_sec = 30
tool_timeout_sec = 120
```

See the [installation guide](docs/install.md) for a generic stdio client configuration.

Try asking the agent:

> Use Browser Audio Bridge to test my voice notes app on http://localhost:3000. Capture what plays when you click Preview, then record the provided test WAV through the app’s microphone. Confirm the site saved it and report the artifact paths.

Use localhost or HTTPS so Chromium exposes the microphone API. The browser is separate from your everyday Chrome profile.

## Development

```bash
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js install-browser
node dist/cli.js doctor --loopback
pnpm test
pnpm test:e2e
pnpm test:e2e:controlled-regressions
pnpm exec vitest run tests/e2e/portable-mcp.test.ts
```

The installed-package tests check tab isolation and repeated recording through one microphone stream. They also replay a prerecorded answer with a pause before “tomorrow.” The voice-notes fixture initially stops too soon and loses the word. With a longer silence timeout, the same WAV plays through the same website and the word is present in the saved recording. The speech fixtures were generated with Flite and are checked in, so this test runs without speech services or credentials.

[CLI and tool reference](docs/cli-and-mcp.md) · [Artifact and audio handling](docs/artifacts-security.md) · [Releases](docs/releasing.md)
