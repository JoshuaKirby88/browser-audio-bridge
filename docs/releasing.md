# Releasing Browser Audio Bridge

The same version appears in `package.json`, `server.json`, the README install command, and the MCP server handshake. Update the install examples when bumping the package version.

1. Run `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:e2e`, and `pnpm test:e2e:controlled-regressions` on Linux. The test suite exercises native Chromium and depends on a working PulseAudio-compatible user session.
2. Optionally run `BAB_SPEECH_PROVIDER=openrouter node scripts/smoke-hosted-speech.mjs --live` with a provider key in the environment. This makes one billable synthesis request and one transcription request with a synthetic phrase.
3. Build and inspect the npm package with `pnpm build` and `npm pack --dry-run`. Publish the tested tarball to npm using an authorized account.
4. Submit `server.json` with the official [MCP Registry publisher](https://modelcontextprotocol.io/registry/quickstart) once the npm package resolves publicly. The registry validates the namespace and the `mcpName` in the published package.
5. Tag the tested commit and attach the versioned tarball to the GitHub release.

The GitHub workflow runs checks on PRs and pushes. Set up [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/) with the package owner before adding automated npm releases.
