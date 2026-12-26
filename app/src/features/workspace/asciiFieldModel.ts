/**
 * The chat pane's ASCII backdrop, as numbers. Six visual variants share one
 * mound-and-clearance frame: tall with drifting atmosphere on the home screen,
 * a low living band behind the composer once a chat starts. AsciiField.tsx
 * draws these levels as glyphs; nothing here touches the DOM.
 */
import type { Turn } from "@/state/turnReducer";

export type FieldVariant = "strata" | "contours" | "tide" | "cascade" | "signal" | "lattice";

export const FIELD_VARIANTS: readonly FieldVariant[] = [
  "strata",
  "contours",
  "tide",
  "cascade",
  "signal",
  "lattice",
];

/** Pure-ASCII 11-step ramps tailored to each variant. Level 0 is never drawn. */
export const VARIANT_RAMPS: Record<FieldVariant, string> = {
  strata:   " .:+x*X$08#",
  contours: " .,:;-~=+*#",
  tide:     " .~-:=+*#%@",
  cascade:  " .,:;|!iI1#",
  signal:   " .-_~:;=*+#",
  lattice:  " .,:;-+=x*#",
};

/** Default glyph ramp (strata). Every variant shares this level count. */
export const ASCII_RAMP = VARIANT_RAMPS.strata;
export const ASCII_LEVELS = ASCII_RAMP.length;

export function isFieldVariant(value: string | null | undefined): value is FieldVariant {
  return typeof value === "string" && (FIELD_VARIANTS as readonly string[]).includes(value);
}

/** Picks a stable variant for a saved chat from its id. */
export function variantForKey(key: string): FieldVariant {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return FIELD_VARIANTS[(hash >>> 0) % FIELD_VARIANTS.length]!;
}

let variantBag: FieldVariant[] = [];
let lastPickedVariant: FieldVariant | null = null;
const sessionThreadVariants = new Map<string, FieldVariant>();

/** Cycles through every variant in shuffled order without back-to-back repeats. */
export function pickNextVariant(avoid?: FieldVariant | null, random: () => number = Math.random): FieldVariant {
  if (variantBag.length === 0) {
    variantBag = [...FIELD_VARIANTS];
    for (let i = variantBag.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      const held = variantBag[i]!;
      variantBag[i] = variantBag[j]!;
      variantBag[j] = held;
    }
    const skip = avoid ?? lastPickedVariant;
    if (skip && variantBag[variantBag.length - 1] === skip && variantBag.length > 1) {
      variantBag[variantBag.length - 1] = variantBag[0]!;
      variantBag[0] = skip;
    }
  }
  const picked = variantBag.pop()!;
  lastPickedVariant = picked;
  return picked;
}

/** Pins a newly started chat to the home variant it morphed from. */
export function rememberThreadVariant(threadId: string, variant: FieldVariant): void {
  sessionThreadVariants.set(threadId, variant);
}

/** Variant for a thread: the one it started with this session, else a stable hash. */
export function resolveThreadVariant(threadId: string): FieldVariant {
  return sessionThreadVariants.get(threadId) ?? variantForKey(threadId);
}

export interface FieldRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** An opaque surface. The field runs behind it, so nothing needs to fade on the way there. */
  solid?: boolean;
}

/** An outward travelling wave triggered by a tool milestone or turn completion. */
export interface FieldRipple {
  x: number;
  y: number;
  radius: number;
  strength: number;
  width: number;
}

/** The mound's form. Every value can be eased, so one form morphs into another. */
export interface FieldShape {
  /** Height of the mound at its middle, in pixels above the bottom edge. */
  mound: number;
  /** Where the middle is, and how far to either side the mound reaches, in pixels. */
  center: number;
  span: number;
  /** How quickly the mound falls away to the sides; 0 keeps it level. */
  taper: number;
  /** Share of the height the mound keeps at the far sides. */
  floor: number;
  /** Pixels over which the mound's upper edge fades in. */
  soft: number;
  /** How far the noise breaks up that edge. */
  rough: number;
  /** Overall strength, 0 to 1. */
  gain: number;
  /** Strength kept above the content's top edge, where a docked field lies under the conversation. */
  overhead: number;
  /** Strength of the drifting islands above the mound. */
  clouds: number;
  /** Around content that is not solid, glyphs are gone within `clearNear` pixels and at full strength past `clearFar`. */
  clearNear: number;
  clearFar: number;
  /** How far the bands have travelled upward, in noise units. */
  flow: number;
  /** A bright band crossing the mound: its strength, and where it is in pixels. */
  sweep: number;
  sweepAt: number;
  /** Smoothed streaming activity, 0 to 1; lets variants bloom harmonics and shimmer. */
  energy?: number;
}

