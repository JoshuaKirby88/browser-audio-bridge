export const samplesPerPacket = 960;
export const packetLimit = 200;

// The same bounded 20 ms packets feed both extension and shared-tab capture.
export const tabPcmWorklet = `
class TabPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.available = ${packetLimit};
    this.packet = new DataView(new ArrayBuffer(${samplesPerPacket * 2}));
    this.index = 0;
    this.port.onmessage = ({ data }) => { this.available += data; };
  }

  process(inputs, outputs) {
    if (!this.packet) return false;
    const channel = inputs[0][0];
    for (let i = 0; i < outputs[0][0].length; i++) {
      const value = Math.max(-1, Math.min(1, channel?.[i] ?? 0));
      this.packet.setInt16(this.index * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
      this.index++;
      if (this.index < ${samplesPerPacket}) continue;
      if (this.available === 0) {
        this.port.postMessage("overflow");
        this.packet = null;
        return false;
      }
      this.available--;
      this.port.postMessage(this.packet.buffer, [this.packet.buffer]);
      this.packet = new DataView(new ArrayBuffer(${samplesPerPacket * 2}));
      this.index = 0;
    }
    return true;
  }
}

registerProcessor("tab-pcm", TabPcm);
`;
