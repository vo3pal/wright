/**
 * What dictation asks of the desktop side: the speech model's files, and text
 * for a piece of sound. In the desktop app that is `voice.rs`; in a browser
 * preview it is a stand-in, steered by `&voice=` in the address.
 *
 * Failures are `{ code, message }`; `backendProblem` in voiceModel.ts reads them.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isTauriRuntime } from "@/lib/tauri";
import { CHUNK_S, CHUNK_SAMPLES, SAMPLE_RATE } from "./voiceModel";
import { startMicrophone, type StartCapture } from "./voiceCapture";

export interface VoiceModelInfo {
  /** Every file is on disk, whole and checked. */
  ready: boolean;
  downloading: boolean;
  receivedBytes: number;
  totalBytes: number;
}

export interface VoiceBackend {
  status: () => Promise<VoiceModelInfo>;
  /** Resolves once the model is on disk and checked; rejects with code `cancelled` when stopped. */
  download: (onProgress: (receivedBytes: number, totalBytes: number) => void) => Promise<void>;
  cancelDownload: () => Promise<void>;
  /** Start loading the model, so it is in memory when the first piece arrives. */
  warm: () => void;
  /** 16 kHz mono 16-bit samples in, text out. One piece is 30 s at most. */
  transcribe: (pcm: Int16Array) => Promise<string>;
  removeModel: () => Promise<void>;
  openSettings: (page: "microphone" | "sound") => Promise<void>;
  capture: StartCapture;
}

const desktop: VoiceBackend = {
  status: () => invoke<VoiceModelInfo>("voice_status"),
  download: async (onProgress) => {
    const stop = await listen<{ receivedBytes: number; totalBytes: number }>("voice-download", (event) =>
      onProgress(event.payload.receivedBytes, event.payload.totalBytes));
    try {
      await invoke("voice_download");
    } finally {
      stop();
    }
  },
  cancelDownload: () => invoke("voice_cancel_download"),
  warm: () => { void invoke("voice_warm").catch(() => {}); },
  // The samples travel as the request's raw body, not as a JSON array of numbers.
  transcribe: (pcm) => invoke<string>("voice_transcribe", new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)),
  removeModel: () => invoke("voice_remove_model"),
  openSettings: (page) => invoke("voice_open_settings", { page }),
  capture: startMicrophone,
};

const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/** Sound shaped like speech: phrases of about 2.4 s with pauses between, or nothing at all. */
function pretendMicrophone(silent: boolean): StartCapture {
  return async (onChunk) => {
    await wait(220);
    let time = 0;
    const timer = window.setInterval(() => {
      const chunk = new Float32Array(CHUNK_SAMPLES);
      const speaking = time % 3.1 < 2.4;
      const syllable = Math.abs(Math.sin(time * 11.6)) * (0.35 + 0.65 * Math.abs(Math.sin(time * 2.9 + 1)));
      const loudness = silent ? 0 : speaking ? 0.006 + 0.3 * syllable ** 2 * (0.5 + 0.5 * Math.random()) : 0.0008;
      for (let i = 0; i < chunk.length; i += 1) chunk[i] = (Math.random() * 2 - 1) * loudness;
      time += CHUNK_S;
      onChunk(chunk);
    }, CHUNK_S * 1000);
    return { stop: () => window.clearInterval(timer) };
  };
}

const refuse = (name: string): StartCapture => async () => {
  await wait(150);
  throw new DOMException("The preview was asked to fail this way.", name);
};

const PRETEND_SPEECH = [
  "Make the shop button bigger and move it to the top right corner of the screen.",
  "Add a leaderboard that shows each player's coins and wins.",
  "When a player touches the gold part, give them 10 coins and play a sound.",
  "Then start a playtest and check the output for errors.",
];
const PRETEND_BYTES = 164_689_974;

/**
 * The preview's stand-in. `&voice=` picks what it pretends: `missing` (the model
 * is not downloaded yet), `slow` (each piece takes 4 s), `denied`, `nomic`,
 * `busy`, `silent`, `fail` (downloads and transcription fail), or `mic` (the
 * real microphone, answered with how much was heard).
 */
function preview(flag: string | null): VoiceBackend {
  let ready = flag !== "missing";
  let downloading = false;
  let received = 0;
  let stopDownload: (() => void) | null = null;
  let spoken = 0;
  return {
    status: async () => ({ ready, downloading, receivedBytes: ready ? PRETEND_BYTES : received, totalBytes: PRETEND_BYTES }),
    download: (onProgress) => new Promise<void>((resolve, reject) => {
      downloading = true;
      const timer = window.setInterval(() => {
        received = Math.min(PRETEND_BYTES, received + PRETEND_BYTES / 120);
        onProgress(received, PRETEND_BYTES);
        if (flag === "fail" && received > PRETEND_BYTES * 0.4) end({ code: "network", message: "The server stopped answering. What was downloaded is kept." });
        else if (received >= PRETEND_BYTES) { ready = true; end(null); }
      }, 50);
      const end = (failure: { code: string; message: string } | null) => {
        window.clearInterval(timer);
        downloading = false;
        stopDownload = null;
        if (failure) reject(failure); else resolve();
      };
      stopDownload = () => end({ code: "cancelled", message: "The download was stopped." });
    }),
    cancelDownload: async () => stopDownload?.(),
    warm: () => {},
    transcribe: async (pcm) => {
      await wait(flag === "slow" ? 4000 : 350);
      if (flag === "fail") throw { code: "model_broken", message: "encoder.ort could not be read." };
      if (flag === "mic") return `Heard ${(pcm.length / SAMPLE_RATE).toFixed(1)} seconds.`;
      return PRETEND_SPEECH[spoken++ % PRETEND_SPEECH.length]!;
    },
    removeModel: async () => { ready = false; received = 0; },
    openSettings: async (page) => console.info(`[wright] the desktop app would open the Windows ${page} settings`),
    capture: flag === "mic" ? startMicrophone
      : flag === "denied" ? refuse("NotAllowedError")
      : flag === "nomic" ? refuse("NotFoundError")
      : flag === "busy" ? refuse("NotReadableError")
      : pretendMicrophone(flag === "silent"),
  };
}

export const voiceBackend: VoiceBackend = isTauriRuntime()
  ? desktop
  : preview(typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("voice"));
