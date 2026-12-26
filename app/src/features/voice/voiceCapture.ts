/**
 * The microphone, as 50 ms chunks of 16 kHz mono samples. The stream is opened
 * when dictation starts and closed when it ends, so Windows shows its
 * microphone indicator only while Wright is listening.
 */
import { SAMPLE_RATE } from "./voiceModel";

// The worklet must be a file of its own: the app's content policy refuses the
// data: address Vite would otherwise inline a file this small as.
const worklet = Object.values(import.meta.glob<string>("./recorder.worklet.js", { eager: true, query: "?url&no-inline", import: "default" }))[0]!;

export interface Capture {
  stop: () => void;
}

export type StartCapture = (onChunk: (chunk: Float32Array) => void, onEnded: () => void) => Promise<Capture>;

export const startMicrophone: StartCapture = async (onChunk, onEnded) => {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === "undefined") {
    throw Object.assign(new Error("This window cannot record audio."), { name: "NotSupportedError" });
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true },
  });
  let context: AudioContext | null = null;
  const release = () => {
    for (const track of stream.getTracks()) track.stop();
    void context?.close().catch(() => {});
  };
  try {
    context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: "interactive" });
    if (context.sampleRate !== SAMPLE_RATE) throw Object.assign(new Error("This window cannot record at 16 kHz."), { name: "NotSupportedError" });
    await context.audioWorklet.addModule(worklet);
    const source = context.createMediaStreamSource(stream);
    const recorder = new AudioWorkletNode(context, "wright-recorder", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
    recorder.port.onmessage = (event: MessageEvent<Float32Array>) => onChunk(event.data);
    // The graph only runs nodes that lead to the output; this lead is silent.
    const mute = context.createGain();
    mute.gain.value = 0;
    source.connect(recorder).connect(mute).connect(context.destination);
    // Not awaited: where the page may not start audio yet this never settles, and the recording must not hang on it.
    if (context.state === "suspended") void context.resume().catch(() => {});
    // Unplugging the microphone ends the recording with what was said so far.
    for (const track of stream.getAudioTracks()) track.addEventListener("ended", onEnded, { once: true });
    return {
      stop: () => {
        recorder.port.onmessage = null;
        for (const track of stream.getAudioTracks()) track.removeEventListener("ended", onEnded);
        release();
      },
    };
  } catch (error) {
    release();
    throw error;
  }
};
