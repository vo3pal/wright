/**
 * The chat pane's backdrop: the field from asciiFieldModel.ts drawn as monospace
 * glyphs on a canvas behind the pane's content. On the home screen it is a tall
 * mound under the composer; once a chat starts it settles into a low glow behind
 * the docked composer and moves smoothly with what the agent is doing. It is
 * decoration only, so it is hidden from assistive tech, takes no pointer events,
 * and holds still under reduced motion.
 *
 * The pane marks what the glyphs must keep clear of with `data-ascii-clear`:
 * each child of that element gets its own clearing, and the composer, being
 * opaque, simply has the field run behind it. A screen with no composer (the
 * setup wizard) marks its own opaque bar with `data-ascii-anchor` instead.
 */
import { useLayoutEffect, useRef } from "react";
import {
  ASCII_LEVELS, FIELD_MOODS, FIELD_VARIANTS, VARIANT_RAMPS, cellGrain, fillLevels, isWorking, shapeFor,
  type FieldActivity, type FieldRect, type FieldRipple, type FieldShape, type FieldSignal, type FieldTint, type FieldVariant,
} from "./asciiFieldModel";
import "./asciiField.css";

const CELL_WIDTH = 8;
const CELL_HEIGHT = 14;
const FONT_SIZE = 10;
// Slow drift when quiet, silky 30 fps while the agent works, ripples travel, or variants cross-fade.
const IDLE_FRAME_MS = 1000 / 12;
const ACTIVE_FRAME_MS = 1000 / 30;
/** The frame shown when motion is reduced. */
const STILL_TIME = 40;
const HIDDEN_POLL_MS = 600;
/** Seconds for the field to settle into a new shape. */
const SETTLE = 0.44;
/** Seconds to cross-fade smoothly between two visual variants. */
const VARIANT_MORPH_SECONDS = 0.65;
/** How long the content is followed frame by frame after the home screen and a chat change places, in ms. */
const MORPH_MS = 900;
const SWEEP_SECONDS = 2.8;
const SWEEP_MARGIN = 180;
const MAX_RIPPLES = 3;

type Rgb = [number, number, number];
const EASED: Array<keyof FieldShape> = ["mound", "center", "span", "taper", "floor", "soft", "rough", "gain", "overhead", "clouds", "clearNear", "clearFar", "sweep"];
const VARIANT_INDEX = Object.fromEntries(FIELD_VARIANTS.map((name, i) => [name, i + 1])) as Record<FieldVariant, number>;

