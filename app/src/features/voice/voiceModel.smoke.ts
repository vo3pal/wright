import {
  CHUNK_SAMPLES, MAX_PIECE_S, SAMPLE_RATE, Segmenter, backendProblem, barLevel, captureProblem, dictationInsert,
  formatElapsed, formatMegabytes, joinPieces, peakOf, problemCopy, rmsOf, toPcm16, type Piece, type VoiceProblemKind,
} from "./voiceModel";

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean): void {
  if (condition) { passed += 1; console.log(`  ok   - ${name}`); }
  else { failed += 1; console.log(`  FAIL - ${name}`); }
}

/** One 50 ms chunk of a 200 Hz tone. */
function tone(amplitude: number): Float32Array {
  const chunk = new Float32Array(CHUNK_SAMPLES);
  for (let i = 0; i < chunk.length; i += 1) chunk[i] = amplitude * Math.sin((2 * Math.PI * 200 * i) / SAMPLE_RATE);
  return chunk;
}

/** Feed `seconds` of sound whose loudness at time t is `amplitudeAt(t)`. */
function record(seconds: number, amplitudeAt: (t: number) => number): { pieces: Piece[]; last: Piece | null; segmenter: Segmenter } {
  const segmenter = new Segmenter();
  const pieces: Piece[] = [];
  for (let i = 0; i < seconds * 20; i += 1) pieces.push(...segmenter.push(tone(amplitudeAt(i / 20))));
  return { pieces, last: segmenter.flush(), segmenter };
}

// Levels and samples.
check("silence draws a flat bar and loud speech a full one", barLevel(0) === 0 && barLevel(0.5) === 1 && barLevel(0.02) > barLevel(0.005));
check("a tone's loudness and peak are measured", Math.abs(rmsOf(tone(0.5)) - 0.3536) < 0.001 && Math.abs(peakOf(tone(0.5)) - 0.5) < 0.001);
const pcm = toPcm16(new Float32Array([0, 1, -1, 2, -2, 0.5]));
check("samples become 16-bit and never wrap", pcm[0] === 0 && pcm[1] === 32767 && pcm[2] === -32768 && pcm[3] === 32767 && pcm[4] === -32768 && pcm[5] === 16384);

// Cutting a recording into pieces.
const paused = record(8, (t) => (t < 5 || t >= 5.6 ? 0.1 : 0));
check("a pause ends a piece", paused.pieces.length === 1 && Math.abs(paused.pieces[0]!.seconds - 5.3) < 0.11 && paused.pieces[0]!.atPause);
check("the rest of the recording follows in the last piece", paused.last !== null && Math.abs(paused.pieces[0]!.seconds + paused.last.seconds - 8) < 0.001);

const steady = record(30, () => 0.1);
const steadyAll = [...steady.pieces, ...(steady.last ? [steady.last] : [])];
check("speech with no pause is still cut, and the cut is marked as mid-phrase", steady.pieces.length >= 2 && steadyAll.every((piece) => piece.seconds <= MAX_PIECE_S) && steady.pieces.every((piece) => !piece.atPause));
check("a comma's pause does not end a piece", record(8, (t) => (t < 5 || t >= 5.4 ? 0.1 : 0)).pieces.length === 0);
check("no sample is lost or repeated at the cuts", steadyAll.reduce((sum, piece) => sum + piece.samples.length, 0) === 30 * SAMPLE_RATE);

const dipped = record(13, (t) => (t >= 9 && t < 9.2 ? 0.01 : 0.1));
check("without a pause the cut goes to the quietest moment", Math.abs(dipped.pieces[0]!.seconds - 9.1) < 0.06);

const early = record(2.5, (t) => (t < 1 ? 0.1 : 0));
check("a short piece is not cut at its first pause", early.pieces.length === 0 && early.last !== null && early.last.seconds === 2.5);

const silent = record(30, () => 0);
check("silence is never sent", silent.pieces.length === 0 && silent.last === null && silent.segmenter.peak === 0 && silent.segmenter.seconds === 30);

const soft = record(8, (t) => (t < 5 || t >= 5.6 ? 0.008 : 0.0005));
check("a soft voice finds its pauses too", soft.pieces.length === 1 && Math.abs(soft.pieces[0]!.seconds - 5.3) < 0.11);

const hiss = record(13, () => 0.02);
check("steady noise has no pause and is cut at the limit", hiss.pieces.length === 1 && hiss.pieces[0]!.seconds > 7 && hiss.pieces[0]!.seconds <= MAX_PIECE_S);

