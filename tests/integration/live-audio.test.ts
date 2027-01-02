import { once } from "node:events";
import { WebSocket } from "ws";
import { expect, it, vi } from "vitest";
import { PcmOutputRecorder } from "../../src/blackbox/output-capture/capture.js";
import { LiveAudio } from "../../src/blackbox/live.js";

it("keeps live output session-local and rejects writes on a listen-only connection", async () => {
  const recorder = new PcmOutputRecorder(() => {});
  const live = new LiveAudio(recorder.timeline, undefined);
  try {
    const { url, protocol } = await live.ready();
    const unauthorized = new WebSocket(url);
    const [error] = await once(unauthorized, "error");
    expect(error.message).toContain("401");
    const socket = new WebSocket(url, protocol);
    await once(socket, "open");
    const packet = once(socket, "message");
    recorder.append(Buffer.alloc(1920, 12));
    expect((await packet)[0]).toEqual(Buffer.alloc(1920, 12));
    const closed = once(socket, "close");
    socket.send(Buffer.alloc(1920));
    expect((await closed)[0]).toBe(1008);
  } finally {
    await live.close();
    await recorder.close();
  }
});

it("cancels queued input even if the microphone is still opening", async () => {
  let resolve!: () => void;
  const opening = new Promise<void>((ready) => {
    resolve = ready;
  });
  const input = {
    write: vi.fn(async () => {}),
    drain: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  const open = vi.fn(async () => {
    await opening;
    return input;
  });
  const live = new LiveAudio(undefined, open);
  try {
    const { url, protocol } = await live.ready();
    const peer = new WebSocket(url, protocol);
    await once(peer, "open");
    peer.send(Buffer.alloc(1920));
    peer.send(Buffer.alloc(1920));
    await vi.waitFor(() => expect(open).toHaveBeenCalledOnce());
    const stop = live.stop();
    resolve();
    await stop;
    await vi.waitFor(() => expect(live.playing).toBe(false));
    expect(input.close).toHaveBeenCalledOnce();
    expect(input.write).not.toHaveBeenCalled();
    const response = once(peer, "message");
    peer.send(Buffer.alloc(1920));
    peer.send("drain");
    expect((await response)[0].toString()).toBe("drained");
    expect(input.write).toHaveBeenCalledOnce();
  } finally {
    resolve();
    await live.close();
  }
});
