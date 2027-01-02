# Browser Audio Bridge

Hear what a Chromium tab plays and send audio through a website's microphone. Browser Audio Bridge makes both available to agents over MCP.

[Attach audio to a tab your agent already opened](docs/cli-and-mcp.md#attach-audio-to-an-open-tab), including tabs signed in through your browser tools.

- **Listen to a tab.** Capture its playback as a WAV that the agent or an audio tool can open.
- **Record into a website.** Feed a WAV through the virtual microphone while the website uses its own recorder.

Connect once, then use the browser as usual. The agent can check when a sound played, listen back to any part of the last 130 seconds or save a longer recording. Pauses stay in the audio. The microphone works while the agent listens.

Use WAV files, short inline audio clips or a [live two-way stream](docs/cli-and-mcp.md#live-audio-for-harnesses). The agent chooses how to interpret or generate audio.

## Voice message demo (earlier release)

https://github.com/user-attachments/assets/486199d1-ce28-49f7-8c8e-702a857c2390

In this 21-second scripted demo, the harness captures Alice's message from the tab, transcribes it with local Whisper, generates a spoken reply, and plays it into the site's microphone. The last clip is the reply the site saved, played back through the tab. Both voices are synthetic. [Download the MP4](https://raw.githubusercontent.com/JoshuaKirby88/browser-audio-bridge/main/examples/voice-inbox/voice-inbox-demo.mp4)

## Example requests

- **With a live audio harness, take a turn in a voice call.** “Join Alice in Meet, listen to her question, and reply aloud.”
- **Reply to a voice message.** “Listen to Alice’s message in my inbox and leave her a spoken reply.”
- **Act on an audio-only update.** “Play the handover recording, pull out the names and dates, and give me the WAV alongside your notes.”
- **Use a voice-only form.** “Listen to each prompt in this speaking exercise, play the matching answer WAV through the microphone, then show me the feedback.”

## Get started

Run `npx -y browser-audio-bridge@0.3.0 mcp` with Node.js 22 or later on Linux, macOS or Windows. Your browser harness provides the Chrome DevTools endpoint for the tab. Choose that tab with audio enabled when Chrome asks to share it. No separate extension or audio driver installation is needed.

[Connect an MCP client](docs/install.md#connect-an-mcp-client) · [Find sounds and listen back](docs/cli-and-mcp.md#find-and-listen-to-sounds) · [Build from source](docs/install.md#install-from-source)

## Check what a site recorded

The same voice note, “Deliver the blue folder … tomorrow,” went through a website's recorder twice. The original recorder stopped during the pause. After its silence timeout was extended, the saved recording included the final word.

[Clipped recording](examples/voice-notes/clipped.wav) · [Complete recording](examples/voice-notes/fixed.wav)

[Reproduce the example](docs/install.md#reproduce-the-speech-regression) · [Cross-platform CI](https://github.com/JoshuaKirby88/browser-audio-bridge/actions/workflows/ci.yml) · [Tool reference](docs/cli-and-mcp.md) · [Artifact handling](docs/artifacts-security.md)
