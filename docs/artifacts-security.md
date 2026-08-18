# Artifacts, reports, security, and retention

Each run creates `<artifact-root>/<session-id>` with mode `0700`. Files are written as same-directory exclusive temporary files, synced, hashed with SHA-256, atomically renamed to content-addressed names, and set to `0600`. Existing content is never overwritten. Temporary codec files use OS temporary directories and are removed in `finally` blocks.

The report is stable JSON containing identifiers, event sequence and monotonic timestamps, artifact paths/URIs/hashes, objective oracle measurements, console errors, and failed request URLs. It does not embed audio bytes. Question source capture and playback lifecycle are separate events. Reports preserve answer metadata, normalized uploads, screenshots, and a redacted structured trace. Raw Playwright trace archives are deliberately not persisted because they can contain headers, bodies, and storage state.

At the diagnostic boundary the harness drops cookie, set-cookie, authorization, proxy-authorization, storage state, and bodies by default. URL user information is removed. Query keys matching token, key, password, code, or session are replaced with `[REDACTED]`; callers may add patterns. Do not place credentials in answer text, page-visible content, or artifact paths.

Scoped browser, context, page, trace, FFmpeg conversion, and bundled fixture-server resources close on completion and expected failure. `SIGINT` and `SIGTERM` close session scopes before exiting. Immutable report artifacts remain until explicitly removed.

Cleanup is deliberately narrow:

```bash
browser-audio-bridge clean \
  --root /var/tmp/browser-audio \
  --artifacts /var/tmp/browser-audio/session-123 \
  --older-than 7d
```

The command refuses `/`, the user's home, the repository root, the configured artifact root itself, and any path outside that root. Back up artifacts before cleanup if they are needed for audit.

Troubleshooting:

- `DependencyUnavailableError`: run `pnpm exec playwright install chromium` and verify `ffmpeg -version`.
- Question timeout: confirm the page declares before setting `audio.src`, the response is `audio/*`, and `ended` is reported.
- Empty microphone: queue canonical mono PCM16 48 kHz WAV before clicking record and request audio without video.
- Audio mismatch: inspect observed frequencies, margins, active duration, normalized upload, and trace in the report.
- Autoplay: the owned browser enables headless autoplay for the controlled fixture; other browser policies may still require an application gesture.

Deferred from version 1: cloud provider credentials/SDKs, OpenAI-compatible speech adapters, realtime streaming, arbitrary-site speaker capture, and PulseAudio/PipeWire virtual devices.
