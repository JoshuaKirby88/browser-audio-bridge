const audio = document.querySelector("audio");
const status = document.querySelector("[aria-live]");
const [button, replay] = document.querySelectorAll("button");
const results = document.querySelector("ol");
let questionNumber = 1;
let recorder;
let stream;
let chunks = [];

async function presentQuestion() {
  if (questionNumber > 2) {
    status.textContent = "Test complete";
    button.hidden = true;
    replay.hidden = true;
    return;
  }
  await playQuestion();
}

async function playQuestion() {
  status.textContent = `Playing prompt ${questionNumber}`;
  audio.src = `/public/question-${questionNumber}.wav`;
  await audio.play();
  await new Promise((resolve) =>
    audio.addEventListener("ended", resolve, { once: true }),
  );
  status.textContent = `Prompt ${questionNumber} ready`;
}

replay.addEventListener("click", playQuestion);

button.addEventListener("click", async () => {
  if (!recorder || recorder.state === "inactive") {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: true,
      video: false,
    });
    recorder = new MediaRecorder(stream);
    chunks = [];
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size) chunks.push(event.data);
    });
    recorder.start();
    button.textContent = "Stop recording";
    status.textContent = "Recording answer";
    return;
  }
  const stopped = new Promise((resolve) =>
    recorder.addEventListener("stop", resolve, { once: true }),
  );
  recorder.stop();
  await stopped;
  stream.getTracks().forEach((track) => track.stop());
  status.textContent = "Uploading answer";
  button.disabled = true;
  const blob = new Blob(chunks, { type: recorder.mimeType });
  const response = await fetch(`/upload/answer-${questionNumber}`, {
    method: "POST",
    headers: { "content-type": blob.type },
    body: blob,
  });
  const uploaded = await response.json();
  const item = document.createElement("li");
  item.textContent = `Answer ${questionNumber} saved (${uploaded.bytes} bytes)`;
  results.append(item);
  status.textContent = `Answer ${questionNumber} saved`;
  questionNumber += 1;
  button.textContent = "Start recording";
  button.disabled = false;
  await presentQuestion();
});

await presentQuestion();
