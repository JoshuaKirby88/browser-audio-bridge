# Install Browser Audio Bridge

The MCP server runs on the machine that runs the coding agent. Chromium, the WAV files, and the saved session artifacts are local to that machine. The website can be local or remote.

## Install from source

```bash
git clone https://github.com/JoshuaKirby88/browser-audio-bridge.git
cd browser-audio-bridge
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js install-browser
node dist/cli.js doctor --loopback
node dist/cli.js demo
```

When using a source checkout, set the MCP command to `node` and its arguments to `["/absolute/path/to/browser-audio-bridge/dist/cli.js", "mcp"]`. Keep the pinned Chromium installed for whichever package version or checkout you use.

## Other MCP hosts

Most stdio clients accept configuration similar to this:

```json
{
  "mcpServers": {
    "browser-audio": {
      "command": "npx",
      "args": ["-y", "browser-audio-bridge@0.1.0", "mcp"]
    }
  }
}
```

If the client launches with a different PATH, use the absolute path to your Node.js or npx executable. Configure the client to forward the variables listed below if you use hosted speech. Keep credentials in your client’s secret store or process environment.

## Hosted speech

Hosted speech is opt-in. The speech key can differ from the credentials your coding agent uses. Enable only the directions you need.

| Setting                                     | Use                                                                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `BAB_SPEECH_PROVIDER=openrouter`            | Both directions. Reads `OPENROUTER_API_KEY`. Defaults to Mistral Voxtral Mini TTS with `en_paul_neutral`, and `openai/whisper-1` for transcription.          |
| `BAB_SPEECH_PROVIDER=openai`                | Audio transcription with `gpt-transcribe` and `OPENAI_API_KEY`. Direct OpenAI synthesis is disabled by default.                                              |
| `BAB_SPEECH_PROVIDER=compatible`            | Another OpenAI-style speech endpoint. Set `BAB_SPEECH_BASE_URL`, `BAB_SPEECH_API_KEY`, and at least one model.                                               |
| `BAB_TTS_MODEL`, `BAB_TTS_VOICE`            | Override the synthesis model and voice. Use a model and voice that accept MP3 output through the `audio/speech` endpoint.                                    |
| `BAB_STT_MODEL`                             | Override the transcription model. The endpoint must accept multipart WAV and return JSON containing `text`.                                                  |
| `BAB_SPEECH_BASE_URL`, `BAB_SPEECH_API_KEY` | Override the provider's API root and key. The base URL ends in the API prefix, such as `https://openrouter.ai/api/v1`. HTTPS is required except on loopback. |
| `BAB_SPEECH_TIMEOUT_MS`                     | End-to-end HTTP deadline per speech call. Defaults to 45 seconds.                                                                                            |

Set `BAB_TTS_MODEL` or `BAB_STT_MODEL` to an empty string to disable that direction for a preset. Use ordinary local WAV tools with no speech provider configured. The optional hosted speech tools send text or a recorded clip to the selected endpoint only when the agent calls them. These calls can incur provider charges. Check the provider's data handling before using private material.

The common API here is [OpenAI-style Audio](https://openrouter.ai/docs/guides/features/compatibility), with separate [synthesis](https://openrouter.ai/docs/api/api-reference/tts/create-speech) and [transcription](https://openrouter.ai/docs/guides/overview/multimodal/stt) requests. It does not need a speech-capable coding model or local inference. [OpenAI now recommends Realtime for new direct synthesis integrations](https://developers.openai.com/api/docs/guides/text-to-speech). Browser Audio Bridge uses OpenRouter for the turnkey two-direction preset.

## Artifacts and troubleshooting

The default artifact directory is `~/.local/state/browser-audio-bridge`. Set `BAB_ARTIFACT_ROOT` or pass an absolute `artifactRoot` in `start_session` to choose another location. Paths refer to the machine running the MCP server.

- **Cannot connect to PulseAudio.** Run `pactl info` as the same user that starts the MCP. If the harness strips inherited variables, forward `XDG_RUNTIME_DIR` or `PULSE_SERVER` when your setup uses a nonstandard socket.
- **Chromium cannot launch.** Run `doctor --loopback`. Install the pinned Chromium and its libraries. Sandbox configuration varies by Linux distribution. Keep sandboxing enabled for untrusted websites. An explicit `BAB_CHROMIUM_SANDBOX=off` override is available for isolated test environments.
- **No microphone permission.** Use localhost or HTTPS. Microphone access is granted to the initial origin. For a trusted secondary origin declared in advance, pass `additionalMicrophoneOrigins` at session startup.
- **Audio is clipped between phrases.** Raise `trailingSilenceMs` and give capture enough `timeoutMs` to finish. Use `fromNow: true` on a capture armed before the playback action when the page has earlier audio in the buffer.
- **Hardware or OS.** Linux uses the current user's PulseAudio-compatible server. This release does not include a native macOS or Windows runtime.
