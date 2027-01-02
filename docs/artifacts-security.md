# Artifacts, reports, security, and retention

Each black-box run creates `<artifact-root>/<session-id>` with mode `0700`. Requested clips are written through same-directory exclusive temporary files, synced, content-addressed with SHA-256, linked atomically, and set to `0600`. Existing content is never overwritten. The recorder keeps up to 130 seconds of recent PCM in memory. Explicit long recordings stream to private temporary files, then finalize under a unique WAV filename. Disconnect finalizes any recording still in progress. Live audio stays in memory unless a client saves it or requests recording. The live socket binds to loopback only and requires the session-specific subprotocol.

## Audio connections

Keep the browser debugging endpoint private. Only give it to tools you trust to control the browser. Sharing an existing tab requires approval in Chrome. The bridge checks the selected tab before reading its audio. End sharing or call `disconnect` to release the connection.

With `microphone: true`, the site can receive audio sent by the agent through a virtual microphone. The site may record or transmit it. Use `listen: false` when only microphone input is required. Review the site's destination before sending private recordings.

Clips remain on disk after disconnect. Even an inline read saves a local WAV. The client controls where it sends any inline audio, saved file or live stream. Protect the live connection details like a credential.

## Legacy session reports and Linux audio routes

Reports contain harness-generated operation IDs, strictly ordered monotonic events, artifact references and hashes, redacted browser diagnostics, accessible observations, rendered-output offsets, and complete microphone subprocess exit evidence. They do not embed audio, request bodies, credentials, or unsupported claims about questions, answers, uploads, or correctness. The target's POST bodies remain outside the harness; the fixture's in-memory upload map exists only as an E2E oracle and is never browser-readable.

A successful report is an immutable evidence manifest. The exact JSON snapshot returned by `finish_session` is persisted as the `session-report` artifact; parsing the file yields the same value the caller received. The manifest intentionally excludes its own report artifact because embedding its own checksum would be self-referential. The artifact store records and checksums the report file after sealing that snapshot.

The Chromium sandbox is enabled by default. The server grants microphone permission to the requested origins. Use an isolated browser session and treat page text, screenshots, and audio artifacts as potentially sensitive test data.

At the trust boundary, URL credentials are removed and sensitive query values are replaced with `[REDACTED]`. Console/page/network messages redact common token, API key, password, and session assignments. Filled values are never placed in events, and navigate URLs are redacted before persistence. Avoid placing secrets in visible page text or user-chosen local filenames.

Each legacy PulseAudio session owns two Pulse null sinks and a virtual source, their exact numeric module IDs, Chromium, one `parec` output recorder, and at most one `paplay` microphone child. Only Chromium receives the route environment. Shutdown terminates and drains microphone playback, closes Chromium, terminates and drains capture, and unloads only owned module IDs in reverse order. The bridge leaves the choice of system defaults to Pulse. The same sequence runs on fatal resource failure, explicit cleanup, disconnect, `SIGINT`, and `SIGTERM`; cleanup errors are recorded as structured suppressed causes without replacing the initiating failure.

Cleanup is deliberately narrow:

```bash
browser-audio-bridge clean \
  --root /var/tmp/browser-audio \
  --artifacts /var/tmp/browser-audio/session-123 \
  --older-than 7d
```

The command refuses `/`, the user's home, repository root, artifact root itself, and paths outside that root.

Troubleshooting:

- `DependencyUnavailableError`: run `doctor --json --loopback`; install Playwright Chromium, FFmpeg, and Pulse client utilities, then start PulseAudio or `pipewire-pulse`.
- `NoOutputAudioError`: verify Chromium actually rendered audible output and adjust the activity threshold or bounded wait.
- `LocatorNotFoundError`/`LocatorAmbiguousError`: use a unique accessible role/name, label, text, placeholder, or explicit CSS locator.
- `MicrophonePlaybackError`: inspect the preserved `paplay` arguments, timestamps, stderr, signal, and exit code.
- Autoplay: the owned browser enables headless autoplay; some targets may still require an ordinary user gesture through `act_on_page`.

The cooperative synthetic-stream implementation is legacy compatibility only and is documented separately in `controlled-site-v1.md`.

Recoverable page action errors, locator errors, page wait timeouts, and no-output capture timeouts preserve the browser and authentication state. Call `finish_session` when done, including after abandoning a retry. Batch scenarios still close their session when a step fails.
