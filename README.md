# browser-audio-bridge

`browser-audio-bridge` is a local-first speaking-test harness for agents and CI. It owns a headless Playwright Chromium process, captures question audio as immutable artifacts, and injects canonical WAV answers as fresh synthetic microphone streams. It does not depend on a desktop, sound card, T3 preview, cloud speech API, or credentials.

The controlled-site v1 path is production-shaped: the example site plays an HTTP audio response and records only through `getUserMedia()` → `MediaRecorder` → HTTP upload → rendered result. The harness replaces the physical microphone at the page boundary; it does not bypass recording or upload.

## Prerequisites and install

- Linux with Node.js 22 or later
- pnpm through Corepack
- `ffmpeg` on `PATH`
- Playwright's pinned Chromium

```bash
corepack pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm browser-audio-bridge doctor --json
```

Internal audio is mono PCM16 little-endian WAV at 48 kHz. Browser-produced WebM/Opus is normalized through FFmpeg, invoked with an argument array and a deadline.

## Quick fixture run

```bash
pnpm browser-audio-bridge run \
  --url http://127.0.0.1:4173 \
  --scenario fixtures/speaking-site/scenarios/two-turn.json \
  --artifacts .artifacts/acceptance
```

Scenarios opt into the bundled fixture explicitly with `"fixture": { "port": 4173 }`; `run` then starts and stops that server itself. The fixture is included in the published tarball. A successful run prints one result object from the binary and leaves a private, content-addressed session directory under the chosen artifact root. See [the CLI and MCP guide](docs/cli-and-mcp.md) and [controlled-site protocol](docs/controlled-site-v1.md).

## Commands

- `doctor --json`: verify Node, FFmpeg, and the pinned Chromium by launching it.
- `run --url URL --scenario FILE --artifacts ABS_OR_REL_PATH`: execute a bounded scenario.
- `session --stdio`: accept newline-delimited JSON session commands.
- `mcp --stdio`: expose eight MCP tools over standard input/output.
- `clean --root ARTIFACT_ROOT --artifacts SPECIFIC_SESSION_DIR --older-than DURATION`: remove one bounded session target (unsafe targets are rejected).

The process exits `0` for success. Stable failure codes are documented in [the CLI guide](docs/cli-and-mcp.md). Diagnostics go to stderr; protocol results go to stdout. When launched through a package-manager script, the package manager may add its own lifecycle banner—invoke `dist/cli.js` directly when stdout must contain only JSON.

## Development

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm test:e2e
pnpm build
pnpm pack --dry-run
```

Version 1 intentionally defers cloud TTS/STT adapters, realtime speech, and PulseAudio/PipeWire black-box routing. The provider seams are independent and optional; deterministic tone synthesis and checksum-manifest recognition are included for offline tests.
