import { createTurn, type ToolCallState, type Turn } from "@/state/turnReducer";
import {
  ASCII_LEVELS, FIELD_MOODS, FIELD_VARIANTS, VARIANT_RAMPS,
  fieldActivity, fieldSignal, fillLevels, isFieldVariant, isWorking, moundCeiling,
  noise3, pickNextVariant, rememberThreadVariant, resolveThreadVariant, shapeFor, variantForKey,
  type FieldActivity, type FieldFrame, type FieldVariant,
} from "./asciiFieldModel";

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean): void {
  if (condition) {
    passed += 1;
    console.log(`  ok   - ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL - ${name}`);
  }
}

const WIDTH = 104 * 10;
const HEIGHT = 46 * 16;
const base: FieldFrame = {
  cols: 104, rows: 46, cellWidth: 10, cellHeight: 16, time: 12,
  shape: shapeFor("home", WIDTH, HEIGHT, null), clear: [], pointer: null,
};
const cells = base.cols * base.rows;
const render = (frame: FieldFrame) => {
  const out = new Uint8Array(frame.cols * frame.rows);
  fillLevels(out, frame);
  return out;
};
const rowMean = (levels: Uint8Array, cols: number, from: number, to: number) => {
  let total = 0;
  for (let i = from * cols; i < to * cols; i++) total += levels[i]!;
  return total / ((to - from) * cols);
};
const sum = (levels: Uint8Array) => levels.reduce((total, level) => total + level, 0);

// Noise
{
  let low = Infinity, high = -Infinity, lattice = 0;
  for (let i = 0; i < 4000; i++) {
    const value = noise3(i * 0.173, i * 0.091 + 3, i * 0.047);
    low = Math.min(low, value);
    high = Math.max(high, value);
    lattice = Math.max(lattice, Math.abs(noise3(i % 40, (i * 7) % 40, (i * 13) % 40)));
  }
  check("noise stays within -1 to 1", low >= -1 && high <= 1);
  check("noise uses a real part of its range", low < -0.4 && high > 0.4);
  check("noise is zero on the lattice", lattice === 0);
  check("noise is continuous", Math.abs(noise3(1.3, 2.7, 0.4) - noise3(1.3001, 2.7, 0.4)) < 0.001);
}

// Variants & home field
{
  check(
    "every variant has a pure-ASCII ramp matching ASCII_LEVELS",
    FIELD_VARIANTS.every((variant) => {
      const ramp = VARIANT_RAMPS[variant];
      return ramp.length === ASCII_LEVELS && ramp[0] === " " && /^[\x20-\x7e]+$/.test(ramp);
    }),
  );

  const renders = new Map<FieldVariant, Uint8Array>();
  for (const variant of FIELD_VARIANTS) {
    const frame: FieldFrame = { ...base, variant };
    const levels = render(frame);
    renders.set(variant, levels);
    const upper = rowMean(levels, base.cols, 0, 12);
    const lower = rowMean(levels, base.cols, base.rows - 8, base.rows);
    let lit = 0;
    for (const level of levels) if (level > 0) lit += 1;

    check(`${variant}: every level is on the ramp`, levels.every((level) => level < ASCII_LEVELS));
    check(`${variant}: deterministic for the same frame`, render(frame).every((level, i) => level === levels[i]));
    check(`${variant}: moves with time`, render({ ...frame, time: 15 }).some((level, i) => level !== levels[i]));
    check(`${variant}: mound is densest along the bottom`, lower > 3.5 && lower > upper * 4);
    check(`${variant}: upper pane stays mostly empty`, upper < 1.5);
    check(`${variant}: most of the pane stays quiet`, lit / cells < 0.65);
  }

  let allDistinct = true;
  for (let i = 0; i < FIELD_VARIANTS.length; i++) {
    for (let j = i + 1; j < FIELD_VARIANTS.length; j++) {
      const a = renders.get(FIELD_VARIANTS[i]!)!;
      const b = renders.get(FIELD_VARIANTS[j]!)!;
      let diffs = 0;
      for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) diffs += 1;
      if (diffs < 200) allDistinct = false;
    }
  }
  check("every pair of variants looks genuinely distinct", allDistinct);

  // Cross-fade blending between variants
  const startBlend = render({ ...base, variant: "contours", fromVariant: "strata", variantMix: 0 });
  const midBlend = render({ ...base, variant: "contours", fromVariant: "strata", variantMix: 0.5 });
  const endBlend = render({ ...base, variant: "contours", fromVariant: "strata", variantMix: 1 });
  const strata = renders.get("strata")!;
  const contours = renders.get("contours")!;
  check("variantMix 0 matches outgoing variant", startBlend.every((level, i) => level === strata[i]));
  check("variantMix 1 matches incoming variant", endBlend.every((level, i) => level === contours[i]));
  check(
    "variantMix 0.5 sits between both variants",
    midBlend.some((level, i) => level !== strata[i]) && midBlend.some((level, i) => level !== contours[i]),
  );

  // Variant selection & session pinning
  check("isFieldVariant validates names", isFieldVariant("contours") && !isFieldVariant("unknown") && !isFieldVariant(null));
  const seenHash = new Set(Array.from({ length: 40 }, (_, i) => variantForKey(`thread-${i}`)));
  check("variantForKey is stable and spreads across variants", variantForKey("thread-a") === variantForKey("thread-a") && seenHash.size === FIELD_VARIANTS.length);

  const cycle1 = Array.from({ length: FIELD_VARIANTS.length }, () => pickNextVariant(null, () => 0.42));
  const cycle2 = Array.from({ length: FIELD_VARIANTS.length }, () => pickNextVariant(null, () => 0.42));
  check("pickNextVariant visits every variant in a cycle", new Set(cycle1).size === FIELD_VARIANTS.length && new Set(cycle2).size === FIELD_VARIANTS.length);
  check("pickNextVariant avoids back-to-back repeats across cycles", cycle1[cycle1.length - 1] !== cycle2[0]);

  rememberThreadVariant("session-thread-1", "lattice");
  check("rememberThreadVariant pins a started chat to its home variant", resolveThreadVariant("session-thread-1") === "lattice");
}

