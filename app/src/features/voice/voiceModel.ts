/**
 * Dictation, the parts with no browser, React or Tauri in them: where a
 * recording is cut into pieces, how spoken words join the message, what the
 * waveform draws, and what each problem says.
 *
 * The numbers come from a run on a Ryzen 5 5600X (2026-12-13, Moonshine v2
 * Small): pieces of 12 s or less transcribe at 6.6 times real time; one 50 s
 * piece ran at 2.9 times and its text was cut off.
 */

export const SAMPLE_RATE = 16_000;
/** One chunk from the recorder: 50 ms. The waveform draws one bar per chunk. */
export const CHUNK_SAMPLES = 800;
export const CHUNK_S = CHUNK_SAMPLES / SAMPLE_RATE;
export const MAX_PIECE_S = 12;
/** A blip of 0.2 s came back as "you": shorter pieces than this are not sent. */
export const MIN_PIECE_S = 0.5;
export const MAX_RECORDING_S = 300;
/** A recording that never rises above this (about -46 dBFS) is a muted or dead microphone. */
export const SILENT_PEAK = 0.005;

/** A pause this long (0.6 s, a breath between sentences rather than a comma) ends a piece, once the piece is worth sending on its own. */
const PAUSE_CHUNKS = 12;
const MIN_CHUNKS_BEFORE_PAUSE = 80;
/** A pause only counts after this much sound louder than it. */
const MIN_LOUD_CHUNKS = 6;
/** With no pause, the cut goes to the quietest 0.2 s of the last 5 s. */
const CUT_WINDOW_CHUNKS = 4;
const CUT_SEARCH_CHUNKS = 100;
const MAX_PIECE_CHUNKS = MAX_PIECE_S / CHUNK_S;
const MIN_PIECE_CHUNKS = MIN_PIECE_S / CHUNK_S;

export function rmsOf(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i]! * samples[i]!;
  return Math.sqrt(sum / samples.length);
}

export function peakOf(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.abs(samples[i]!);
    if (value > peak) peak = value;
  }
  return peak;
}

/**
 * A chunk's loudness as a bar height from 0 to 1: -58 dB is flat, -12 dB is
 * full. Curved, so the swing between syllables shows; a straight decibel
 * scale draws speech as a block.
 */
export function barLevel(rms: number): number {
  const decibels = 20 * Math.log10(Math.max(rms, 1e-5));
  return Math.min(1, Math.max(0, (decibels + 58) / 46)) ** 1.7;
}

/** 16-bit PCM, the form the speech model's host takes. */
export function toPcm16(samples: Float32Array): Int16Array {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.max(-1, Math.min(1, samples[i]!));
    pcm[i] = Math.round(value < 0 ? value * 32768 : value * 32767);
  }
  return pcm;
}

export interface Piece {
  samples: Float32Array;
  seconds: number;
  /** It ended at a pause in the speech, not at the length limit in the middle of a phrase. */
  atPause: boolean;
}

/**
 * Cuts a recording into pieces as it arrives, so each can be transcribed while
 * the next is still being spoken. A piece ends at a pause, or at 12 s at the
 * quietest moment of its last 5 s. Silence is never sent.
 */
export class Segmenter {
  private chunks: Float32Array[] = [];
  private levels: number[] = [];
  /** The loudest sample of the whole recording. */
  peak = 0;
  private recorded = 0;

  /** How much has been recorded, in seconds. */
  get seconds(): number {
    return this.recorded / SAMPLE_RATE;
  }

  /** Add one recorder chunk; returns the pieces that ended with it. */
  push(chunk: Float32Array): Piece[] {
    this.chunks.push(chunk);
    this.levels.push(rmsOf(chunk));
    this.peak = Math.max(this.peak, peakOf(chunk));
    this.recorded += chunk.length;
    const cut = this.cutPoint();
    if (cut === null) return [];
    const piece = this.take(cut.at, cut.atPause);
    return piece ? [piece] : [];
  }

  /** What is left when the recording stops. */
  flush(): Piece | null {
    return this.take(this.chunks.length, true);
  }

