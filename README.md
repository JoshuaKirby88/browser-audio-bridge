# browser-audio-bridge

A black-box, headless Linux browser-audio harness for coding agents and CI. It owns Playwright Chromium and two private PulseAudio-compatible null sinks. A target website needs **no integration code**: agents operate its ordinary accessible UI, capture what Chromium really rendered, and play WAV audio in real time into native `getUserMedia()`.

## Requirements

- Linux and Node.js 22+
- pnpm and Playwright's pinned Chromium
- PulseAudio 17 or `pipewire-pulse`
- `pactl`, `parec`, `paplay`, and FFmpeg

```bash
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm build
node dist/cli.js doctor --json --loopback
```

The loopback doctor creates disposable routes, records and plays a known signal, verifies it numerically, unloads only its module IDs, and checks that Pulse defaults are unchanged.

## Agent loop

Black-box is the default CLI and MCP mode:

```text
start_session → capture_site_audio → observe_page → act_on_page
              → wait_for_page → inject_microphone_audio → finish_session
```

Locators support role/name, label, visible text, placeholder, and explicit CSS. Actions support click, fill, press, select, check, uncheck, and navigate. Conditions support URL, visible/hidden/enabled/disabled, text present/absent, and network idle. Arbitrary JavaScript is not accepted.

```bash
node dist/cli.js run \
  --url http://127.0.0.1:4173 \
  --scenario fixtures/speaking-site/scenarios/blackbox-two-turn.json \
  --artifacts .artifacts/example
```

See [CLI and MCP usage](docs/cli-and-mcp.md). The fixture is an ordinary two-question app using `<audio>`, native `getUserMedia`, `MediaRecorder`, and POST uploads. It contains no harness symbol, binding, selector contract, test IDs, or downloadable recording endpoint.

## Evidence, security, and cleanup

Every lifecycle, observation, action, condition, rendered-output clip, and microphone playback receives a monotonically ordered generic event. WAV clips, screenshots, and reports are immutable SHA-256-addressed files with private `0700` directories and `0600` files. Reports say only what was rendered, played, or observed; they do not infer questions, answers, submissions, or correctness.

Each session creates unique output and microphone sinks. Only the Chromium child receives `PULSE_SINK` and `PULSE_SOURCE`; the parent environment and server defaults are untouched. Subprocesses use argument arrays. Success, failure, disconnect, `SIGINT`, and `SIGTERM` close Chromium/capture processes, delete raw spools, and unload exactly the owned module IDs.

## Controlled-site migration

The former cooperative driver is compatibility-only. Import it from `browser-audio-bridge/controlled-site` or pass `--mode controlled`. It is never selected as a fallback and its protocol is not required by black-box mode. See [controlled-site-v1.md](docs/controlled-site-v1.md).

## Verification

```bash
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
node dist/cli.js doctor --json --loopback
pnpm test:e2e
pnpm test:e2e:controlled-regressions
pnpm pack --dry-run
```

Troubleshooting: doctor names the failed check. Install Pulse client utilities if `pactl`/`parec`/`paplay` is missing; start the user Pulse server if `pactl info` fails; install Playwright Chromium if launch fails; and install FFmpeg with the codecs needed to normalize target recordings.
