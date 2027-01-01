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

One JSON result is emitted per line and diagnostics stay on stderr. Audio tools return session artifact IDs and local WAV paths. Hosted transcription uploads the chosen WAV directly to the configured speech provider.
Microphone playback invokes `paplay --device=<private sink> --latency-msec=50 <canonical WAV path>` and waits for its complete subprocess exit evidence; it never streams raw PCM on stdin.
The caller's `timeoutMs` is a hard upper bound for preroll, real-time clip playback, and process cleanup together. Inputs are rejected before `paplay` starts when their decoded WAV duration cannot fit that deadline (or exceeds the 120-second clip cap), so increasing the timeout or shortening the file is explicit rather than silently overrunning an agent call.

## MCP

See the [installation guide](install.md) for a Codex or generic stdio client configuration. The server advertises concrete input schemas for each tool.

1. Open the site using `start_session`. Save the returned session ID.
2. Call `observe_page` to select accessible controls, then use `act_on_page` to click or type.
3. To listen to audio after a click, call `start_capture` with `options.fromNow: true`, use the site's play control, then call `await_capture`. Use the returned `id` in `transcribe_audio` or inspect the WAV at `path`.
4. Use `speak_into_microphone` for a text reply or `inject_microphone_audio` for an existing WAV. If the site needs recording to start and stop, provide the two button locators in `recording`.
5. Confirm that the page reached its saved or submitted state with `wait_for_page`. Call `finish_session` to get the evidence report and release the browser and audio routes.

The optional `--offline-providers` flag installs deterministic test adapters. They synthesize tones and return fixture labels, so they are only useful for testing the transport.

All waits are bounded. Locator ambiguity and absence are explicit errors. Failed Pulse preflight never falls back to fake media, Web Audio injection, HTTP audio capture, or controlled mode.

For legacy cooperative sessions, explicitly pass `--mode controlled`; that server registers only the legacy vocabulary.

The ordinary demo site is also an importable Node fixture. `import { startSpeakingFixture } from "browser-audio-bridge/fixture"` returns an isolated controller with `url`, `getUploads()`, and `close()`. Upload bytes remain in process memory and black-box browser requests to `/uploaded/*` always return 404.

## Actionability and viewport controls

`observe_page` returns `interactiveElements` with `present`, `visibleInViewport`, `enabled`, and `actionable` booleans. `disabled` remains available as the inverse of `enabled`. By default the list contains only actionable elements. Pass `includeUnavailable: true` to inspect unavailable controls too. Both lists are limited to 200 entries after filtering. The text and ARIA snapshots remain broader page context and may mention off-screen controls.

`visibleInViewport` checks transformed bounds, viewport intersection, ancestor overflow clipping, visibility, and opacity. `enabled` accounts for native disabled state, disabled fieldsets, `aria-disabled` ancestors, and inert ancestors. `actionable` also requires the center of the visible intersection to hit the element or a descendant. This is a conservative snapshot of the main document, not a guarantee that the application will change state. The inventory excludes frames. Hit testing does not traverse shadow roots, so their controls may be reported as unavailable.

Locator actions require an actionable target in the current viewport. They return `PageActionError` when it is unavailable. `press` additionally verifies keyboard focus before sending the key. A successful receipt means input was delivered; use `wait_for_page` or `observe_page` to verify the application's response.

Set `viewport: {"width":1280,"height":720}` in `start_session`, or resize an existing session with `act_on_page` and `action: {"type":"setViewport","viewport":{"width":1280,"height":720}}`. Width is limited to 7680 and height to 4320 pixels.

Scroll the document with `action: {"type":"scroll","deltaX":0,"deltaY":500}`. Add a `locator` to scroll a specific container. Deltas are pixels. Scrolling uses an immediate scroll, and CSS scroll snapping may still affect the final position. Wait for `condition: {"type":"visibleInViewport","locator":{"by":"role","role":"button","name":"Record"}}` before acting. This wait also accepts elements that appear after the wait starts.

Missing or ambiguous locators, unavailable controls, navigation errors, and page condition timeouts return errors while keeping a healthy browser session alive. Retry with the same session ID. Fatal browser failures and explicit finish/disconnect still clean up resources.

## Capture while acting

NDJSON processes commands sequentially. Use `start_capture` to start a bounded audio wait and receive its `operationId` immediately, perform the action that produces sound, then call `await_capture`. These tools are also available through MCP.

```json
{"id":"capture","method":"start_capture","params":{"sessionId":"session-...","options":{"timeoutMs":10000}}}
{"id":"play","method":"act_on_page","params":{"sessionId":"session-...","action":{"type":"click","locator":{"by":"role","role":"button","name":"Play"}}}}
{"id":"audio","method":"await_capture","params":{"sessionId":"session-...","operationId":"op-..."}}
```

Replace `op-...` with the ID returned by `start_capture`. The capture deadline starts at `start_capture`, not at `await_capture`. Only one unconsumed asynchronous capture is allowed per session. `await_capture` consumes either its artifact or its error; unknown IDs do not consume the pending result. A no-output timeout preserves the session. Finishing or disconnecting closes pending capture resources and discards retained results. The operation ID also appears in the captured artifact's metadata and session events.

The recorder keeps a bounded rolling buffer from session startup. Capture normally returns the next unconsumed clip, which may already be buffered. Set `fromNow: true` to ignore older samples. To keep speech together across pauses, set `trailingSilenceMs` longer than the expected gap. The existing blocking `capture_site_audio` remains available for sound that occurs without another NDJSON command. In the TypeScript API, start `runBlackboxEffect(session.captureNextOutput())`, perform page actions, then await that promise.

## Keep agent delays out of recorded answers

The target's recorder captures elapsed time, including silence while the agent thinks, synthesizes speech, or makes other tool calls. Separate Start, injection, and Stop calls can therefore turn a short answer into a recording with long silent edges.

Pass `input.recording` to `inject_microphone_audio` to coordinate the entire sequence in one call:

```json
{
  "method": "inject_microphone_audio",
  "params": {
    "sessionId": "session-...",
    "input": {
      "path": "/absolute/answer.wav",
      "recording": {
        "start": { "by": "role", "role": "button", "name": "Start recording" },
        "stop": { "by": "role", "role": "button", "name": "Stop recording" }
      }
    }
  }
}
```

The bridge reads, normalizes, saves, and checks the WAV's playback deadline before clicking Start. It waits until Stop is actionable, plays the WAV, then clicks Stop after a 500 ms buffer drain. The usual 250 ms microphone preroll still applies. Set `recording.ready` to a page condition if the site exposes a more precise recording-ready signal. `recording.postrollMs` can override the drain delay from 0 to 2000 ms. Input silence is preserved.

Use this option while the site is ready to begin a new recording. Do not manually click Start first. Page actions are reserved during this operation. If readiness or playback fails after Start succeeds, the bridge attempts Stop before returning the error; a Stop failure is reported rather than treated as a successful submission. Playback timeouts retain their existing meaning; readiness and the Start/Stop actions use the session's page timeout, and postroll is additional.

`speak_into_microphone` accepts the same `recording` object beside `text`. Speech synthesis completes before Start is clicked. After either tool returns, observe or wait for the site's saved/submitted state to verify completion.