export interface FieldFrame {
  cols: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  /** Seconds. The field drifts with it; equal times give equal frames. */
  time: number;
  shape: FieldShape;
  /** Each piece of content, in canvas pixels. Glyphs fade out before reaching it, or stop under it if it is solid. */
  clear: FieldRect[];
  /** Where the pointer is, and how present it is (0 to 1). */
  pointer: { x: number; y: number; strength: number } | null;
  /** Active visual pattern. Defaults to "strata". */
  variant?: FieldVariant;
  /** Outgoing pattern while smoothly cross-fading between variants. */
  fromVariant?: FieldVariant | null;
  /** Cross-fade progress from `fromVariant` to `variant`, 0 to 1. */
  variantMix?: number;
  /** Active composer ripples radiating through the mound. */
  ripples?: readonly FieldRipple[];
}

/** What the pane is doing, as far as the backdrop cares. */
export type FieldActivity =
  | "home"
  | "idle"
  | "thinking"
  | "writing"
  | "inspecting"
  | "editing"
  | "testing"
  | "compacting"
  | "waiting"
  | "failed";

export type FieldTint = "accent" | "pass" | "warn" | "fail";

/** Summary of a turn's live signals, used to drive smooth transitions and impulses. */
export interface FieldSignal {
  activity: FieldActivity;
  runId: string | null;
  beat: number;
  toolPulse: number;
  toolError: number;
  completed: boolean;
  reasoning: boolean;
}

/** How the field looks and moves for one activity. */
export interface FieldMood {
  /** Pixels the mound stands above the composer. Unused on the home screen. */
  lift: number;
  taper: number;
  floor: number;
  soft: number;
  rough: number;
  gain: number;
  overhead: number;
  clouds: number;
  clearNear: number;
  clearFar: number;
  /** How fast the field turns over, against the home screen's 1. */
  speed: number;
  /** Upward travel of the bands, in noise units a second. Negative draws inward. */
  flow: number;
  sweep: number;
  /** Sweep motion style: ping-pong scans back and forth; glide rolls forward. */
  sweepMode?: "pingpong" | "glide";
  /** How much of `lift` the mound swells and settles by. */
  breathe: number;
  /** Horizontal reach multiplier when docked around the composer. */
  spanScale: number;
  tint: FieldTint;
}

const DOCKED = { taper: 1.2, floor: 0, soft: 64, rough: 0.5, overhead: 0.55, clouds: 0, clearNear: 0, clearFar: 26 };

export const FIELD_MOODS: Record<FieldActivity, FieldMood> = {
  home:       { lift: 0,  taper: 2.4, floor: 0.3, soft: 0,  rough: 1.1, gain: 1.00, overhead: 1.00, clouds: 0.24, clearNear: 8, clearFar: 46, speed: 1.00, flow:  0.00, sweep: 0.00, breathe: 0.00, spanScale: 1.00, tint: "accent" },
  idle:       { ...DOCKED, lift: 16, gain: 0.58, speed: 0.65, flow:  0.00, sweep: 0.00, breathe: 0.06, spanScale: 0.94, tint: "accent" },
  thinking:   { ...DOCKED, lift: 30, gain: 0.80, speed: 1.35, flow:  0.04, sweep: 0.00, breathe: 0.48, spanScale: 0.98, tint: "accent" },
  writing:    { ...DOCKED, lift: 38, gain: 0.92, speed: 2.05, flow:  0.38, sweep: 0.00, breathe: 0.16, spanScale: 1.05, tint: "accent" },
  inspecting: { ...DOCKED, lift: 34, gain: 0.88, speed: 1.65, flow:  0.06, sweep: 0.95, sweepMode: "pingpong", breathe: 0.14, spanScale: 1.08, tint: "accent" },
  editing:    { ...DOCKED, lift: 46, gain: 1.00, speed: 2.25, flow:  0.26, sweep: 0.70, sweepMode: "glide",    breathe: 0.12, spanScale: 1.14, tint: "accent" },
  testing:    { ...DOCKED, lift: 40, gain: 0.94, speed: 1.75, flow:  0.14, sweep: 0.35, sweepMode: "pingpong", breathe: 0.52, spanScale: 1.10, tint: "pass" },
  compacting: { ...DOCKED, lift: 24, gain: 0.84, speed: 1.45, flow: -0.24, sweep: 0.00, breathe: 0.36, spanScale: 0.84, tint: "accent" },
  waiting:    { ...DOCKED, lift: 28, gain: 0.80, speed: 0.48, flow:  0.00, sweep: 0.00, breathe: 0.44, spanScale: 1.00, tint: "warn" },
  failed:     { ...DOCKED, lift: 16, gain: 0.66, speed: 0.45, flow:  0.00, sweep: 0.00, breathe: 0.00, spanScale: 0.94, tint: "fail" },
};

