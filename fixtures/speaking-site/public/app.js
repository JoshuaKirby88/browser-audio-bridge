const driver = window.__SPEAKING_TEST_DRIVER__;
if (!driver || driver.protocolVersion !== 1)
  throw new Error("Speaking Test Driver v1 is required");
const audio = document.querySelector("#question"),
  status = document.querySelector("#status"),
  button = document.querySelector("#record"),
  results = document.querySelector("#results");
let turn = 1,
  current;
async function question() {
  if (turn > 2) {
    status.textContent = "Complete";
    return;
  }
  const turnId = `turn-${turn}`,
    questionId = `question-${turn}`,
    sourceUrl = `/public/question-${turn}.wav`,
    declaredSourceUrl = new window.URLSearchParams(window.location.search).has(
      "mismatchedSource",
    )
      ? "/public/decoy.wav"
      : sourceUrl;
  current = { turnId, questionId, sourceUrl };
  await driver.declareQuestion({
    protocolVersion: 1,
    turnId,
    questionId,
    sourceUrl: declaredSourceUrl,
  });
  audio.src = sourceUrl;
  audio.onplay = () =>
    driver.recordQuestionPlayback({
      protocolVersion: 1,
      turnId,
      questionId,
      phase: "started",
    });
  audio.onended = () =>
    driver.recordQuestionPlayback({
      protocolVersion: 1,
      turnId,
      questionId,
      phase: "ended",
    });
  audio.onerror = () =>
    driver.recordQuestionPlayback({
      protocolVersion: 1,
      turnId,
      questionId,
      phase: "error",
    });
  status.textContent = `Playing question ${turn}`;
  await audio.play();
  status.textContent = `Question ${turn} ready`;
}
button.addEventListener("click", async () => {
  button.disabled = true;
  status.textContent = "Recording";
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
    video: false,
  });
  const recorder = new MediaRecorder(stream);
  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  const stopped = new Promise((resolve) => (recorder.onstop = resolve));
  recorder.start();
  const track = stream.getAudioTracks()[0];
  await new Promise((resolve) =>
    track.addEventListener("ended", resolve, { once: true }),
  );
  recorder.stop();
  await stopped;
  const blob = new Blob(chunks, { type: recorder.mimeType });
  const response = await fetch(`/upload/${current.turnId}`, {
    method: "POST",
    headers: { "content-type": blob.type },
    body: blob,
  });
  const uploaded = await response.json();
  const li = document.createElement("li");
  li.textContent = `${current.turnId}: uploaded ${uploaded.bytes} bytes`;
  results.append(li);
  await driver.recordSubmission({
    protocolVersion: 1,
    turnId: current.turnId,
    questionId: current.questionId,
    status: "accepted",
    uploadUrl: uploaded.url,
  });
  turn++;
  button.disabled = false;
  await question();
});
await question();
