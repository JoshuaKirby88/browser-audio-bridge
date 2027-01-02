import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import type { AudioTimeline } from "./output-capture/timeline.js";
import type { BrowserMicrophone } from "./browser/virtual-microphone.js";
import { errors } from "../domain.js";

type Input = Awaited<ReturnType<BrowserMicrophone["stream"]>>;
const bytesPerSecond = 48_000 * 2;

// One local, non-browser peer per session. Keep the capability out of the URL.
export class LiveAudio {
  private readonly token = randomUUID();
  private readonly server: WebSocketServer;
  private peer: WebSocket | undefined;
  private input: Promise<Input> | undefined;
  private pending = 0;
  private messages = 0;
  private generation = 0;
  private writes = Promise.resolve();
  private closed = false;

  constructor(
    private readonly timeline: AudioTimeline | undefined,
    private readonly openInput: (() => Promise<Input>) | undefined,
  ) {
    this.server = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      maxPayload: bytesPerSecond,
      perMessageDeflate: false,
      verifyClient: ({ req }: { req: IncomingMessage }) =>
        !this.closed &&
        !this.peer &&
        !req.headers.origin &&
        req.headers["sec-websocket-protocol"] === this.token,
    });
    this.server.on("connection", (peer) => {
      try {
        this.attach(peer);
      } catch {
        this.peer = undefined;
        peer.terminate();
      }
    });
  }

  get playing() {
    return !!this.input || this.pending > 0;
  }
  get connected() {
    return !!this.peer;
  }

  async ready() {
    if (!this.server.address()) await once(this.server, "listening");
    const address = this.server.address();
    if (!address || typeof address === "string" || this.closed)
      throw errors.closed();
    return {
      url: "ws://127.0.0.1:" + address.port,
      protocol: this.token,
      encoding: "pcm_s16le",
      sampleRate: 48000,
      channels: 1,
    };
  }

  private attach(peer: WebSocket) {
    if (this.closed || this.peer) return peer.terminate();
    this.peer = peer;
    peer.on("error", () => peer.terminate());
    const unsubscribe = this.timeline?.subscribe((pcm) => {
      if (peer.readyState !== WebSocket.OPEN) return;
      if (peer.bufferedAmount > bytesPerSecond * 2) {
        peer.close(1013, "Tab audio consumer fell behind");
        return;
      }
      peer.send(pcm);
    });
    peer.once("close", () => {
      unsubscribe?.();
      this.peer = undefined;
      void this.stop().catch(() => {});
    });
    peer.on("message", (data, binary) => {
      if (this.closed || peer.readyState !== WebSocket.OPEN) return;
      if (!binary && data.toString() === "stop") {
        void this.stop().then(
          () => peer.send("stopped"),
          () => peer.close(1011, "Stop failed"),
        );
        return;
      }
      const drain = !binary && data.toString() === "drain";
      if (
        !this.openInput ||
        !Buffer.isBuffer(data) ||
        (!drain && (!binary || !data.length || data.length % 2))
      ) {
        peer.close(1008, "Expected authorized PCM16 input, drain or stop");
        return;
      }
      // Bound outstanding writes even when the browser is stalled.
      if (
        this.messages >= 256 ||
        this.pending + data.length > bytesPerSecond * 2
      ) {
        peer.close(1008, "Microphone producer exceeded queue capacity");
        return;
      }
      const generation = this.generation;
      this.pending += data.length;
      this.messages++;
      this.writes = this.writes
        .then(async () => {
          if (
            generation !== this.generation ||
            peer.readyState !== WebSocket.OPEN
          )
            return;
          if (drain) {
            const input = await this.input;
            await input?.drain();
            if (generation !== this.generation) return;
            this.input = undefined;
            await input?.close();
            peer.send("drained");
          } else {
            this.input ??= this.openInput!();
            const input = await this.input;
            if (generation === this.generation) await input.write(data);
          }
        })
        .catch(async () => {
          if (generation !== this.generation) return;
          peer.close(1011, "Check the site's microphone and input queue");
          await this.stop().catch(() => {});
        })
        .finally(() => {
          this.pending -= data.length;
          this.messages--;
        });
    });
  }

  async stop() {
    this.generation++;
    const input = this.input;
    this.input = undefined;
    const active = await input?.catch(() => undefined);
    await active?.close();
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.peer?.terminate();
    this.server.close();
    await this.stop();
    await this.writes;
  }
}