// Content clearance
{
  const clear = { left: 220, top: 250, right: 820, bottom: 470 };
  const levels = render({ ...base, clear: [clear] });
  const open = render(base);
  let inside = 0, beside = 0, far = true;
  for (let row = 0; row < base.rows; row++) {
    for (let col = 0; col < base.cols; col++) {
      const x = (col + 0.5) * base.cellWidth, y = (row + 0.5) * base.cellHeight;
      const index = row * base.cols + col;
      const dx = Math.max(clear.left - x, 0, x - clear.right), dy = Math.max(clear.top - y, 0, y - clear.bottom);
      const away = Math.hypot(dx, dy);
      if (away < 8) inside += levels[index]!;
      else if (away < 30) beside += levels[index]! - open[index]!;
      else if (away > 50 && levels[index] !== open[index]) far = false;
    }
  }
  check("no glyph touches the content block", inside === 0);
  check("glyphs thin out on the way to it", beside < 0);
  check("the field is untouched away from it", far);

  // An opaque surface only hides what is under it: the field runs up to its edge.
  const behind = render({ ...base, clear: [{ ...clear, solid: true }] });
  let under = 0, around = true;
  for (let index = 0; index < behind.length; index++) {
    const x = (index % base.cols + 0.5) * base.cellWidth, y = (Math.floor(index / base.cols) + 0.5) * base.cellHeight;
    if (x >= clear.left && x <= clear.right && y >= clear.top && y <= clear.bottom) under += behind[index]!;
    else if (behind[index] !== open[index]) around = false;
  }
  check("nothing is drawn under a solid surface", under === 0);
  check("the field runs right up to a solid surface", around);

  // Two pieces of content each keep their own clearing; the gap between them is not a block.
  const heading = { left: 380, top: 200, right: 660, bottom: 236 };
  const pair = render({ ...base, time: 300, clear: [heading, { ...clear, top: 330, solid: true }] });
  const whole = render({ ...base, time: 300, clear: [{ left: 220, top: 200, right: 820, bottom: 470 }] });
  let beyondHeading = 0;
  for (let index = 0; index < pair.length; index++) {
    const x = (index % base.cols + 0.5) * base.cellWidth, y = (Math.floor(index / base.cols) + 0.5) * base.cellHeight;
    if (y > 200 && y < 320 && (x < 320 || x > 720)) beyondHeading += pair[index]! - whole[index]!;
  }
  check("content is cleared piece by piece, not as one block", beyondHeading > 0);
}