/** True while the agent is doing something on its own. */
export function isWorking(activity: FieldActivity): boolean {
  return (
    activity === "thinking" ||
    activity === "writing" ||
    activity === "inspecting" ||
    activity === "editing" ||
    activity === "testing" ||
    activity === "compacting"
  );
}

/** Reads a chat's latest turn as an activity. A pane with no turns is "home". */
export function fieldActivity(turn: Turn | undefined): FieldActivity {
  if (!turn) return "home";
  if (turn.status === "failed") return "failed";
  if (turn.status !== "running") return "idle";
  if (turn.waitingFor) return "waiting";
  if (Object.values(turn.approvals ?? {}).some((approval) => approval.status === "waiting")) return "waiting";
  if (Object.values(turn.questions ?? {}).some((question) => question.status === "waiting")) return "waiting";
  if (
    turn.usage.compaction?.phase === "start" ||
    turn.items.some((item) => item.kind === "compaction" && item.status === "running")
  ) {
    return "compacting";
  }
  const calls = Object.values(turn.toolCalls).filter((call) => !call.parentToolCallId);
  const running = calls.filter((call) => call.status === "running");
  if (running.length > 0) {
    if (running.some((call) => call.category === "runtime")) return "testing";
    if (
      running.some(
        (call) =>
          call.category === "change" ||
          call.category === "bulk" ||
          call.category === "multi" ||
          call.category === "luau",
      )
    ) {
      return "editing";
    }
    return "inspecting";
  }
  // A call still being announced is the model writing its arguments.
  if (calls.some((call) => call.status === "announced" || call.status === "ready")) return "writing";
  const last = turn.items.at(-1);
  if (last?.kind === "prose" && last.streaming) return "writing";
  const playtest = turn.activePlaytestId ? turn.playtests[turn.activePlaytestId] : undefined;
  if (playtest && (playtest.status === "starting" || playtest.status === "running")) return "testing";
  return "thinking";
}

/** Reads both the activity mood and monotonic impulse counters from a turn. */
export function fieldSignal(turn: Turn | undefined, fallback: FieldActivity = "home"): FieldSignal {
  if (!turn) {
    return { activity: fallback, runId: null, beat: 0, toolPulse: 0, toolError: 0, completed: false, reasoning: false };
  }
  let toolPulse = 0;
  let toolError = 0;
  for (const call of Object.values(turn.toolCalls)) {
    if (call.status === "running") toolPulse += 1;
    else if (call.status === "done") toolPulse += 2;
    else if (call.status === "failed") {
      toolPulse += 2;
      toolError += 1;
    }
  }
  const playtest = turn.activePlaytestId ? turn.playtests[turn.activePlaytestId] : undefined;
  if (playtest) toolError += playtest.errorCount;
  const reasoning = turn.items.some((item) => item.kind === "reasoning" && item.streaming);
  return {
    activity: fieldActivity(turn),
    runId: turn.runId,
    beat: turn.lastSequence ?? 0,
    toolPulse,
    toolError,
    completed: turn.status === "completed",
    reasoning,
  };
}

/** The docked mound's height when the pane has no composer to stand behind. */
const BARE_ANCHOR = 56;

