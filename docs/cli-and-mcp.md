# CLI, session protocol, and MCP

## Batch scenario

```json
{
  "turns": [
    { "answerText": "answer one", "frequencies": [440, 554, 659] },
    { "answerPath": "/absolute/answer.wav", "frequencies": [784, 880, 988] }
  ],
  "timeoutMs": 20000
}
```

`answerPath` is provider-neutral. `answerText` in the offline fixture selects an explicitly listed deterministic tone signature; it is retained as metadata and does not call a cloud provider. All waits are bounded.

## Newline-delimited session protocol

Run `browser-audio-bridge session --stdio`. Add `--offline-providers` to configure deterministic tone synthesis and fixture-manifest recognition. Send one JSON command per line:

```json
{"id":"1","method":"start","params":{"url":"http://127.0.0.1:4173","artifactRoot":"/tmp/audio-artifacts"}}
{"id":"2","method":"observe","params":{"sessionId":"session-..."}}
{"id":"3","method":"waitForQuestion","params":{"sessionId":"session-..."}}
{"id":"4","method":"answerAudio","params":{"sessionId":"session-...","audioPath":"/tmp/answer.wav","expectedFrequencies":[440,554,659]}}
{"id":"5","method":"waitForResult","params":{"sessionId":"session-..."}}
{"id":"6","method":"finish","params":{"sessionId":"session-..."}}
```

Responses echo `id` and contain either `{ "ok": true, "result": ... }` or `{ "ok": false, "error": { "tag", "message", "context" } }`. Audio crosses this boundary by path/artifact reference, never unbounded base64. `answerText` and `transcribe` return a provider error unless the embedding process explicitly configures their independent services.

## MCP

Example Codex-compatible server configuration:

```json
{
  "mcpServers": {
    "browser-audio": {
      "command": "browser-audio-bridge",
      "args": ["mcp", "--stdio", "--offline-providers"]
    }
  }
}
```

Tools are `start_session`, `observe_page`, `wait_for_question`, `queue_microphone_audio`, `speak_into_microphone`, `transcribe_audio`, `wait_for_submission_result`, and `finish_session`. The MCP layer validates with Zod at the SDK boundary and delegates to the same application dispatcher. It contains no browser, queue, FFmpeg, or report logic.

## Exit codes

|    Code | Category                              |
| ------: | ------------------------------------- |
|       2 | invalid input                         |
|       3 | dependency unavailable                |
|       4 | browser/navigation/observation        |
|       5 | protocol/correlation                  |
|       6 | question capture/playback             |
|       7 | audio validation/conversion/injection |
|       8 | submission/audio mismatch             |
|       9 | artifact/report persistence           |
|      10 | optional synthesis/transcription      |
|      11 | bounded operation timeout             |
|      12 | closed or unknown session             |
| 130/143 | SIGINT/SIGTERM                        |

The CLI itself writes one JSON value to stdout. Progress belongs on stderr. Signals close active sessions and their browser scopes before exiting.