// Pointer
{
  const pointer = { x: 520, y: 120, strength: 1 };
  const lifted = render({ ...base, pointer });
  const plain = render(base);
  let near = 0, elsewhere = 0;
  for (let row = 0; row < base.rows; row++) {
    for (let col = 0; col < base.cols; col++) {
      const index = row * base.cols + col;
      const delta = lifted[index]! - plain[index]!;
      const away = Math.hypot((col + 0.5) * base.cellWidth - pointer.x, (row + 0.5) * base.cellHeight - pointer.y);
      if (away < 120) near += delta;
      else if (away > 300) elsewhere += Math.abs(delta);
    }
  }
  check("the pointer raises the field around it", near > 0);
  check("the pointer leaves the rest alone", elsewhere === 0);
  const resting = render({ ...base, pointer: { ...pointer, strength: 0 } });
  check("a pointer with no strength changes nothing", resting.every((level, i) => level === plain[i]));
}

// Sizes
{
  check("an empty grid is fine", render({ ...base, cols: 0, rows: 0 }).length === 0);
  const narrow = render({ ...base, cols: 30, rows: 60, shape: shapeFor("home", 30 * 10, 60 * 16, null) });
  check("a narrow pane still gets a mound", rowMean(narrow, 30, 52, 60) > 3);
}

// Docked behind the composer
{
  const anchor = 150;
  const composer = { left: 140, top: HEIGHT - anchor, right: 900, bottom: HEIGHT - 16, solid: true };
  const docked = (activity: FieldActivity, time = 12, variant: FieldVariant = "strata"): FieldFrame => ({
    ...base,
    time,
    variant,
    shape: shapeFor(activity, WIDTH, HEIGHT, composer),
    clear: [composer],
  });
  const idle = render(docked("idle"));
  const editing = render(docked("editing"));

  // Nothing may sit over the conversation: every lit cell is near the composer.
  let highest = HEIGHT;
  let overText = 0;
  for (const variant of FIELD_VARIANTS) {
    for (let time = 0; time < 140; time += 13) {
      const levels = render(docked("editing", time, variant));
      for (let index = 0; index < levels.length; index++) {
        const y = (Math.floor(index / base.cols) + 0.5) * base.cellHeight;
        if (levels[index]) highest = Math.min(highest, y);
        if (y < composer.top) overText = Math.max(overText, levels[index]!);
      }
    }
  }
  check("the docked field stays low across every variant", highest > composer.top - 110);
  check("it still shows beside the composer", sum(idle) > 0);
  check("over the conversation it stays faint across every variant", overText > 0 && overText <= 7);
  check("a working agent raises it", sum(editing) > sum(idle) * 1.3);
  check("nothing is drawn under the composer", idle.every((level, index) => {
    const x = (index % base.cols + 0.5) * base.cellWidth, y = (Math.floor(index / base.cols) + 0.5) * base.cellHeight;
    return level === 0 || !(x > composer.left && x < composer.right && y > composer.top && y < composer.bottom);
  }));

  // Skipping the rows above the ceiling must never drop a glyph, for any variant or ripple.
  let same = true;
  const off = { x: -1e6, y: -1e6, strength: 1 };
  const sampleRipple = [{ x: (composer.left + composer.right) / 2, y: composer.top + 8, radius: 180, strength: 0.9, width: 90 }];
  for (const variant of FIELD_VARIANTS) {
    for (let time = 0; time < 120 && same; time += 19) {
      for (const activity of ["idle", "thinking", "inspecting", "editing", "testing", "compacting"] as const) {
        const frame: FieldFrame = { ...docked(activity, time, variant), ripples: sampleRipple };
        const skipped = render(frame);
        const full = render({ ...frame, pointer: off });
        if (skipped.some((level, i) => level !== full[i])) same = false;
      }
    }
  }
  check("skipping empty rows never drops a glyph (any variant, with ripples)", same);
  check("the ceiling sits above the mound", moundCeiling(HEIGHT, shapeFor("idle", WIDTH, HEIGHT, composer)) < HEIGHT - anchor);
  check("the docked mound centres on the composer", shapeFor("idle", WIDTH, HEIGHT, composer).center === (composer.left + composer.right) / 2 && shapeFor("home", WIDTH, HEIGHT, composer).center === WIDTH / 2);
  check("a pane with no composer still gets a low mound", shapeFor("idle", WIDTH, HEIGHT, null).mound < 100);

  // Far to the side of the composer the docked field is gone, however wide the pane.
  const wide: FieldFrame = { ...base, cols: 260, shape: shapeFor("editing", 2600, HEIGHT, { ...composer, left: 920, right: 1680 }), clear: [{ ...composer, left: 920, right: 1680 }] };
  const wideLevels = render(wide);
  let edge = 0, beside = 0;
  for (let index = 0; index < wideLevels.length; index++) {
    const col = index % wide.cols;
    if (col < 20 || col >= wide.cols - 20) edge += wideLevels[index]!;
    if (col >= 70 && col < 90) beside += wideLevels[index]!;
  }
  check("the docked field gathers around the composer", beside > 0 && edge === 0);

  const swept = render({ ...docked("inspecting"), shape: { ...shapeFor("inspecting", WIDTH, HEIGHT, composer), sweepAt: 60 } });
  const away = render({ ...docked("inspecting"), shape: { ...shapeFor("inspecting", WIDTH, HEIGHT, composer), sweepAt: 5000 } });
  let underBand = 0;
  for (let index = 0; index < swept.length; index++) if (index % base.cols < 12) underBand += swept[index]! - away[index]!;
  check("the sweep brightens the cells it crosses", underBand > 0);

  // Travelling composer ripple brightens the cells along its ring.
  const quietDocked = render(docked("idle"));
  const rippledDocked = render({
    ...docked("idle"),
    ripples: [{ x: (composer.left + composer.right) / 2, y: composer.top + 8, radius: 420, strength: 0.95, width: 90 }],
  });
  check("a composer ripple lifts the field along its wave", sum(rippledDocked) > sum(quietDocked));

  const still = shapeFor("writing", WIDTH, HEIGHT, composer);
  check("flow moves the bands", render({ ...docked("writing"), shape: { ...still, flow: 0.6 } }).some((level, i) => level !== render({ ...docked("writing"), shape: still })[i]));
}