  private cutPoint(): { at: number; atPause: boolean } | null {
    const count = this.levels.length;
    if (count >= MIN_CHUNKS_BEFORE_PAUSE) {
      const quiet = this.quietBelow();
      let loud = 0;
      for (const level of this.levels) if (level >= quiet) loud += 1;
      const paused = this.levels.slice(count - PAUSE_CHUNKS).every((level) => level < quiet);
      // Half of the pause stays with this piece and half opens the next.
      if (paused && loud >= MIN_LOUD_CHUNKS) return { at: count - Math.floor(PAUSE_CHUNKS / 2), atPause: true };
    }
    if (count < MAX_PIECE_CHUNKS) return null;
    let best = count - CUT_WINDOW_CHUNKS;
    let bestEnergy = Infinity;
    for (let start = Math.max(1, count - CUT_SEARCH_CHUNKS); start <= count - CUT_WINDOW_CHUNKS; start += 1) {
      let energy = 0;
      for (let i = start; i < start + CUT_WINDOW_CHUNKS; i += 1) energy += this.levels[i]!;
      if (energy < bestEnergy) { bestEnergy = energy; best = start; }
    }
    return { at: best + CUT_WINDOW_CHUNKS / 2, atPause: false };
  }

  /** Quiet is relative to the piece's own loudest moment, so a soft voice and a hot microphone both find their pauses. */
  private quietBelow(): number {
    let loudest = 0;
    for (const level of this.levels) if (level > loudest) loudest = level;
    return Math.max(0.0015, loudest * 0.15);
  }

  private take(count: number, atPause: boolean): Piece | null {
    const taken = this.chunks.splice(0, count);
    this.levels.splice(0, count);
    if (taken.length < MIN_PIECE_CHUNKS) return null;
    let length = 0;
    for (const chunk of taken) length += chunk.length;
    const samples = new Float32Array(length);
    let offset = 0;
    for (const chunk of taken) { samples.set(chunk, offset); offset += chunk.length; }
    if (peakOf(samples) < SILENT_PEAK) return null;
    return { samples, seconds: length / SAMPLE_RATE, atPause };
  }
}

