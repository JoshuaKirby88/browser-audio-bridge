# Browser Audio Bridge

Hear what a Chromium tab plays and send audio through a website's microphone. Browser Audio Bridge makes both available to agents over MCP.

[Attach audio to a tab your agent already opened](docs/cli-and-mcp.md#attach-audio-to-an-open-tab), including tabs signed in through your browser tools.

- **Listen to a tab.** Capture its playback as a WAV that the agent or an audio tool can open.
- **Record into a website.** Feed a WAV through the virtual microphone while the website uses its own recorder.

The agent can also use the page's normal controls to play, pause, or submit a recording. The bridge keeps audio as local files, so the agent can use whichever speech tools it already has.

## Watch an agent reply to a voice message

https://github.com/user-attachments/assets/486199d1-ce28-49f7-8c8e-702a857c2390

In this 21-second demo, the agent captures Alice's message from the tab, transcribes it with local Whisper, generates a spoken reply, and plays it into the site's microphone. The last clip is the reply the site saved, played back through the tab. Both voices are synthetic. [Download the MP4](https://raw.githubusercontent.com/JoshuaKirby88/browser-audio-bridge/main/examples/voice-inbox/voice-inbox-demo.mp4)

## Example requests

- **Take a turn in a voice call.** “Join Alice in Meet, listen to her question, and reply aloud.”
- **Reply to a voice message.** “Listen to Alice’s message in my inbox and leave her a spoken reply.”
- **Act on an audio-only update.** “Play the handover recording, pull out the names and dates, and give me the WAV alongside your notes.”
- **Use a voice-only form.** “Listen to each prompt in this speaking exercise, play the matching answer WAV through the microphone, then show me the feedback.”

## Get started

- [Build from source on Linux, macOS, or Windows](docs/install.md#install-from-source). The browser backend works with Chrome, Edge on Windows, or Playwright Chromium. It needs no additional audio drivers or system recording permissions.
- [Install the published Linux package](docs/install.md#install-the-linux-release). This version uses a PulseAudio-compatible server and FFmpeg.

Connect your agent with [the MCP setup guide](docs/install.md#connect-an-mcp-client).

## Check what a site recorded

The same voice note, “Deliver the blue folder … tomorrow,” went through a website's recorder twice. The original recorder stopped during the pause. After its silence timeout was extended, the saved recording included the final word.

[Clipped recording](examples/voice-notes/clipped.wav) · [Complete recording](examples/voice-notes/fixed.wav)

[Reproduce the example](docs/install.md#reproduce-the-speech-regression) · [Cross-platform CI](https://github.com/JoshuaKirby88/browser-audio-bridge/actions/workflows/ci.yml) · [Tool reference](docs/cli-and-mcp.md) · [Artifact handling](docs/artifacts-security.md)