// Moods
{
  const working: FieldActivity[] = ["thinking", "writing", "inspecting", "editing", "testing", "compacting"];
  check("only the home screen has islands", Object.entries(FIELD_MOODS).every(([activity, mood]) => (mood.clouds > 0) === (activity === "home")));
  check("working moods stand taller than idle", working.every((activity) => FIELD_MOODS[activity].lift > FIELD_MOODS.idle.lift));
  check("working moods turn over faster than idle", working.every((activity) => FIELD_MOODS[activity].speed > FIELD_MOODS.idle.speed));
  check("compacting draws inward with negative flow and narrower span", FIELD_MOODS.compacting.flow < 0 && FIELD_MOODS.compacting.spanScale < FIELD_MOODS.editing.spanScale);
  check(
    "semantic tints match testing, waiting, failed, and editing",
    FIELD_MOODS.testing.tint === "pass" &&
      FIELD_MOODS.waiting.tint === "warn" &&
      FIELD_MOODS.failed.tint === "fail" &&
      FIELD_MOODS.editing.tint === "accent",
  );
  check(
    "working covers the six active moods only",
    working.every((activity) => isWorking(activity)) &&
      !isWorking("idle") &&
      !isWorking("waiting") &&
      !isWorking("home") &&
      !isWorking("failed"),
  );
}

