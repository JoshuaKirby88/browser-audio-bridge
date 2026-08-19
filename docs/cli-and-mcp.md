# CLI, NDJSON, and MCP

Black-box mode is the default. The target is not modified and must already be running unless the scenario explicitly names the packaged fixture.

## Batch CLI

```bash
browser-audio-bridge doctor --json --loopback
browser-audio-bridge run --url https://target.example \
  --scenario /absolute/path/scenario.json --artifacts /absolute/path/runs
```

Scenarios contain generic `observe`, `act`, `waitForPage`, `captureNextOutput`, and `playMicrophone` steps. Microphone steps accept a local path; the packaged deterministic fixture may use `frequencies` to create an offline proof signal.

## NDJSON

```bash
browser-audio-bridge session --stdio
```

```json
{"id":"1","method":"start","params":{"url":"https://target.example","artifactRoot":"/tmp/runs"}}
{"id":"2","method":"observe","params":{"sessionId":"session-..."}}
{"id":"3","method":"captureNextOutput","params":{"sessionId":"session-...","options":{"timeoutMs":30000}}}
{"id":"4","method":"act","params":{"sessionId":"session-...","action":{"type":"click","locator":{"by":"role","role":"button","name":"Record"}}}}
{"id":"5","method":"playMicrophone","params":{"sessionId":"session-...","input":{"path":"/absolute/answer.wav"}}}
{"id":"6","method":"finish","params":{"sessionId":"session-..."}}
```

One JSON result is emitted per line and diagnostics stay on stderr. Audio crosses the boundary by session artifact ID or validated local path, never base64.
Microphone playback invokes `paplay --device=<private sink> --latency-msec=50 <canonical WAV path>` and waits for its complete subprocess exit evidence; it never streams raw PCM on stdin.
The caller's `timeoutMs` is a hard upper bound for preroll, real-time clip playback, and process cleanup together. Inputs are rejected before `paplay` starts when their decoded WAV duration cannot fit that deadline (or exceeds the 120-second clip cap), so increasing the timeout or shortening the file is explicit rather than silently overrunning an agent call.

## MCP

```json
{
  "mcpServers": {
    "browser-audio": {
      "command": "node",
      "args": ["/absolute/browser-audio-bridge/dist/cli.js", "mcp", "--stdio"]
    }
  }
}
```

Core tools are `start_session`, `observe_page`, `act_on_page`, `wait_for_page`, `capture_site_audio`, `inject_microphone_audio`, and `finish_session`. `speak_into_microphone` and `transcribe_audio` compose optional providers; add `--offline-providers` for credential-free deterministic adapters.

All waits are bounded. Locator ambiguity and absence are explicit errors. Failed Pulse preflight never falls back to fake media, Web Audio injection, HTTP audio capture, or controlled mode.

For legacy cooperative sessions, explicitly pass `--mode controlled`; that server registers only the legacy vocabulary.

The ordinary demo site is also an importable Node fixture. `import { startSpeakingFixture } from "browser-audio-bridge/fixture"` returns an isolated controller with `url`, `getUploads()`, and `close()`. Upload bytes remain in process memory and black-box browser requests to `/uploaded/*` always return 404.