/**
 * The shape for a pane of this size showing `activity`. On the home screen the
 * mound spans the pane; in a chat it gathers behind `composer` and stands a
 * little above its top edge.
 */
export function shapeFor(activity: FieldActivity, width: number, height: number, composer: FieldRect | null): FieldShape {
  const mood = FIELD_MOODS[activity];
  const home = activity === "home";
  // On the home screen: tall enough to matter in a short pane, never a wall in a tall one.
  const mound = home ? Math.min(440, Math.max(190, height * 0.5)) : (composer ? height - composer.top : BARE_ANCHOR) + mood.lift;
  const baseSpan = home ? width / 2 : composer ? (composer.right - composer.left) * 0.72 : width * 0.4;
  return {
    mound,
    center: home || !composer ? width / 2 : (composer.left + composer.right) / 2,
    span: baseSpan * mood.spanScale,
    taper: mood.taper,
    floor: mood.floor,
    soft: home ? mound / 0.9 : mood.soft,
    rough: mood.rough,
    gain: mood.gain,
    overhead: mood.overhead,
    clouds: mood.clouds,
    clearNear: mood.clearNear,
    clearFar: mood.clearFar,
    flow: 0,
    sweep: mood.sweep,
    sweepAt: 0,
    energy: 0,
  };
}

// Twelve edge directions of a cube, the gradient set for lattice noise.
const GRADIENTS = [
  1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1, 0,
  1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, -1,
  0, 1, 1, 0, -1, 1, 0, 1, -1, 0, -1, -1,
];

function buildPermutation(seed: number): Uint8Array {
  const order = Uint8Array.from({ length: 256 }, (_, i) => i);
  let state = seed >>> 0;
  for (let i = 255; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const held = order[i]!;
    order[i] = order[j]!;
    order[j] = held;
  }
  const doubled = new Uint8Array(512);
  for (let i = 0; i < 512; i++) doubled[i] = order[i & 255]!;
  return doubled;
}
const PERM = buildPermutation(0x57726974);

const smooth = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

function corner(hash: number, x: number, y: number, z: number): number {
  const g = (hash % 12) * 3;
  return GRADIENTS[g]! * x + GRADIENTS[g + 1]! * y + GRADIENTS[g + 2]! * z;
}

