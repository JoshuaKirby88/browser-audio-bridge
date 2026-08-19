# Controlled-site protocol v1

> Compatibility adapter only. The default black-box runtime does not import, install, or use this protocol. Select it explicitly with `--mode controlled` or the `browser-audio-bridge/controlled-site` export.

The harness installs `window.__SPEAKING_TEST_DRIVER__` with `browserContext.addInitScript()` before application JavaScript. The property is frozen and non-writable:

```ts
interface SpeakingTestDriverV1 {
  readonly protocolVersion: 1;
  declareQuestion(input: {
    protocolVersion: 1;
    turnId: string;
    questionId: string;
    sourceUrl: string;
  }): Promise<void>;
  recordQuestionPlayback(input: {
    protocolVersion: 1;
    turnId: string;
    questionId: string;
    phase: "started" | "ended" | "error";
  }): Promise<void>;
  recordSubmission(input: {
    protocolVersion: 1;
    turnId: string;
    questionId: string;
    status: string;
    uploadUrl: string;
  }): Promise<void>;
}
```

Declare before assigning the audio element source. Report the element's real `play`/`ended`/`error` lifecycle. `declareQuestion` plus an HTTP `audio/*` response proves source receipt; only `recordQuestionPlayback({ phase: "ended" })` proves playback completion. The harness rejects wrong versions, malformed payloads, duplicates, and cross-turn identifiers.

The init script wraps `navigator.mediaDevices.getUserMedia`. It intercepts only constraints with audio enabled and video absent or false. Video and unsupported shapes pass to the original implementation. For an intercepted call it consumes one current-turn WAV, creates a new `AudioContext`, `AudioBufferSourceNode`, `MediaStreamAudioDestinationNode`, stream, and track, and resolves the promise before a 250 ms preroll. It stops resources after a 250 ms postroll. A queued answer cannot be reused.

The application must use its ordinary recording path. The fixture in `fixtures/speaking-site` demonstrates the integration: an audio element plays two distinct question WAVs; a record button calls audio-only `getUserMedia`; `MediaRecorder` creates a Blob; `fetch` uploads it; the server returns a correlated artifact URL; and the UI renders the result. There is no test-only upload route in the page.

For echo-processing-sensitive tests, request `echoCancellation: false`, `noiseSuppression: false`, and `autoGainControl: false`. Production builds should only call the driver when it exists; do not ship test identifiers or uploaded-artifact endpoints into an unrelated production trust boundary.