interface RippleState {
  x: number;
  y: number;
  age: number;
  duration: number;
  speed: number;
  width: number;
  peak: number;
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function channels(ctx: CanvasRenderingContext2D, color: string, fallback: Rgb): Rgb {
  ctx.fillStyle = "#000000";
  ctx.fillStyle = color;
  const hex = /^#([0-9a-f]{6})$/i.exec(String(ctx.fillStyle))?.[1];
  if (!hex) return fallback;
  const value = parseInt(hex, 16);
  return [value >> 16, (value >> 8) & 255, value & 255];
}

export function AsciiField({ signal, variant = "strata", bloom = 0 }: {
  signal: FieldSignal;
  variant?: FieldVariant;
  /** A counter: each time it rises, the field plays what it plays when a run completes. */
  bloom?: number;
}) {
  const backdropRef = useRef<HTMLDivElement>(null);
  const glowRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const initial = useRef({ signal, variant });
  const update = useRef<((signal: FieldSignal, variant: FieldVariant) => void) | null>(null);
  const playBloom = useRef<(() => void) | null>(null);
  const bloomSeen = useRef(bloom);

  useLayoutEffect(() => {
    const backdrop = backdropRef.current;
    const glow = glowRef.current;
    const canvas = canvasRef.current;
    const host = backdrop?.parentElement;
    const ctx = canvas?.getContext("2d");
    if (!backdrop || !glow || !canvas || !host || !ctx) return;

    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const pointer = { x: 0, y: 0, targetX: 0, targetY: 0, strength: 0, target: 0 };
    let current: FieldActivity = initial.current.signal.activity;
    let runSeen = initial.current.signal.runId;
    let beatSeen = initial.current.signal.beat;
    let toolPulseSeen = initial.current.signal.toolPulse;
    let toolErrorSeen = initial.current.signal.toolError;
    let reasoningActive = initial.current.signal.reasoning;

    let activeVariant: FieldVariant = initial.current.variant;
    let fromVariant: FieldVariant | null = null;
    let variantMix = 1;

    let levels = new Uint8Array(0);
    // Encodes (rampIndex << 4) | level so dirty-cell redraw catches both level and ramp changes.
    let shown = new Uint8Array(0);
    let cols = 0;
    let rows = 0;
    // Cells are whole device pixels, so repainting one never smears its neighbours.
    let scale = 1;
    let cellWidth = CELL_WIDTH;
    let cellHeight = CELL_HEIGHT;
    let fieldWidth = 0;
    let fieldHeight = 0;

    // Where the field is, and where it is heading.
    let shape = shapeFor(current, 0, 0, null);
    let goal = shape;
    let clear: FieldRect[] = [];
    // What the docked mound stands behind: the composer, or failing that all the content.
    let anchor: FieldRect | null = null;
    let cleared: Element | null = null;
    // The pieces inside it. One that grows or shrinks moves the ones after it, so each is watched.
    const pieces = new Set<Element>();
    let morphUntil = 0;
    // Each visit starts somewhere else in the field.
    let clock = Math.random() * 900;
    let speed = FIELD_MOODS[current].speed;
    let flowRate = 0;
    let flow = 0;
    let sweepPhase = 0;
    let sweepMode: "pingpong" | "glide" = FIELD_MOODS[current].sweepMode ?? "glide";
    let breath = 0;
    // Smooth attack/release envelope driven by incoming agent events.
    let energyTarget = 0;
    let energy = 0;
    // Gentle swell on run completion, plus brief semantic tint blooms.
    let pulse = 0;
    let passBloom = 0;
    let errorFlash = 0;
    let glowStrength = current === "home" ? 1 : 0.72;
    let glowPainted = -1;

    const ripples: RippleState[] = [];
    const activeRipples: FieldRipple[] = [];
    let lastRippleAt = 0;

    let quiet: Rgb = [160, 157, 171];
    let tints: Record<FieldTint, Rgb> = {
      accent: [180, 161, 245],
      pass: [126, 211, 155],
      warn: [231, 184, 106],
      fail: [240, 128, 138],
    };
    let faint = 0.2;
    let strong = 0.8;
    let tint: Rgb = tints[FIELD_MOODS[current].tint];
    let painted: Rgb = tint;
    let colors: string[] = [];

    let frame = 0;
    let poll = 0;
    let lastDraw = 0;
    let lastStep = 0;
    let settling = false;

    const spawnRipple = (peak: number, speedPx: number, duration: number, width: number, minGapMs = 260) => {
      if (motion.matches || current === "home" || fieldWidth === 0) return;
      const now = performance.now();
      if (minGapMs > 0 && now - lastRippleAt < minGapMs) return;
      lastRippleAt = now;
      if (ripples.length >= MAX_RIPPLES) ripples.shift();
      ripples.push({
        x: shape.center,
        y: anchor ? anchor.top + 8 : fieldHeight - 40,
        age: 0,
        duration,
        speed: speedPx,
        width,
        peak,
      });
    };

    /** One fill per ramp level: faint and neutral when sparse, the tint when dense. */
    const paint = () => {
      painted = [tint[0], tint[1], tint[2]];
      colors = Array.from({ length: ASCII_LEVELS }, (_, level) => {
        const t = level / (ASCII_LEVELS - 1);
        const tone = Math.min(1, Math.max(0, (t - 0.08) / 0.5));
        const [r, g, b] = quiet.map((from, i) => Math.round(from + (tint[i]! - from) * tone));
        return `rgba(${r}, ${g}, ${b}, ${(faint + (strong - faint) * t).toFixed(3)})`;
      });
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      shown.fill(0);
    };

    const readTheme = () => {
      const style = getComputedStyle(canvas);
      quiet = channels(ctx, style.getPropertyValue("--text-muted").trim(), quiet);
      tints = {
        accent: channels(ctx, style.getPropertyValue("--accent").trim(), tints.accent),
        pass: channels(ctx, style.getPropertyValue("--pass").trim(), tints.pass),
        warn: channels(ctx, style.getPropertyValue("--warn").trim(), tints.warn),
        fail: channels(ctx, style.getPropertyValue("--fail").trim(), tints.fail),
      };
      faint = Number(style.getPropertyValue("--ascii-alpha-min")) || faint;
      strong = Number(style.getPropertyValue("--ascii-alpha-max")) || strong;
      tint = tints[FIELD_MOODS[current].tint];
      paint();
      if (motion.matches) draw();
    };

    const draw = () => {
      if (cols === 0 || rows === 0) return;
      const blending = fromVariant !== null && fromVariant !== activeVariant && variantMix < 1;
      fillLevels(levels, {
        cols,
        rows,
        cellWidth: cellWidth / scale,
        cellHeight: cellHeight / scale,
        time: clock,
        shape,
        clear,
        pointer: pointer.strength > 0.01 ? pointer : null,
        variant: activeVariant,
        fromVariant: blending ? fromVariant : null,
        variantMix,
        ripples: activeRipples.length > 0 ? activeRipples : undefined,
      });
      const toRamp = VARIANT_RAMPS[activeVariant];
      const toTag = VARIANT_INDEX[activeVariant] << 4;
      const fromRamp = blending && fromVariant ? VARIANT_RAMPS[fromVariant] : toRamp;
      const fromTag = blending && fromVariant ? VARIANT_INDEX[fromVariant] << 4 : toTag;
      const mixCut = blending ? smoothstep(0, 1, variantMix) : 1;

      let fill = -1;
      for (let row = 0, index = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++, index++) {
          const level = levels[index]!;
          const useNext = !blending || cellGrain(col, row) < mixCut;
          const token = level === 0 ? 0 : (useNext ? toTag : fromTag) | level;
          if (token === shown[index]) continue;
          shown[index] = token;
          const x = col * cellWidth;
          const y = row * cellHeight;
          ctx.clearRect(x, y, cellWidth, cellHeight);
          if (level === 0) continue;
          if (level !== fill) ctx.fillStyle = colors[fill = level]!;
          const glyph = useNext ? toRamp[level]! : fromRamp[level]!;
          ctx.fillText(glyph, x + cellWidth / 2, y + cellHeight / 2);
        }
      }
    };

    /** Points the field at the shape its activity and the pane's layout call for. */
    const aim = () => {
      const mood = FIELD_MOODS[current];
      goal = shapeFor(current, fieldWidth, fieldHeight, anchor);
      backdrop.dataset.activity = current;
      backdrop.dataset.variant = activeVariant;
      if (mood.sweepMode) sweepMode = mood.sweepMode;
      const glowTint: FieldTint = errorFlash > 0.22 ? "fail" : passBloom > 0.22 ? "pass" : mood.tint;
      if (backdrop.dataset.tint !== glowTint) backdrop.dataset.tint = glowTint;
      // The soft light under the glyphs follows the mound's footprint.
      const docked = current !== "home";
      const width = docked ? `${Math.round(goal.span * 2.3)}px` : "";
      const height = docked ? `${Math.round(goal.mound * 1.7)}px` : "";
      const left = docked ? `${Math.round(goal.center)}px` : "";
      if (glow.style.getPropertyValue("--ascii-glow-width") !== width) glow.style.setProperty("--ascii-glow-width", width);
      if (glow.style.getPropertyValue("--ascii-glow-height") !== height) glow.style.setProperty("--ascii-glow-height", height);
      if (glow.style.getPropertyValue("--ascii-glow-left") !== left) glow.style.setProperty("--ascii-glow-left", left);
    };

    /** Reads where the content is now. Its pieces may be mid-animation. */
    const readClear = (box: DOMRect) => {
      const marked = host.querySelector("[data-ascii-clear]");
      if (marked !== cleared) {
        if (cleared) resize.unobserve(cleared);
        if (marked) resize.observe(marked);
        cleared = marked;
      }
      for (const piece of pieces) {
        if (piece.parentElement === marked) continue;
        resize.unobserve(piece);
        pieces.delete(piece);
      }
      for (const child of marked?.children ?? []) {
        if (pieces.has(child)) continue;
        pieces.add(child);
        resize.observe(child);
      }
      clear = [];
      let around: FieldRect | null = null;
      anchor = null;
      for (const child of marked?.children ?? []) {
        const rect = child.getBoundingClientRect();
        // Floating pieces (the changes pill) hover over the field, they do not push it.
        if (rect.width === 0 || rect.height === 0 || getComputedStyle(child).position === "absolute") continue;
        const piece: FieldRect = {
          left: rect.left - box.left,
          top: rect.top - box.top,
          right: rect.right - box.left,
          bottom: rect.bottom - box.top,
          solid: child.matches(".composer-frame, [data-ascii-anchor]"),
        };
        clear.push(piece);
        if (piece.solid) anchor = piece;
        around = around
          ? { left: Math.min(around.left, piece.left), top: Math.min(around.top, piece.top), right: Math.max(around.right, piece.right), bottom: Math.max(around.bottom, piece.bottom) }
          : { ...piece, solid: false };
      }
      anchor ??= around;
      aim();
    };

    const measure = (first = false) => {
      const box = canvas.getBoundingClientRect();
      scale = Math.min(window.devicePixelRatio || 1, 2);
      cellWidth = Math.round(CELL_WIDTH * scale);
      cellHeight = Math.round(CELL_HEIGHT * scale);
      const width = Math.round(box.width * scale);
      const height = Math.round(box.height * scale);
      // Resizing a canvas empties it and resets its drawing state.
      let repaint = first;
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        repaint = true;
      }
      cols = Math.ceil(width / cellWidth);
      rows = Math.ceil(height / cellHeight);
      fieldWidth = (cols * cellWidth) / scale;
      fieldHeight = (rows * cellHeight) / scale;
      if (levels.length !== cols * rows) {
        levels = new Uint8Array(cols * rows);
        shown = new Uint8Array(cols * rows);
        repaint = true;
      }
      if (repaint) {
        ctx.clearRect(0, 0, width, height);
        shown.fill(0);
      }
      ctx.font = `500 ${FONT_SIZE * scale}px ${getComputedStyle(canvas).fontFamily}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      readClear(box);
      if (first) {
        shape = { ...goal, flow, sweep: motion.matches ? 0 : goal.sweep, energy: 0 };
        tint = tints[FIELD_MOODS[current].tint];
        if (tint !== painted) paint();
      }
      draw();
    };

    /** Moves the field `dt` seconds along, and notes whether it is still settling. */
    const step = (dt: number) => {
      const mood = FIELD_MOODS[current];
      const working = isWorking(current);
      const ease = 1 - Math.exp(-dt / SETTLE);

      // Smooth attack/release energy envelope for silky streaming cadence.
      energyTarget *= Math.exp(-dt / 1.15);
      if (reasoningActive && current === "thinking") energyTarget = Math.max(energyTarget, 0.34);
      const energyTau = energyTarget > energy ? 0.16 : 0.72;
      energy += (energyTarget - energy) * (1 - Math.exp(-dt / energyTau));

      pulse *= Math.exp(-dt / 0.85);
      passBloom *= Math.exp(-dt / 1.35);
      errorFlash *= Math.exp(-dt / 0.9);
      breath += dt;

      if (pointer.strength > 0.005 || pointer.target > 0) {
        const ptrEase = 1 - Math.exp(-dt / 0.075);
        pointer.x += (pointer.targetX - pointer.x) * ptrEase;
        pointer.y += (pointer.targetY - pointer.y) * ptrEase;
      }

      if (fromVariant !== null && variantMix < 1) {
        variantMix = Math.min(1, variantMix + dt / VARIANT_MORPH_SECONDS);
        if (variantMix >= 1) fromVariant = null;
      }

      speed += (mood.speed * (working ? 0.68 + 0.62 * energy : 1) - speed) * ease;
      clock += dt * speed;
      flowRate += (mood.flow - flowRate) * ease;
      flow += dt * flowRate * (0.55 + 0.85 * energy);
      if (mood.sweep > 0 || shape.sweep > 0.005) {
        sweepPhase = (sweepPhase + dt / SWEEP_SECONDS) % 1;
      }

      // Advance travelling composer ripples.
      activeRipples.length = 0;
      for (let i = ripples.length - 1; i >= 0; i--) {
        const item = ripples[i]!;
        item.age += dt;
        if (item.age >= item.duration) {
          ripples.splice(i, 1);
          continue;
        }
        const progress = item.age / item.duration;
        const fadeIn = smoothstep(0, 0.14, item.age);
        const fadeOut = Math.pow(1 - progress, 1.6);
        activeRipples.push({
          x: item.x,
          y: item.y,
          radius: item.age * item.speed,
          strength: item.peak * fadeIn * fadeOut,
          width: item.width,
        });
      }

      settling =
        pulse > 0.015 ||
        passBloom > 0.015 ||
        errorFlash > 0.015 ||
        energy > 0.02 ||
        activeRipples.length > 0 ||
        fromVariant !== null;

      const docked = current !== "home";
      const breathWave = Math.sin(breath * 1.65);
      for (const key of EASED) {
        let to = goal[key] as number;
        if (docked && key === "mound") {
          to += mood.lift * mood.breathe * breathWave + 12 * energy + 24 * pulse;
        }
        if (docked && key === "gain") {
          to = Math.min(1, to + 0.12 * energy + 0.28 * pulse);
        }
        const currentVal = shape[key] as number;
        if (Math.abs(to - currentVal) > Math.max(0.5, Math.abs(to)) * 0.018) settling = true;
        (shape[key] as number) = currentVal + (to - currentVal) * ease;
      }
      shape.flow = flow;
      shape.energy = energy;

      const sweepSpan = Math.max(shape.span * 1.5, 340);
      if (sweepMode === "pingpong") {
        shape.sweepAt = shape.center - Math.cos(sweepPhase * Math.PI * 2) * sweepSpan;
      } else {
        const edge = sweepSpan + SWEEP_MARGIN;
        shape.sweepAt = shape.center - edge + sweepPhase * edge * 2;
      }

      // Blend target tint with brief completion (--pass) or tool-error (--fail) blooms.
      const baseTint = tints[mood.tint];
      let wantR = baseTint[0];
      let wantG = baseTint[1];
      let wantB = baseTint[2];
      if (passBloom > 0.01) {
        const k = Math.min(0.7, passBloom);
        wantR += (tints.pass[0] - wantR) * k;
        wantG += (tints.pass[1] - wantG) * k;
        wantB += (tints.pass[2] - wantB) * k;
      }
      if (errorFlash > 0.01) {
        const k = Math.min(0.65, errorFlash);
        wantR += (tints.fail[0] - wantR) * k;
        wantG += (tints.fail[1] - wantG) * k;
        wantB += (tints.fail[2] - wantB) * k;
      }
      const want: Rgb = [wantR, wantG, wantB];
      const tintSettled = !tint.some((value, i) => Math.abs(want[i]! - value) > 0.5);
      if (tintSettled) {
        tint = want;
      } else {
        settling = true;
        tint = tint.map((value, i) => value + (want[i]! - value) * ease) as Rgb;
      }
      const colorMoved = tint.some((value, i) => Math.abs(painted[i]! - value) > 2.5);
      const finalSnap = tintSettled && tint.some((value, i) => Math.abs(painted[i]! - value) > 0.1);
      if (colorMoved || finalSnap) paint();

      // Keep the CSS ambient glow aligned with energy, breathing, and semantic blooms.
      const glowTint: FieldTint = errorFlash > 0.22 ? "fail" : passBloom > 0.22 ? "pass" : mood.tint;
      if (backdrop.dataset.tint !== glowTint) backdrop.dataset.tint = glowTint;
      const targetGlow = current === "home"
        ? 1
        : current === "idle"
          ? 0.72 + 0.06 * (0.5 + 0.5 * breathWave) + 0.35 * pulse
          : current === "failed"
            ? 0.78
            : current === "waiting"
              ? 0.9 + 0.16 * (0.5 + 0.5 * Math.sin(breath * 1.4))
              : 0.94 + 0.26 * energy + 0.14 * mood.breathe * (0.5 + 0.5 * breathWave) + 0.32 * pulse;
      glowStrength += (targetGlow - glowStrength) * ease;
      if (Math.abs(glowStrength - glowPainted) > 0.025) {
        glowPainted = glowStrength;
        glow.style.setProperty("--ascii-glow-opacity", glowStrength.toFixed(2));
      }
    };

    const tick = (now: number) => {
      // A pane behind another keeps its canvas; look again later instead of drawing.
      if (canvas.checkVisibility && !canvas.checkVisibility({ visibilityProperty: true })) {
        poll = window.setTimeout(() => { frame = requestAnimationFrame(tick); }, HIDDEN_POLL_MS);
        return;
      }
      frame = requestAnimationFrame(tick);
      const lively =
        settling ||
        isWorking(current) ||
        pointer.target > 0 ||
        pointer.strength > 0.01 ||
        now < morphUntil;
      if (now - lastDraw < (lively ? ACTIVE_FRAME_MS : IDLE_FRAME_MS) - 2) return;
      const dt = lastStep === 0 ? 0 : Math.min(0.25, (now - lastStep) / 1000);
      lastDraw = lastStep = now;
      pointer.strength += (pointer.target - pointer.strength) * (1 - Math.exp(-Math.max(dt, 0.016) / 0.14));
      // While the scene changes the composer travels: follow it, so its clearing and the mound go with it.
      if (now < morphUntil) readClear(canvas.getBoundingClientRect());
      step(dt);
      draw();
    };

    const stop = () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(poll);
    };

    const start = () => {
      stop();
      if (motion.matches) {
        clock = STILL_TIME;
        pointer.strength = pointer.target = 0;
        ripples.length = 0;
        activeRipples.length = 0;
        fromVariant = null;
        variantMix = 1;
        measure(true);
      } else {
        lastStep = 0;
        frame = requestAnimationFrame(tick);
      }
    };

    update.current = (nextSignal, nextVariant) => {
      const next = nextSignal.activity;
      const sameRun = nextSignal.runId !== null && nextSignal.runId === runSeen;

      if (nextVariant !== activeVariant) {
        if (motion.matches) {
          fromVariant = null;
          activeVariant = nextVariant;
          variantMix = 1;
        } else {
          fromVariant = activeVariant;
          activeVariant = nextVariant;
          variantMix = 0;
        }
        backdrop.dataset.variant = nextVariant;
      }

      if (!sameRun) {
        const startingFresh = isWorking(next) && nextSignal.beat <= 3;
        runSeen = nextSignal.runId;
        beatSeen = nextSignal.beat;
        toolPulseSeen = nextSignal.toolPulse;
        toolErrorSeen = nextSignal.toolError;
        reasoningActive = nextSignal.reasoning;
        if (startingFresh) {
          energyTarget = Math.max(energyTarget, 0.45);
          if (current !== "home") spawnRipple(0.55, 290, 1.15, 86, 0);
        }
      } else {
        if (nextSignal.beat !== beatSeen) {
          beatSeen = nextSignal.beat;
          if (isWorking(next)) energyTarget = Math.min(1, energyTarget + 0.24);
        }
        if (nextSignal.toolError > toolErrorSeen) {
          toolErrorSeen = nextSignal.toolError;
          if (isWorking(next)) {
            errorFlash = Math.min(1, errorFlash + 0.65);
            spawnRipple(0.75, 250, 1.0, 72, 240);
          }
        } else if (nextSignal.toolPulse > toolPulseSeen) {
          toolPulseSeen = nextSignal.toolPulse;
          if (isWorking(next)) {
            const strongEdit = next === "editing" || next === "testing";
            spawnRipple(strongEdit ? 0.68 : 0.52, strongEdit ? 330 : 290, 1.1, 82, 280);
          }
        }
        reasoningActive = nextSignal.reasoning;
      }

      if (next === current) {
        if (motion.matches) measure(true);
        return;
      }
      if (sameRun && isWorking(current) && next === "idle") {
        if (nextSignal.completed) {
          pulse = 1;
          passBloom = 0.72;
          spawnRipple(0.95, 340, 1.45, 108, 0);
        } else {
          pulse = 0.32;
        }
      } else if (sameRun && isWorking(current) && next === "failed") {
        spawnRipple(0.5, 210, 1.0, 82, 0);
      }
      if ((current === "home") !== (next === "home")) morphUntil = performance.now() + MORPH_MS;
      if (next !== "home") pointer.target = 0;
      current = next;
      measure(motion.matches);
    };

    playBloom.current = () => {
      if (motion.matches) return;
      pulse = 1;
      passBloom = 0.72;
      spawnRipple(0.95, 340, 1.45, 108, 0);
    };

    const onPointerMove = (event: PointerEvent) => {
      // Only the home screen has room to uncover the field under the pointer.
      if (motion.matches || current !== "home") return;
      const box = canvas.getBoundingClientRect();
      const px = event.clientX - box.left;
      const py = event.clientY - box.top;
      if (pointer.strength < 0.02) {
        pointer.x = px;
        pointer.y = py;
      }
      pointer.targetX = px;
      pointer.targetY = py;
      pointer.target = 1;
    };
    const onPointerLeave = () => { pointer.target = 0; };
    const remeasure = () => measure();

    const resize = new ResizeObserver(remeasure);
    resize.observe(canvas);
    // The theme is a root attribute, set outside this component's render.
    const themed = new MutationObserver(readTheme);
    themed.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    readTheme();
    measure(true);
    start();
    // The mono face may still be loading on a cold start.
    let disposed = false;
    void document.fonts?.load(ctx.font).then(() => {
      if (disposed) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      shown.fill(0);
      draw();
    });

    host.addEventListener("scroll", remeasure, { capture: true, passive: true });
    host.addEventListener("pointermove", onPointerMove, { passive: true });
    host.addEventListener("pointerleave", onPointerLeave);
    motion.addEventListener("change", start);
    return () => {
      disposed = true;
      update.current = null;
      playBloom.current = null;
      stop();
      resize.disconnect();
      themed.disconnect();
      host.removeEventListener("scroll", remeasure, { capture: true });
      host.removeEventListener("pointermove", onPointerMove);
      host.removeEventListener("pointerleave", onPointerLeave);
      motion.removeEventListener("change", start);
    };
  }, []);

  useLayoutEffect(() => {
    update.current?.(signal, variant);
  }, [
    signal.activity,
    signal.runId,
    signal.beat,
    signal.toolPulse,
    signal.toolError,
    signal.completed,
    signal.reasoning,
    variant,
  ]);

  useLayoutEffect(() => {
    if (bloom > bloomSeen.current) playBloom.current?.();
    bloomSeen.current = bloom;
  }, [bloom]);

  return (
    <div ref={backdropRef} className="ascii-backdrop" aria-hidden="true">
      <div ref={glowRef} className="ascii-glow" />
      <canvas ref={canvasRef} className="ascii-field" />
    </div>
  );
}