/** Gradient noise over three axes, roughly -1 to 1 and 0 on the lattice. */
export function noise3(x: number, y: number, z: number): number {
  const fx = Math.floor(x), fy = Math.floor(y), fz = Math.floor(z);
  const ix = fx & 255, iy = fy & 255, iz = fz & 255;
  x -= fx; y -= fy; z -= fz;
  const u = smooth(x), v = smooth(y), w = smooth(z);
  const a = PERM[ix]! + iy, b = PERM[ix + 1]! + iy;
  const aa = PERM[a]! + iz, ab = PERM[a + 1]! + iz, ba = PERM[b]! + iz, bb = PERM[b + 1]! + iz;
  return mix(
    mix(
      mix(corner(PERM[aa]!, x, y, z), corner(PERM[ba]!, x - 1, y, z), u),
      mix(corner(PERM[ab]!, x, y - 1, z), corner(PERM[bb]!, x - 1, y - 1, z), u),
      v,
    ),
    mix(
      mix(corner(PERM[aa + 1]!, x, y, z - 1), corner(PERM[ba + 1]!, x - 1, y, z - 1), u),
      mix(corner(PERM[ab + 1]!, x, y - 1, z - 1), corner(PERM[bb + 1]!, x - 1, y - 1, z - 1), u),
      v,
    ),
    w,
  );
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** A fixed 0 to 1 value per cell, so neighbours at one intensity differ in glyph. */
export function cellGrain(col: number, row: number): number {
  let h = Math.imul(col + 1, 374761393) ^ Math.imul(row + 1, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function colHash(col: number, salt: number): number {
  let h = Math.imul(col + 1, 374761393) ^ Math.imul(salt + 1, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// Feature size in pixels, wider than tall so the field reads as drifting strata.
const SCALE_X = 250;
const SCALE_Y = 135;
const POINTER_RADIUS = 150;
const SWEEP_WIDTH = 120;
/** The masses stay within this of zero, which bounds how far they push the mound's edge. */
const MASS_PEAK = 0.75;

/** The highest y at which the mound can still light a cell; above it only clouds and the pointer can. */
export function moundCeiling(height: number, shape: FieldShape): number {
  return height - shape.mound - shape.soft * (0.2 + shape.rough * MASS_PEAK);
}

interface SampleOut {
  mass: number;
  shade: number;
}

const sampleA: SampleOut = { mass: 0, shade: 0 };
const sampleB: SampleOut = { mass: 0, shade: 0 };

function sampleVariant(
  out: SampleOut,
  variant: FieldVariant,
  x: number,
  y: number,
  col: number,
  row: number,
  height: number,
  time: number,
  drift: number,
  depth: number,
  shape: FieldShape,
  fall: number,
  energy: number,
  ring: number,
): void {
  switch (variant) {
    case "strata": {
      const nx = x / SCALE_X;
      const ny = y / SCALE_Y;
      const warp = noise3(nx * 0.5 + 11.3, ny * 0.5 - drift, depth * 0.6);
      const mass =
        0.7 * noise3(nx + warp * 0.9 + drift, ny + warp * 0.6, depth) +
        0.3 * noise3(nx * 2.1 - drift * 1.7, ny * 2.1 + warp * 0.4, depth * 1.6 + 7.1);
      const band =
        0.72 * noise3(nx * 2.1 + warp * 1.7 - drift * 2.4, ny * 1.8 + mass * 1.1 + shape.flow, depth * 1.4 + 31.7) +
        0.28 * noise3(nx * 4.6 + mass * 1.3, ny * 3.9 - warp + shape.flow * 1.6, depth * 2.2 + 5.3);
      out.mass = clamp(mass, -MASS_PEAK, MASS_PEAK);
      out.shade = smoothstep(0.1, 0.95, 0.5 + 0.8 * band);
      return;
    }
    case "contours": {
      const ex = x / 285;
      const ey = y / 210;
      const ew = noise3(ex * 0.55 + 4.2, ey * 0.55 - drift * 0.6, depth * 0.45);
      const elev =
        0.68 * noise3(ex + ew * 0.72 + drift * 0.55, ey + ew * 0.52 + shape.flow * 0.22, depth * 0.7) +
        0.32 * noise3(ex * 2.0 - drift * 0.85, ey * 2.0 + shape.flow * 0.36, depth * 1.15 + 13.4);
      const flexed = elev + ring * 0.18;
      const scaled = (flexed + 1.5) * 4.9 + shape.flow * 0.7;
      const frac = scaled - Math.floor(scaled);
      const ridge = 1 - Math.abs(frac * 2 - 1);
      const line = smoothstep(0.54, 0.96, ridge);
      const terrace = smoothstep(-0.35, 0.55, flexed) * (0.28 + 0.12 * energy);
      out.mass = clamp(elev, -MASS_PEAK, MASS_PEAK);
      out.shade = Math.min(1, terrace + line * 0.88);
      return;
    }
    case "tide": {
      const swell = noise3(x / 250 + drift * 0.5, y / 160, depth * 0.55);
      const phase = time * 0.42 + ring * 1.15;
      const w1 = Math.sin(x * 0.024 + y * 0.015 - phase + swell * 2.1 + shape.flow * 2.5);
      const w2 = Math.sin(x * -0.017 + y * 0.029 - phase * 0.78 + swell * 1.5 + shape.flow * 1.8);
      const w3 = Math.sin(x * 0.039 + y * 0.034 + phase * 0.54 - swell * 1.2);
      const wave = 0.52 * w1 + 0.33 * w2 + 0.15 * w3;
      const crest = Math.pow(clamp(0.5 + 0.5 * wave, 0, 1), 1.55);
      out.mass = clamp(0.52 * swell + 0.28 * wave, -MASS_PEAK, MASS_PEAK);
      out.shade = smoothstep(0.06, 0.94, crest * (0.9 + 0.16 * energy) + 0.08);
      return;
    }
    case "cascade": {
      const mass = 0.7 * noise3(x / 235 + drift * 0.6, y / 160, depth * 0.75);
      const speed = 0.55 + colHash(col, 1) * 0.85;
      const offset = colHash(col, 2);
      const period = 10 + Math.floor(colHash(col, 3) * 10);
      const lane = colHash(col, 4);
      const shimmer = 0.5 + 0.5 * noise3(col * 0.18 + 3.1, 0.5, depth * 1.05);
      const travel = (time * 1.2 + shape.flow * 3.4) * speed;
      const raw = ((y / 14 - travel) / period + offset) % 1;
      const pos = raw < 0 ? raw + 1 : raw;
      const laneGain = smoothstep(0.18, 0.68, lane * 0.55 + shimmer * 0.65);
      const head = smoothstep(0.14, 0, pos) * (0.45 + 0.55 * laneGain);
      const tail = Math.exp(-pos * 3.1) * laneGain;
      const floorTone = smoothstep(-0.2, 0.65, mass) * (0.09 + 0.08 * energy);
      out.mass = clamp(mass, -MASS_PEAK, MASS_PEAK);
      out.shade = Math.min(1, floorTone + tail * 0.78 + head * 0.72);
      return;
    }
    case "signal": {
      const envDrift = noise3(x / 300 + drift * 0.45, depth * 0.75, 2.3);
      const env = Math.sin(x * 0.014 - time * 0.68 + shape.flow * 2.1 + envDrift * 1.6);
      const harm = Math.sin(x * 0.031 + time * 1.12 - shape.flow * 2.8) * (0.34 + 0.42 * energy);
      const fine = Math.sin(x * 0.056 - time * 1.65) * (0.12 + 0.28 * energy);
      const waveOffset = (env * 0.55 + harm * 0.32 + fine * 0.18) * 32 - ring * 10;
      const crestY = height - shape.mound * Math.max(0.12, fall);
      const relY = (y - crestY + waveOffset) / 22;
      const ribbons = 0.5 + 0.5 * Math.cos(relY * 2.6);
      const trace = smoothstep(0.24, 0.95, ribbons);
      const shimmer = 0.5 + 0.5 * Math.sin(x * 0.022 - time * 1.35 + Math.floor(relY) * 1.7);
      const baseGlow = smoothstep(-0.2, 2.6, relY) * 0.24;
      const cloudNoise = 0.55 * noise3(x / 260 + drift * 0.5, y / 145, depth * 0.75);
      out.mass = clamp(0.32 * env + 0.16 * harm + 0.44 * cloudNoise, -MASS_PEAK, MASS_PEAK);
      out.shade = Math.min(1, trace * (0.52 + 0.48 * shimmer) + baseGlow);
      return;
    }
    case "lattice": {
      const mass = 0.68 * noise3(x / 245 + drift * 0.55, y / 170, depth * 0.7);
      const gx = col % 4;
      const gy = row % 2;
      const isNode = gx === 0 && gy === 0;
      const isTick = (gx === 0 && gy === 1) || (gy === 0 && gx === 2);
      const diag = Math.sin(x * 0.011 - y * 0.013 - time * 0.48 + shape.flow * 1.9);
      const field = 0.58 * mass + 0.42 * diag;
      const glow = smoothstep(-0.32, 0.74, field + 0.18 * energy);
      out.mass = clamp(mass, -MASS_PEAK, MASS_PEAK);
      if (isNode) out.shade = Math.min(1, 0.64 + 0.36 * glow + 0.3 * ring);
      else if (isTick) out.shade = Math.min(1, 0.28 + 0.44 * glow + 0.18 * ring);
      else out.shade = 0.12 + 0.28 * smoothstep(-0.05, 0.82, field);
      return;
    }
  }
}

/** Fills `out` (cols * rows, row-major) with a ramp level per cell. */
export function fillLevels(out: Uint8Array, frame: FieldFrame): void {
  const { cols, rows, cellWidth, cellHeight, time, shape, clear, pointer, ripples } = frame;
  const variant = frame.variant ?? "strata";
  const fromVariant = frame.fromVariant && frame.fromVariant !== variant ? frame.fromVariant : null;
  const blend = fromVariant ? smoothstep(0, 1, frame.variantMix ?? 1) : 1;
  const blending = fromVariant !== null && blend < 1;
  const hasRipples = !!ripples && ripples.length > 0;
  const energy = shape.energy ?? 0;

  const height = rows * cellHeight;
  const drift = time * 0.01;
  const depth = time * 0.022;
  const top = ASCII_LEVELS - 1;
  const pointerStrength = pointer?.strength ?? 0;
  // Everything above the highest piece of content counts as over the conversation.
  let overheadTop = clear.length ? Infinity : -Infinity;
  for (const rect of clear) overheadTop = Math.min(overheadTop, rect.top);
  // With nothing above the mound, whole rows are known to be empty.
  const ceiling = shape.clouds > 0.004 || pointerStrength > 0 ? -Infinity : moundCeiling(height, shape);

  for (let row = 0; row < rows; row++) {
    const y = (row + 0.5) * cellHeight;
    if (y < ceiling) {
      out.fill(0, row * cols, (row + 1) * cols);
      continue;
    }
    for (let col = 0; col < cols; col++) {
      const x = (col + 0.5) * cellWidth;
      const index = row * cols + col;

      let reach = 1;
      for (let i = 0; i < clear.length && reach > 0; i++) {
        const rect = clear[i]!;
        const dx = Math.max(rect.left - x, 0, x - rect.right);
        const dy = Math.max(rect.top - y, 0, y - rect.bottom);
        if (rect.solid) {
          if (dx === 0 && dy === 0) reach = 0;
          continue;
        }
        const away = Math.hypot(dx, dy);
        reach = Math.min(reach, away <= shape.clearNear ? 0 : smoothstep(shape.clearNear, shape.clearFar, away));
      }
      if (reach === 0) { out[index] = 0; continue; }

      let ring = 0;
      if (hasRipples) {
        for (let i = 0; i < ripples.length; i++) {
          const r = ripples[i]!;
          if (r.strength <= 0.004) continue;
          const dist = Math.hypot(x - r.x, (y - r.y) * 1.4);
          const off = (dist - r.radius) / r.width;
          if (off > -2.6 && off < 2.6) ring += r.strength * Math.exp(-off * off);
        }
        if (ring > 1) ring = 1;
      }

      // The crest is highest in the middle; `into` is 0 on it and grows going down.
      const side = (x - shape.center) / shape.span;
      const baseFall = shape.floor + (1 - shape.floor) * Math.exp(-side * side * shape.taper);
      // Ripples gently widen the horizontal reach along the mound without ever exceeding fall = 1.
      const fall = ring > 0 ? Math.min(1, baseFall + 0.3 * ring * (1 - baseFall)) : baseFall;

      let mass: number;
      let shade: number;
      if (blending && fromVariant) {
        sampleVariant(sampleA, fromVariant, x, y, col, row, height, time, drift, depth, shape, fall, energy, ring);
        sampleVariant(sampleB, variant, x, y, col, row, height, time, drift, depth, shape, fall, energy, ring);
        mass = mix(sampleA.mass, sampleB.mass, blend);
        shade = mix(sampleA.shade, sampleB.shade, blend);
      } else {
        sampleVariant(sampleB, variant, x, y, col, row, height, time, drift, depth, shape, fall, energy, ring);
        mass = sampleB.mass;
        shade = sampleB.shade;
      }

      if (ring > 0) shade = Math.min(1, shade + 0.52 * ring);
      if (shape.sweep > 0.004) {
        const off = (x - shape.sweepAt) / SWEEP_WIDTH;
        shade = Math.min(1, shade + 0.6 * shape.sweep * Math.exp(-off * off));
      }

      const into = (y - (height - shape.mound * fall)) / (shape.soft * fall);
      let cover = shape.gain * smoothstep(-0.2, 0.55, into + mass * shape.rough);
      if (y < overheadTop) cover *= shape.overhead;
      // Above the mound only the strongest masses show, as faint drifting islands.
      cover = Math.max(cover, shape.clouds * smoothstep(0.1, 0.55, mass));
      // The pointer uncovers the field beneath it.
      if (pointerStrength > 0 && pointer) {
        const away = Math.hypot(x - pointer.x, y - pointer.y) / POINTER_RADIUS;
        if (away < 1.6) cover = Math.max(cover, 0.62 * pointerStrength * Math.exp(-away * away * 2.6));
      }

      const intensity = cover * (0.16 + 0.84 * shade) * reach;
      const level = Math.floor(intensity * top + cellGrain(col, row) * 1.2);
      out[index] = intensity <= 0.015 ? 0 : Math.min(top, level);
    }
  }
}
