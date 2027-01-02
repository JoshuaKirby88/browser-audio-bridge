import { errors } from "../domain.js";
import type { ArtifactStore } from "../artifacts/store.js";
import type { BrowserMicrophone } from "./browser/virtual-microphone.js";
import type { AudioTimeline } from "./output-capture/timeline.js";
import type { MicrophoneInput } from "./types.js";
import type { PlaybackReceipt } from "./session.js";
import { LiveAudio } from "./live.js";

type Playback = (
  input: MicrophoneInput,
  signal: AbortSignal,
  started: () => void,
) => Promise<PlaybackReceipt>;

export class AudioConnection {
  private readonly live?: LiveAudio;
  private playback:
    { cancel: AbortController; done: Promise<void> } | undefined;
  private lastPlayback: {
    state: string;
    message?: string;
    durationMs?: number;
  } = { state: "idle" };

  constructor(
    private readonly timeline: AudioTimeline | undefined,
    private readonly store: ArtifactStore,
    private readonly playFile: Playback | undefined,
    stream: BrowserMicrophone["stream"] | undefined,
    live: boolean,
  ) {
    if (live)
      this.live = new LiveAudio(
        timeline,
        stream
          ? async () => {
              if (this.playback)
                throw errors.microphoneBusy("file playback in progress");
              return stream();
            }
          : undefined,
      );
  }

  async ready() {
    return {
      sessionId: this.store.sessionId,
      listening: !!this.timeline,
      microphone: !!this.playFile,
      ...(this.live ? { live: await this.live.ready() } : {}),
    };
  }

  private output() {
    if (!this.timeline)
      throw errors.invalid("tab listening is disabled for this connection");
    return this.timeline;
  }

  status(options: Parameters<AudioTimeline["status"]>[0]) {
    return {
      ...(this.timeline ? this.timeline.status(options) : { listening: false }),
      microphone: !this.playFile
        ? { state: "disabled" }
        : this.live?.playing
          ? { state: "streaming" }
          : this.lastPlayback,
      ...(this.live ? { liveConnected: this.live.connected } : {}),
    };
  }

  async listen(
    options: Parameters<AudioTimeline["listen"]>[0],
    inline: boolean,
    signal?: AbortSignal,
  ) {
    const { wav, ...range } = await this.output().listen(options, signal);
    if (inline && range.durationMs > 10_000)
      throw errors.invalid(
        "inline audio is limited to 10 seconds. Request a shorter range or a WAV path.",
      );
    const artifact = await this.store.putAudio(wav, undefined, {
      role: "listen",
      ...range,
    });
    return {
      ...range,
      path: artifact.path,
      artifactId: artifact.id,
      ...(inline ? { audio: wav.toString("base64") } : {}),
    };
  }

  startRecording() {
    return this.output().startRecording(this.store.sessionDir);
  }
  stopRecording() {
    return this.output().stopRecording();
  }

  async play(input: MicrophoneInput, wait: boolean, signal?: AbortSignal) {
    if (!this.playFile)
      throw errors.invalid("microphone access is disabled for this connection");
    if (this.playback || this.live?.playing)
      throw errors.microphoneBusy("stop the current microphone audio first");
    const cancel = new AbortController();
    const combined = signal
      ? AbortSignal.any([cancel.signal, signal])
      : cancel.signal;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    this.lastPlayback = { state: "preparing" };
    const result = this.playFile(input, combined, () => {
      this.lastPlayback = { state: "playing" };
      started();
    })
      .then(({ durationMs }) => {
        this.lastPlayback = { state: "finished", durationMs };
        return this.lastPlayback;
      })
      .catch((cause: unknown) => {
        this.lastPlayback = combined.aborted
          ? { state: "stopped" }
          : { state: "failed", message: String(cause) };
        throw cause;
      })
      .finally(() => {
        this.playback = undefined;
      });
    this.playback = {
      cancel,
      done: result.then(
        () => {},
        () => {},
      ),
    };
    if (wait) return result;
    return Promise.race([result, ready.then(() => this.lastPlayback)]);
  }

  async stop() {
    const current = this.playback;
    current?.cancel.abort();
    await Promise.all([current?.done, this.live?.stop()]);
    return { state: "stopped" };
  }

  async finalizeRecording() {
    if (this.timeline?.isRecording) return this.timeline.stopRecording();
  }

  async close() {
    this.playback?.cancel.abort();
    await this.live?.close();
  }
}