function tidy(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

const SENTENCE_END = /[.!?:…]$/u;

/** "I", "I'm" and words with a capital inside ("GUI") keep their capital wherever they land. */
function lowerFirst(text: string): string {
  const first = text.split(" ", 1)[0]!;
  const keepsCapital = /^I(?:['’]\w+)?[.,!?]?$/u.test(first) || /\p{Lu}/u.test(first.slice(1));
  return keepsCapital ? text : text[0]!.toLowerCase() + text.slice(1);
}

export interface SpokenPiece {
  text: string;
  /** The piece ended at a pause in the speech (see `Piece.atPause`). */
  atPause: boolean;
}

/**
 * The pieces of one recording as one run of text. The model writes every
 * piece as a sentence of its own: a capital first, and sometimes no full
 * stop. So a piece that follows a comma, or a cut made in the middle of a
 * phrase, loses its capital; and a piece that ended at a pause with no
 * punctuation gets the full stop the model left off.
 */
export function joinPieces(pieces: readonly SpokenPiece[]): string {
  let joined = "";
  let previous: SpokenPiece | null = null;
  for (const piece of pieces) {
    let text = tidy(piece.text);
    if (!text) continue;
    if (previous) {
      const continues = /[,;–—-]$/u.test(joined) || !previous.atPause;
      if (continues) text = lowerFirst(text);
      else if (!SENTENCE_END.test(joined)) joined += ".";
      joined += " ";
    }
    joined += text;
    previous = piece;
  }
  return joined;
}

/**
 * What to put into the message for `spoken`, given the text before and after
 * the caret. Speech arrives as a sentence ("Make it red."); in the middle of
 * a typed sentence it loses its capital and its full stop, and it never runs
 * into the word beside it.
 */
export function dictationInsert(before: string, after: string, spoken: string): string {
  let text = tidy(spoken);
  if (!text) return "";

  const head = before.replace(/[ \t]+$/u, "");
  const lastLine = head.slice(head.lastIndexOf("\n") + 1);
  // A command word ("/plan") starts the message; what follows it is a sentence of its own.
  const afterCommand = /^\/\S*$/u.test(head);
  const midSentence = lastLine.length > 0 && !SENTENCE_END.test(lastLine) && !afterCommand;
  if (midSentence) text = lowerFirst(text);

  const follows = after.replace(/^[ \t]+/u, "");
  const continues = follows.length > 0 && /^[\p{Ll}\p{N}@,;:)\]]/u.test(follows);
  if (continues && /[^.]\.$/u.test(text)) text = text.slice(0, -1);

  const lead = before.length > 0 && !/[\s([{"'“‘/-]$/u.test(before) ? " " : "";
  const trail = after.length > 0 && !/^[\s.,;:!?)\]}]/u.test(after) ? " " : "";
  return lead + text + trail;
}

export function formatElapsed(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/** "165 MB": sizes as download pages show them. */
export function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

export type VoiceProblemKind =
  | "blocked" | "no-microphone" | "busy" | "elsewhere" | "unsupported"
  | "silent" | "nothing"
  | "model-broken" | "download-failed" | "disk-full"
  | "failed";

export interface VoiceProblem {
  kind: VoiceProblemKind;
  /** The underlying message, when it adds something the title does not say. */
  detail?: string;
}

function messageOf(error: unknown): string | undefined {
  if (error instanceof Error) return error.message || undefined;
  if (typeof error === "string") return error || undefined;
  if (error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string") {
    return (error as { message: string }).message || undefined;
  }
  return undefined;
}

/** Why the microphone could not be opened, from what the browser threw. */
export function captureProblem(error: unknown): VoiceProblem {
  const name = error && typeof error === "object" ? String((error as { name?: unknown }).name ?? "") : "";
  if (name === "NotAllowedError" || name === "SecurityError") return { kind: "blocked" };
  if (name === "NotFoundError" || name === "OverconstrainedError") return { kind: "no-microphone" };
  if (name === "NotReadableError" || name === "AbortError") return { kind: "busy" };
  if (name === "NotSupportedError" || name === "TypeError") return { kind: "unsupported", detail: messageOf(error) };
  return { kind: "failed", detail: messageOf(error) };
}

/** A failure from the desktop side, which answers with `{ code, message }`. */
export function backendProblem(error: unknown): VoiceProblem {
  const code = error && typeof error === "object" ? String((error as { code?: unknown }).code ?? "") : "";
  const detail = messageOf(error);
  if (code === "model_missing" || code === "model_broken") return { kind: "model-broken", detail };
  if (code === "disk_full") return { kind: "disk-full", detail };
  if (code === "network" || code === "download") return { kind: "download-failed", detail };
  if (code === "unsupported") return { kind: "unsupported", detail };
  return { kind: "failed", detail };
}

export type VoiceAction = "retry" | "microphone-settings" | "sound-settings" | "download";

export interface ProblemCopy {
  title: string;
  body: string;
  action?: VoiceAction;
  actionLabel?: string;
  /** A second, quieter way out. */
  alternative?: VoiceAction;
  alternativeLabel?: string;
}

export function problemCopy(problem: VoiceProblem): ProblemCopy {
  switch (problem.kind) {
    case "blocked":
      return { title: "Windows is blocking the microphone", body: "Allow desktop apps to use the microphone in Windows settings, then try again.",
        action: "microphone-settings", actionLabel: "Open Windows settings", alternative: "retry", alternativeLabel: "Try again" };
    case "no-microphone":
      return { title: "No microphone found", body: "Plug one in, or choose an input device in the Windows sound settings.",
        action: "sound-settings", actionLabel: "Sound settings", alternative: "retry", alternativeLabel: "Try again" };
    case "busy":
      return { title: "The microphone could not be opened", body: "Another app may be holding it. Close that app, or check the input device in the Windows sound settings.",
        action: "retry", actionLabel: "Try again", alternative: "sound-settings", alternativeLabel: "Sound settings" };
    case "elsewhere":
      return { title: "Dictation is already running", body: "Another Wright window is recording. Finish or cancel it there first." };
    case "unsupported":
      return { title: "Dictation is not available here", body: problem.detail ?? "This window cannot record audio." };
    case "silent":
      return { title: "No sound came through", body: "The microphone was on but stayed silent. Check that it is not muted and that Windows uses the right input device.",
        action: "retry", actionLabel: "Try again", alternative: "sound-settings", alternativeLabel: "Sound settings" };
    case "nothing":
      return { title: "No words recognised", body: "Wright heard sound but could not make out speech. Try again, a little closer to the microphone.",
        action: "retry", actionLabel: "Try again" };
    case "model-broken":
      return { title: "The speech model could not be loaded", body: problem.detail ?? "Its files are missing or damaged.",
        action: "download", actionLabel: "Download again" };
    case "download-failed":
      return { title: "The download did not finish", body: problem.detail ?? "Check your connection. What was downloaded is kept, so it carries on from there.",
        action: "download", actionLabel: "Retry" };
    case "disk-full":
      return { title: "Not enough disk space", body: problem.detail ?? "Free some space on the drive Windows is on, then download again.",
        action: "download", actionLabel: "Retry" };
    case "failed":
      return { title: "Dictation stopped", body: problem.detail ?? "Something went wrong while turning speech into text.",
        action: "retry", actionLabel: "Try again" };
  }
}
