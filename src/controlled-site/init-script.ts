export const CONTROLLED_SITE_INIT_SCRIPT = `(() => {
  const PROTOCOL = 1;
  let activeTurn = null;
  const fail = (message) => Promise.reject(new Error(message));
  const validate = (input) => {
    if (!input || input.protocolVersion !== PROTOCOL) throw new Error("ProtocolVersionError: expected protocolVersion 1");
    if (typeof input.turnId !== "string" || typeof input.questionId !== "string") throw new Error("ProtocolViolationError: malformed bridge payload");
  };
  const driver = Object.freeze({
    protocolVersion: PROTOCOL,
    declareQuestion: async (input) => { validate(input); activeTurn = input.turnId; await window.__babDeclare(input); },
    recordQuestionPlayback: async (input) => { validate(input); await window.__babPlayback(input); },
    recordSubmission: async (input) => { validate(input); await window.__babSubmission(input); }
  });
  Object.defineProperty(window, "__SPEAKING_TEST_DRIVER__", { value: driver, writable: false, configurable: false });
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    const audio = constraints && constraints.audio;
    const video = constraints && constraints.video;
    if (!audio || (video !== undefined && video !== false)) return original(constraints);
    if (!activeTurn) return fail("ProtocolViolationError: microphone requested before a declared turn");
    const pulled = await window.__babPull(activeTurn);
    if (!pulled || pulled.turnId !== activeTurn) return fail("TurnCorrelationError: microphone answer correlation mismatch");
    const binary = atob(pulled.base64); const bytes = new Uint8Array(binary.length); for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
    const context = new AudioContext({ sampleRate: 48000 });
    const decoded = await context.decodeAudioData(bytes.buffer.slice(0));
    const source = context.createBufferSource(); source.buffer = decoded;
    const destination = context.createMediaStreamDestination(); source.connect(destination);
    const stream = destination.stream; const track = stream.getAudioTracks()[0];
    const streamId = stream.id, trackId = track.id;
    source.onended = () => setTimeout(async () => { track.stop(); track.dispatchEvent(new Event("ended")); await context.close(); await window.__babMicEvent({ protocolVersion: 1, turnId: pulled.turnId, phase: "ended", streamId, trackId }); }, 250);
    const when = context.currentTime + 0.25;
    source.start(when);
    setTimeout(() => window.__babMicEvent({ protocolVersion: 1, turnId: pulled.turnId, phase: "started", streamId, trackId }), 250);
    return stream;
  };
  window.__BAB_INIT_INSTALLED__ = true;
})();`;
