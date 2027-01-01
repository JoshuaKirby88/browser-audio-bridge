import { SAMPLE_RATE, toneWav } from "../../src/audio/wav.js";
import { requestBody, serve } from "./http.js";

export const prompts = [
  [440, 554, 659],
  [784, 880, 988],
] as const;

const app = `<!doctype html><meta charset="utf-8"><title>Voice notes</title>
<button id="connect">Connect microphone</button>
<button id="listen">Play prompt</button>
<button id="record" disabled>Record</button>
<a href="/noise" target="_blank" rel="noopener">Open unrelated tab</a>
<p id="status" aria-live="polite">Ready</p><audio></audio>
<script type="module">
const connect = document.querySelector('#connect');
const listen = document.querySelector('#listen');
const record = document.querySelector('#record');
const status = document.querySelector('#status');
const speaker = document.querySelector('audio');
let turn = 0;
let microphone, recorder, chunks;

function onClick(button, action) {
  button.onclick = () => action().catch((error) => {
    status.textContent = 'Fixture error: ' + error.message;
    console.error(error);
  });
}

onClick(connect, async () => {
  connect.disabled = true;
  microphone = await navigator.mediaDevices.getUserMedia({audio: true});
  recorder = new MediaRecorder(microphone, {mimeType: 'audio/webm;codecs=opus'});
  recorder.ondataavailable = (event) => chunks.push(event.data);
  record.disabled = false;
  status.textContent = 'Microphone connected';
});

onClick(listen, async () => {
  speaker.src = '/prompt/' + turn;
  await speaker.play();
});

async function verifyUpload(slot) {
  // Decode bytes read back from the server that the website uploaded.
  const recording = await fetch('/upload/' + slot);
  if (!recording.ok) throw new Error('could not read uploaded recording');
  const decoder = new OfflineAudioContext(1, 1, ${SAMPLE_RATE});
  const decoded = await decoder.decodeAudioData(await recording.arrayBuffer());
  const samples = decoded.getChannelData(0);
  const pcm = new DataView(new ArrayBuffer(samples.length * 2));
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    pcm.setInt16(i * 2, Math.round(value * 32767), true);
  }
  const verification = await fetch('/decoded/' + slot, {
    method: 'POST',
    body: pcm.buffer,
  });
  if (!verification.ok) throw new Error('could not save decoded PCM');
}

onClick(record, async () => {
  const track = microphone.getAudioTracks()[0];
  if (track.readyState !== 'live') throw new Error('microphone stream ended');
  if (recorder.state === 'inactive') {
    chunks = [];
    const started = new Promise((resolve) =>
      recorder.addEventListener('start', resolve, {once: true}));
    recorder.start();
    await started;
    record.textContent = 'Stop';
    status.textContent = 'Recorder active';
    return;
  }

  record.disabled = true;
  const stopped = new Promise((resolve) =>
    recorder.addEventListener('stop', resolve, {once: true}));
  recorder.stop();
  await stopped;
  const saved = await fetch('/upload/' + turn, {
    method: 'POST',
    headers: {'X-Microphone-Track': track.id},
    body: new Blob(chunks, {type: recorder.mimeType}),
  });
  if (!saved.ok) throw new Error('could not upload recording');
  await verifyUpload(turn);
  turn++;
  record.textContent = 'Record';
  record.disabled = listen.disabled = turn === 2;
  status.textContent = 'Saved recording ' + turn;
});
</script>`;

const noisePage = `<!doctype html><meta charset="utf-8"><title>Unrelated tab</title>
<audio src="/noise.wav" loop></audio>
<script type="module">
const audio = document.querySelector('audio');
await audio.play();
await fetch('/noise-playing', {method: 'POST'});
</script>`;

export async function startPortableMcpSite() {
  const uploads = new Map<
    string,
    { bytes: Buffer; trackId: string; contentType: string }
  >();
  const decoded = new Map<string, Buffer>();
  let noisePlaying = false;
  const noise = toneWav([1603], { toneMs: 700, amplitude: 0.75 });

  const server = await serve(async (request, response) => {
    const path = request.url ?? "/";
    if (path.startsWith("/upload/")) {
      const slot = path.slice("/upload/".length);
      if (request.method === "POST") {
        const trackId = request.headers["x-microphone-track"];
        if (uploads.has(slot) || typeof trackId !== "string") {
          response.writeHead(400).end();
          return;
        }
        uploads.set(slot, {
          bytes: await requestBody(request),
          trackId,
          contentType: request.headers["content-type"] ?? "",
        });
        response.writeHead(204).end();
        return;
      }
      const upload = uploads.get(slot);
      if (upload) {
        response
          .writeHead(200, { "Content-Type": upload.contentType })
          .end(upload.bytes);
        return;
      }
      response.writeHead(404).end();
    } else if (path.startsWith("/decoded/") && request.method === "POST") {
      decoded.set(path.slice("/decoded/".length), await requestBody(request));
      response.writeHead(204).end();
    } else if (path === "/prompt/0" || path === "/prompt/1") {
      const turn = path === "/prompt/0" ? 0 : 1;
      response
        .writeHead(200, { "Content-Type": "audio/wav" })
        .end(toneWav(prompts[turn]));
    } else if (path === "/noise-playing" && request.method === "POST") {
      noisePlaying = true;
      response.writeHead(204).end();
    } else if (path === "/noise.wav") {
      response.writeHead(200, { "Content-Type": "audio/wav" }).end(noise);
    } else if (path === "/" || path === "/noise") {
      response
        .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        .end(path === "/" ? app : noisePage);
    } else if (path === "/favicon.ico") {
      response.writeHead(204).end();
    } else {
      response.writeHead(404).end();
    }
  });
  return { ...server, uploads, decoded, isNoisePlaying: () => noisePlaying };
}
