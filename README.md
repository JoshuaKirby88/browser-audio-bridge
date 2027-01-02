# Browser Audio Bridge

An MCP server for testing audio in web apps. A coding agent can drive a Chromium tab, save what the tab plays as a WAV, and feed a WAV through the site's microphone. The site uses its normal playback and recording code.

## Hear a recording regression

A voice-notes app stops recording when the speaker goes quiet. In this example, it mistook the pause in “Deliver the blue folder … tomorrow” for the end of the answer. A longer silence timeout fixed it. Both recordings came from the app's normal recorder with the same input WAV.

[Recording with the final word clipped](examples/voice-notes/clipped.wav) · [Recording after the fix](examples/voice-notes/fixed.wav)

The test checks the audio the app actually uploaded. The cross-platform build passed on Linux, macOS, and Windows with Chrome and Edge. [Reproduce the test](https://github.com/JoshuaKirby88/browser-audio-bridge/blob/ci/portable-mcp/docs/install.md#reproduce-the-speech-regression) · [CI results](https://github.com/JoshuaKirby88/browser-audio-bridge/actions/runs/53141114802)

## Try it

- [Linux npm release](docs/install.md#install-the-linux-release). Uses an existing PulseAudio-compatible server and FFmpeg.
- [Cross-platform source build](https://github.com/JoshuaKirby88/browser-audio-bridge/blob/ci/portable-mcp/docs/install.md#install-from-source). The browser backend uses Chrome, Edge on Windows, or Playwright Chromium. It needs no additional audio drivers or system recording permissions.

Connect it to a coding agent with local stdio MCP support, then try a request like this.

> Open my voice-notes app at http://localhost:3000. Capture what plays when you press Preview. Use the app's Record and Stop buttons to submit my test WAV through its microphone, then check what the app saved.

The bridge reads and writes local WAV files and keeps a session report with artifact paths. You can use any tools you already have to create or interpret the audio.

[Installation and MCP client setup](docs/install.md) · [Tool reference](docs/cli-and-mcp.md) · [Artifact handling](docs/artifacts-security.md)
