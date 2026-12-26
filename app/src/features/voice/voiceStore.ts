/**
 * Dictation's state and the one recording that can be running.
 *
 * A recording belongs to the composer it was started in (`composerId`) and to
 * the draft that composer showed (`draftKey`). Its words go to that draft even
 * if the composer has moved on to another chat by the time they arrive.
 * The recording is cut into pieces as it goes and each piece is transcribed at
 * once, so finishing waits only for the last piece.
 */
import { create } from "zustand";
import { useComposerStore } from "@/state/composerStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { voiceBackend, type VoiceModelInfo } from "./voiceBackend";
import type { Capture } from "./voiceCapture";
import {
  MAX_RECORDING_S, SILENT_PEAK, Segmenter, backendProblem, barLevel, captureProblem, dictationInsert, joinPieces, rmsOf, toPcm16,
  type Piece, type SpokenPiece, type VoiceProblem,
} from "./voiceModel";

export interface VoiceTarget {
  composerId: string;
  draftKey: string;
}

export type VoicePhase = "starting" | "recording" | "transcribing";

interface VoiceState {
  /** False when this build has no speech side; null until that is known. */
  available: boolean | null;
  model: { ready: boolean; downloading: boolean; receivedBytes: number; totalBytes: number; problem: VoiceProblem | null };
  session: (VoiceTarget & { phase: VoicePhase; startedAt: number }) | null;
  /** What one composer's popover shows: a problem, or with none, the speech model's setup. */
  notice: { composerId: string; problem: VoiceProblem | null } | null;
}

export const useVoiceStore = create<VoiceState>()(() => ({
  available: null,
  model: { ready: false, downloading: false, receivedBytes: 0, totalBytes: 0, problem: null },
  session: null,
  notice: null,
}));

const patchModel = (change: Partial<VoiceState["model"]>) => useVoiceStore.setState((state) => ({ model: { ...state.model, ...change } }));

/** The waveform's bars, newest last. Read every frame by the recorder, so kept out of React. */
export const voiceMeter = { levels: new Float32Array(256), count: 0, at: 0 };

/** The last syllable is still on its way through the audio graph when Done is pressed. */
const TAIL_MS = 150;
/** A microphone that opens but delivers nothing within this long is treated as one that did not open. */
const FIRST_SOUND_MS = 4000;
const AUTO_DOWNLOAD_KEY = "wright.voice.autoDownload";

function autoDownloadAllowed(): boolean {
  try { return localStorage.getItem(AUTO_DOWNLOAD_KEY) !== "off"; } catch { return true; }
}

function allowAutoDownload(allowed: boolean): void {
  try {
    if (allowed) localStorage.removeItem(AUTO_DOWNLOAD_KEY);
    else localStorage.setItem(AUTO_DOWNLOAD_KEY, "off");
  } catch {}
}

interface Run {
  target: VoiceTarget;
  segmenter: Segmenter;
  capture: Capture | null;
  texts: SpokenPiece[];
  problem: VoiceProblem | null;
  queue: Promise<void>;
  finishing: boolean;
  unlock: (() => void) | null;
}

let run: Run | null = null;
let ready: Promise<void> | null = null;
let downloadingHere = false;
const editors = new Map<string, { draftKey: string; insert: (spoken: string) => void }>();
const starters = new Set<() => boolean>();

function applyStatus(info: VoiceModelInfo): void {
  useVoiceStore.setState({ available: true });
  if (downloadingHere) return;
  patchModel({ ready: info.ready, downloading: info.downloading, receivedBytes: info.receivedBytes, totalBytes: info.totalBytes });
  // Another window is downloading: follow it.
  if (info.downloading) window.setTimeout(() => void refresh(), 1000);
}

function refresh(): Promise<void> {
  return voiceBackend.status().then(applyStatus, () => { useVoiceStore.setState({ available: false }); });
}

function init(): Promise<void> {
  ready ??= refresh();
  return ready;
}

/** One recording across every Wright window. Resolves to the release, or null when another window holds it. */
function lock(): Promise<(() => void) | null> {
  if (!navigator.locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    navigator.locks.request("wright-voice", { ifAvailable: true }, (held) => {
      if (!held) { resolve(null); return undefined; }
      return new Promise<void>((release) => resolve(release));
    }).catch(() => resolve(() => {}));
  });
}

function end(current: Run): void {
  if (run === current) run = null;
  current.unlock?.();
  current.capture?.stop();
  useVoiceStore.setState({ session: null });
}

function fail(current: Run, problem: VoiceProblem): void {
  end(current);
  useVoiceStore.setState({ notice: { composerId: current.target.composerId, problem } });
}

function enqueue(current: Run, piece: Piece): void {
  current.queue = current.queue.then(async () => {
    if (run !== current || current.problem) return;
    try {
      current.texts.push({ text: await voiceBackend.transcribe(toPcm16(piece.samples)), atPause: piece.atPause });
    } catch (error) {
      current.problem = backendProblem(error);
    }
  });
}

function onChunk(current: Run, chunk: Float32Array): void {
  if (run !== current || !current.capture) return;
  voiceMeter.levels[voiceMeter.count % voiceMeter.levels.length] = barLevel(rmsOf(chunk));
  voiceMeter.count += 1;
  voiceMeter.at = performance.now();
  for (const piece of current.segmenter.push(chunk)) enqueue(current, piece);
  if (current.segmenter.seconds >= MAX_RECORDING_S) void finish();
}

