import { SAMPLE_RATE, toneWav } from "../../src/audio/wav.js";
import { requestBody, serve } from "./http.js";
import { loadSpeech } from "./speech.js";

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
const silenceTimeout = { '/speech/before': 500, '/speech/after': 1750 }[location.pathname];
const recordingKey = silenceTimeout ? location.pathname.split('/').at(-1) : undefined;
let turn = 0;
let microphone, recorder, chunks;
let audioClock, analyser, silenceWatch;

// WebRTC adapters can wrap getUserMedia before the page opens its microphone.
const requestMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
navigator.mediaDevices.getUserMedia = (constraints) => requestMedia(constraints);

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
  if (silenceTimeout) {
    audioClock = new AudioContext({sinkId: {type: 'none'}});
    analyser = audioClock.createAnalyser();
    audioClock.createMediaStreamSource(microphone).connect(analyser);
    // Pull the analyser without playing the microphone into the captured tab.
    const muted = audioClock.createGain();
    muted.gain.value = 0;
    analyser.connect(muted).connect(audioClock.destination);
    await audioClock.resume();
  }
  record.disabled = false;
  status.textContent = 'Microphone connected';
});

onClick(listen, async () => {
  speaker.src = silenceTimeout ? '/speech/prompt.wav' : '/prompt/' + turn;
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

function watchForSilence() {
  const samples = new Float32Array(analyser.fftSize);
  let lastSpeechAt;
  silenceWatch = setInterval(() => {
    analyser.getFloatTimeDomainData(samples);
    const rms = Math.sqrt(samples.reduce((energy, x) => energy + x * x, 0) / samples.length);
    const now = audioClock.currentTime * 1000;
    if (rms >= 0.01) lastSpeechAt = now;
    else if (lastSpeechAt !== undefined && now - lastSpeechAt >= silenceTimeout) {
      saveRecording('silence').catch((error) => {
        status.textContent = 'Fixture error: ' + error.message;
        console.error(error);
      });
    }
  }, 25);
}

async function saveRecording(reason) {
  clearInterval(silenceWatch);
  const track = microphone.getAudioTracks()[0];
  const slot = recordingKey ?? turn;
  record.disabled = true;
  const stopped = new Promise((resolve) =>
    recorder.addEventListener('stop', resolve, {once: true}));
  recorder.stop();
  await stopped;
  const saved = await fetch('/upload/' + slot, {
    method: 'POST',
    headers: {'X-Microphone-Track': track.id, 'X-Stop-Reason': reason},
    body: new Blob(chunks, {type: recorder.mimeType}),
  });
  if (!saved.ok) throw new Error('could not upload recording');
  await verifyUpload(slot);
  turn++;
  record.textContent = 'Record';
  record.disabled = listen.disabled = Boolean(recordingKey) || turn === 2;
  status.textContent = 'Saved recording ' + turn;
}

onClick(record, async () => {
  const track = microphone.getAudioTracks()[0];
  if (track.readyState !== 'live') throw new Error('microphone stream ended');
  if (recorder.state === 'recording') return saveRecording('manual');
  chunks = [];
  const started = new Promise((resolve) =>
    recorder.addEventListener('start', resolve, {once: true}));
  recorder.start();
  await started;
  record.textContent = 'Stop';
  status.textContent = 'Recorder active';
  if (silenceTimeout) watchForSilence();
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
  const speech = await loadSpeech();
  const uploads = new Map<
    string,
    { bytes: Buffer; trackId: string; contentType: string; stopReason: string }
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
          stopReason: String(request.headers["x-stop-reason"]),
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
    } else if (path === "/speech/prompt.wav") {
      response
        .writeHead(200, { "Content-Type": "audio/wav" })
        .end(speech.prompt);
    } else if (path === "/noise-playing" && request.method === "POST") {
      noisePlaying = true;
      response.writeHead(204).end();
    } else if (path === "/noise.wav") {
      response.writeHead(200, { "Content-Type": "audio/wav" }).end(noise);
    } else if (
      ["/", "/speech/before", "/speech/after", "/noise"].includes(path)
    ) {
      response
        .writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
        .end(path === "/noise" ? noisePage : app);
    } else if (path === "/favicon.ico") {
      response.writeHead(204).end();
    } else {
      response.writeHead(404).end();
    }
  });
  return {
    ...server,
    uploads,
    decoded,
    speech,
    isNoisePlaying: () => noisePlaying,
  };
}