check("a blip is too short to send", record(0.3, () => 0.2).last === null);
check("silence before the first word stays with it", record(6, (t) => (t < 4 ? 0 : 0.1)).last?.seconds === 6);

// Joining spoken words to the message.
const said = (...texts: string[]) => texts.map((text) => ({ text, atPause: true }));
check("pieces join with one space", joinPieces(said(" Add a shop. ", "", "Make it  red.")) === "Add a shop. Make it red.");
check("a piece after a comma loses its capital", joinPieces(said("When a player touches the part,", "Give them 10 coins.")) === "When a player touches the part, give them 10 coins.");
check("a piece that ended at a pause without a full stop gets one", joinPieces(said("Give them 10 coins and play a sound", "Save the coins.")) === "Give them 10 coins and play a sound. Save the coins.");
check("a piece cut mid-phrase runs on into the next", joinPieces([{ text: "Check the output for the", atPause: false }, { text: "Errors before you tell me.", atPause: true }]) === "Check the output for the errors before you tell me.");
check("I keeps its capital after a comma", joinPieces(said("After that,", "I want a shop.")) === "After that, I want a shop.");
check("the last piece is left as the model wrote it", joinPieces(said("Add a shop", "Make it red")) === "Add a shop. Make it red");
check("into an empty message it goes as spoken", dictationInsert("", "", "Make it red.") === "Make it red.");
check("after a sentence it keeps its capital and gets a space", dictationInsert("Add a shop.", "", "Make it red.") === " Make it red.");
check("after typed words it loses its capital", dictationInsert("Fix the", "", "Shop button.") === " shop button.");
check("a space already typed is not doubled", dictationInsert("Fix the ", "", "Shop button.") === "shop button.");
check("I keeps its capital", dictationInsert("and then", "", "I want a shop.") === " I want a shop." && dictationInsert("so", "", "I'm stuck.") === " I'm stuck.");
check("an acronym keeps its capitals", dictationInsert("open the", "", "GUI editor.") === " GUI editor.");
check("before typed words it loses its full stop and gets a space", dictationInsert("Make the ", "bigger", "Shop button.") === "shop button ");
check("a question mark is kept", dictationInsert("Tell me ", "please", "Why?") === "why? ");
check("before a new sentence the full stop stays", dictationInsert("", "Then test it.", "Add a shop.") === "Add a shop. ");
check("before punctuation no space is added", dictationInsert("Add ", ", then test", "A shop.") === "a shop");
check("a new line starts a sentence", dictationInsert("Steps:\n", "", "Add a shop.") === "Add a shop.");
check("after a command word it is a sentence", dictationInsert("/plan ", "", "Add a shop.") === "Add a shop.");
check("nothing spoken adds nothing", dictationInsert("Fix the", "", "  ") === "");

// Small things the recorder shows.
check("elapsed time reads as minutes and seconds", formatElapsed(7.9) === "0:07" && formatElapsed(125) === "2:05" && formatElapsed(-1) === "0:00");
check("the model's size reads in megabytes", formatMegabytes(164_689_974) === "165 MB");

// Problems.
const named = (name: string) => Object.assign(new Error("x"), { name });
check("a refused microphone is Windows blocking it", captureProblem(named("NotAllowedError")).kind === "blocked");
check("no device is no microphone", captureProblem(named("NotFoundError")).kind === "no-microphone");
check("a device in use is busy", captureProblem(named("NotReadableError")).kind === "busy");
check("anything else keeps its message", captureProblem(new Error("odd")).kind === "failed" && captureProblem(new Error("odd")).detail === "odd");
check("the desktop's codes are understood", backendProblem({ code: "model_broken", message: "bad file" }).kind === "model-broken"
  && backendProblem({ code: "disk_full" }).kind === "disk-full" && backendProblem({ code: "network", message: "offline" }).detail === "offline"
  && backendProblem("boom").kind === "failed");
const kinds: VoiceProblemKind[] = ["blocked", "no-microphone", "busy", "elsewhere", "unsupported", "silent", "nothing", "model-broken", "download-failed", "disk-full", "failed"];
check("every problem has words, and a label for each action", kinds.every((kind) => {
  const copy = problemCopy({ kind });
  return copy.title.length > 0 && copy.body.length > 0 && !!copy.action === !!copy.actionLabel && !!copy.alternative === !!copy.alternativeLabel;
}));

console.log(`\nvoice model: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
