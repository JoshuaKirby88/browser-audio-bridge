# Browser Audio Bridge

Hear what a Chromium tab plays and send audio through a website's microphone. Browser Audio Bridge makes both available to agents over MCP.

- **Listen to a tab.** Capture its playback as a WAV that the agent or an audio tool can open.
- **Record into a website.** Feed a WAV through the virtual microphone while the website uses its own recorder.

The agent can also use the page's normal controls to play, pause, or submit a recording. The bridge keeps audio as local files, so the agent can use whichever speech tools it already has.

## Get started

- [Build from source on Linux, macOS, or Windows](docs/install.md#install-from-source). The browser backend works with Chrome, Edge on Windows, or Playwright Chromium. It needs no additional audio drivers or system recording permissions.
- [Install the published Linux package](docs/install.md#install-the-linux-release). This version uses a PulseAudio-compatible server and FFmpeg.

After [connecting an MCP client](docs/install.md#connect-an-mcp-client), try a request like this.

> Open my voice-notes app. Capture the prompt it plays, then use the app's recorder to answer with `reminder.wav`. Give me the captured prompt and confirm the site saved the answer.

## Hear it in use

The same voice note, “Deliver the blue folder … tomorrow,” went through a website's recorder twice. The original recorder stopped during the pause. After its silence timeout was extended, the saved recording included the final word.

[Clipped recording](examples/voice-notes/clipped.wav) · [Complete recording](examples/voice-notes/fixed.wav)

[Reproduce the example](docs/install.md#reproduce-the-speech-regression) · [Cross-platform CI](https://github.com/JoshuaKirby88/browser-audio-bridge/actions/workflows/ci.yml) · [Tool reference](docs/cli-and-mcp.md) · [Artifact handling](docs/artifacts-security.md)
