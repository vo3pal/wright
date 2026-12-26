// Runs on the audio thread. Collects the microphone into 50 ms chunks of mono
// samples and hands each to the page. The context runs at 16 kHz, so nothing
// is resampled here. Kept as plain JavaScript: it is loaded by address, never bundled.
const CHUNK = 800;

class WrightRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunk = new Float32Array(CHUNK);
    this.filled = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;
    const frames = channels[0].length;
    for (let i = 0; i < frames; i += 1) {
      let sample = 0;
      for (let c = 0; c < channels.length; c += 1) sample += channels[c][i];
      this.chunk[this.filled] = sample / channels.length;
      this.filled += 1;
      if (this.filled === CHUNK) {
        this.port.postMessage(this.chunk, [this.chunk.buffer]);
        this.chunk = new Float32Array(CHUNK);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor("wright-recorder", WrightRecorder);