// Reading a turn
{
  const turn = (edit: (turn: Turn) => void = () => {}): Turn => {
    const made = createTurn("run-1", "Build a lobby", 0);
    edit(made);
    return made;
  };
  const call = (
    status: ToolCallState["status"],
    category: ToolCallState["category"] = "change",
    parent?: string,
  ): ToolCallState => ({
    activityId: "a", attemptId: "t", ordinal: 0, toolCallId: `call-${status}-${category}-${parent ?? "top"}`, queueId: "q", parentToolCallId: parent,
    name: "set_property", category, status, phase: "running", params: {}, folded: false,
  });
  const withCall = (state: ToolCallState) => turn((made) => { made.toolCalls[state.toolCallId] = state; });

  check("no turn is the home screen", fieldActivity(undefined) === "home");
  check("a fresh run is thinking", fieldActivity(turn()) === "thinking");
  const reasoningTurn = turn((made) => {
    made.items.push({ id: "r", kind: "reasoning", attemptId: "t", text: "hm", streaming: true, startedAt: 0, effort: "medium" as never });
  });
  check("streaming reasoning is thinking with reasoning flag", fieldActivity(reasoningTurn) === "thinking" && fieldSignal(reasoningTurn).reasoning);
  check("streaming prose is writing", fieldActivity(turn((made) => { made.items.push({ id: "p", kind: "prose", attemptId: "t", text: "Done", streaming: true }); })) === "writing");
  check("finished prose falls back to thinking", fieldActivity(turn((made) => { made.items.push({ id: "p", kind: "prose", attemptId: "t", text: "Done", streaming: false }); })) === "thinking");
  check("a call being assembled is writing", fieldActivity(withCall(call("announced"))) === "writing");
  check("a running inspect call is inspecting", fieldActivity(withCall(call("running", "inspect"))) === "inspecting");
  check("a running verify call is inspecting", fieldActivity(withCall(call("running", "verify"))) === "inspecting");
  check("a running change call is editing", fieldActivity(withCall(call("running", "change"))) === "editing");
  check("a running multi call is editing", fieldActivity(withCall(call("running", "multi"))) === "editing");
  check("a running luau call is editing", fieldActivity(withCall(call("running", "luau"))) === "editing");
  check("a running runtime call is testing", fieldActivity(withCall(call("running", "runtime"))) === "testing");
  check("a live playtest between calls is testing", fieldActivity(turn((made) => {
    made.activePlaytestId = "pt-1";
    made.playtests["pt-1"] = {
      activityId: "pt-1", toolCallId: "c1", mode: "play", status: "running", captureStatus: "receiving",
      logs: [], errorCount: 0, warningCount: 0, polls: 1, truncated: false,
    };
  })) === "testing");
  check("running compaction is compacting", fieldActivity(turn((made) => {
    made.items.push({ id: "c", kind: "compaction", status: "running" });
  })) === "compacting");
  check("a finished call is back to thinking", fieldActivity(withCall(call("done"))) === "thinking");
  check("a running child call alone is not editing", fieldActivity(withCall(call("running", "change", "parent"))) === "thinking");
  check("a pending approval is waiting", fieldActivity(turn((made) => {
    made.toolCalls.x = call("ready");
    made.approvals = { x: { approvalId: "ap", toolCallId: "x", name: "set_property", risk: "edit" as never, summary: {} as never, status: "waiting", requestedAt: 0 } };
  })) === "waiting");
  check("an answered approval is not", fieldActivity(turn((made) => {
    made.approvals = { x: { approvalId: "ap", toolCallId: "x", name: "set_property", risk: "edit" as never, summary: {} as never, status: "approved" as never, requestedAt: 0 } };
  })) === "thinking");
  check("waiting on another chat is waiting", fieldActivity(turn((made) => { made.waitingFor = { reason: "edit", operationId: "op" }; })) === "waiting");
  check("a failed run is failed", fieldActivity(turn((made) => { made.status = "failed"; })) === "failed");
  check("every other ending is idle", (["completed", "stopped", "interrupted", "indeterminate"] as const).every((status) => fieldActivity(turn((made) => { made.status = status; })) === "idle"));

  // Signal counters
  const sigTurn = turn((made) => {
    made.lastSequence = 14;
    made.toolCalls.a = call("done", "inspect");
    made.toolCalls.b = call("running", "change");
    made.toolCalls.c = call("failed", "change", "b");
    made.activePlaytestId = "pt-2";
    made.playtests["pt-2"] = {
      activityId: "pt-2", toolCallId: "pt", mode: "play", status: "running", captureStatus: "receiving",
      logs: [], errorCount: 2, warningCount: 0, polls: 1, truncated: false,
    };
  });
  const sig = fieldSignal(sigTurn);
  check("fieldSignal aggregates tool pulses and errors monotonically", sig.beat === 14 && sig.toolPulse === 5 && sig.toolError === 3 && sig.runId === "run-1");
  check("completed flag only sets on completed status", fieldSignal(turn((m) => { m.status = "completed"; })).completed && !fieldSignal(turn((m) => { m.status = "stopped"; })).completed);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