/** Put the words where they were spoken for: at the caret if that message is on screen, else at the end of its draft. */
function deliver(target: VoiceTarget, spoken: string): void {
  const editor = editors.get(target.composerId);
  if (editor?.draftKey === target.draftKey) { editor.insert(spoken); return; }
  const composer = useComposerStore.getState();
  const draft = composer.drafts[target.draftKey] ?? { text: "", references: [] };
  composer.setDraft(target.draftKey, { text: draft.text + dictationInsert(draft.text, "", spoken), references: draft.references });
}

async function start(target: VoiceTarget): Promise<void> {
  await init();
  const state = useVoiceStore.getState();
  if (state.available !== true || run) return;
  if (!state.model.ready) {
    useVoiceStore.setState({ notice: { composerId: target.composerId, problem: null } });
    return;
  }
  const current: Run = { target, segmenter: new Segmenter(), capture: null, texts: [], problem: null, queue: Promise.resolve(), finishing: false, unlock: null };
  run = current;
  voiceMeter.count = 0;
  useVoiceStore.setState({ notice: null, session: { ...target, phase: "starting", startedAt: 0 } });
  const unlock = await lock();
  if (run !== current) { unlock?.(); return; }
  if (!unlock) { fail(current, { kind: "elsewhere" }); return; }
  current.unlock = unlock;
  voiceBackend.warm();
  try {
    const capture = await voiceBackend.capture((chunk) => onChunk(current, chunk), () => void finish());
    if (run !== current) { capture.stop(); return; }
    current.capture = capture;
    useVoiceStore.setState({ session: { ...target, phase: "recording", startedAt: Date.now() } });
    window.setTimeout(() => {
      if (run === current && !current.finishing && current.segmenter.seconds === 0) fail(current, { kind: "busy" });
    }, FIRST_SOUND_MS);
  } catch (error) {
    if (run === current) fail(current, captureProblem(error));
  }
}

/** Stop listening and put what was said into the message. */
async function finish(): Promise<void> {
  const current = run;
  if (!current || current.finishing) return;
  // Still opening the microphone: nothing has been said into it.
  if (!current.capture) { end(current); return; }
  current.finishing = true;
  useVoiceStore.setState((state) => ({ session: state.session && { ...state.session, phase: "transcribing" } }));
  await new Promise((resolve) => window.setTimeout(resolve, TAIL_MS));
  if (run !== current) return;
  current.capture.stop();
  const last = current.segmenter.flush();
  if (last) enqueue(current, last);
  await current.queue;
  if (run !== current) return;
  end(current);
  const spoken = joinPieces(current.texts);
  if (spoken) deliver(current.target, spoken);
  const problem = current.problem ?? (spoken ? null : { kind: current.segmenter.peak < SILENT_PEAK ? "silent" : "nothing" } satisfies VoiceProblem);
  if (!problem) return;
  useVoiceStore.setState({ notice: { composerId: current.target.composerId, problem } });
  if (problem.kind === "model-broken") patchModel({ ready: false });
}

/** Stop listening and throw the recording away. */
function cancel(): void {
  if (run) end(run);
}

async function download(): Promise<VoiceProblem | null> {
  await init();
  const state = useVoiceStore.getState();
  if (state.available !== true || state.model.downloading) return null;
  downloadingHere = true;
  patchModel({ downloading: true, problem: null });
  try {
    await voiceBackend.download((receivedBytes, totalBytes) => patchModel({ receivedBytes, totalBytes }));
    patchModel({ ready: true, downloading: false });
    return null;
  } catch (error) {
    const cancelled = !!error && typeof error === "object" && (error as { code?: unknown }).code === "cancelled";
    const found = cancelled ? null : backendProblem(error);
    const problem = found?.kind === "failed" ? { ...found, kind: "download-failed" as const } : found;
    patchModel({ downloading: false, problem });
    return problem;
  } finally {
    downloadingHere = false;
  }
}

async function prepare(): Promise<void> {
  await init();
  const { available, model } = useVoiceStore.getState();
  if (available !== true || model.ready || model.downloading) return;
  if (!autoDownloadAllowed() || !usePreferencesStore.getState().showVoiceButton) return;
  const problem = await download();
  if (problem?.kind === "download-failed") window.addEventListener("online", () => void prepare(), { once: true });
}

export const voice = {
  init,
  start,
  finish,
  cancel,
  prepare,
  download: async () => {
    allowAutoDownload(true);
    await download();
  },
  cancelDownload: () => {
    allowAutoDownload(false);
    return voiceBackend.cancelDownload().catch(() => {});
  },
  removeModel: async () => {
    await voiceBackend.removeModel();
    allowAutoDownload(false);
    await refresh();
  },
  openSettings: (page: "microphone" | "sound") => voiceBackend.openSettings(page).catch((error: unknown) => console.warn("[wright] could not open Windows settings", error)),
  /** Show the speech model's setup in a composer's popover. */
  showSetup: (composerId: string) => useVoiceStore.setState({ notice: { composerId, problem: null } }),
  dismiss: () => useVoiceStore.setState({ notice: null }),
  /** A composer's message box, for words to land at its caret. Returns the detach. */
  attachEditor: (composerId: string, draftKey: string, insert: (spoken: string) => void) => {
    const entry = { draftKey, insert };
    editors.set(composerId, entry);
    return () => {
      if (editors.get(composerId) === entry) editors.delete(composerId);
      // The composer went away or moved to another chat: what was said still reaches the draft it was said for.
      if (run?.target.composerId === composerId) void finish();
    };
  },
  /** A composer offers to start dictation when the shortcut is pressed; it answers whether it did. Returns the withdrawal. */
  onStartRequest: (starter: () => boolean) => {
    starters.add(starter);
    return () => { starters.delete(starter); };
  },
  /** The shortcut: finish the recording that is running, or start one in the focused pane. */
  toggle: () => {
    if (run) { void finish(); return; }
    for (const starter of starters) if (starter()) return;
  },
};
