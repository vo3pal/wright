// Spring motion for direct manipulation: dragging and docking.
// Everything else in the app keeps its ease-out tokens.
//
// A spring here is the closed-form damped oscillator, evaluated from the moment
// it was last aimed. Retargeting samples the current value and velocity first, so
// an animation can be interrupted mid-flight and carry on without a jolt.

export interface SpringConfig {
  /** Seconds for one undamped period: smaller is snappier. */
  response: number;
  /** 1 settles with no overshoot; below 1 overshoots a little. */
  damping: number;
}

export const SPRINGS = {
  /** Layout settling and the drop placeholder. */
  settle: { response: 0.35, damping: 1 },
  /** A pane lifting off under the cursor. */
  lift: { response: 0.25, damping: 1 },
  /** A released pane landing; it carries the drag's velocity. */
  release: { response: 0.3, damping: 0.85 },
} as const satisfies Record<string, SpringConfig>;

/**
 * Where a spring is `t` seconds after it starts `offset` away from its target,
 * moving at `velocity` (units per second). Both results are relative to the target.
 */
export function springAt(
  config: SpringConfig,
  offset: number,
  velocity: number,
  t: number,
): { offset: number; velocity: number } {
  const omega = (2 * Math.PI) / Math.max(config.response, 0.001);
  const zeta = Math.min(Math.max(config.damping, 0.05), 1);
  if (zeta >= 1) {
    const c = velocity + omega * offset;
    const decay = Math.exp(-omega * t);
    return {
      offset: (offset + c * t) * decay,
      velocity: (velocity - c * omega * t) * decay,
    };
  }
  const sigma = zeta * omega;
  const omegaD = omega * Math.sqrt(1 - zeta * zeta);
  const b = (velocity + sigma * offset) / omegaD;
  const decay = Math.exp(-sigma * t);
  const cos = Math.cos(omegaD * t);
  const sin = Math.sin(omegaD * t);
  return {
    offset: decay * (offset * cos + b * sin),
    velocity: decay * ((b * omegaD - sigma * offset) * cos - (offset * omegaD + sigma * b) * sin),
  };
}

/** Drives every active spring from one animation-frame loop. */
export interface Ticker {
  add(step: (nowMs: number) => boolean): void;
  now(): number;
}

type Step = (nowMs: number) => boolean;

function createFrameTicker(): Ticker {
  const steps = new Set<Step>();
  let scheduled = false;
  const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
  const frame = () => {
    scheduled = false;
    const time = now();
    for (const step of [...steps]) {
      // One failing animation must not stop every other one.
      let more = false;
      try { more = step(time); } catch (error) { console.error(error); }
      if (!more) steps.delete(step);
    }
    schedule();
  };
  const schedule = () => {
    if (scheduled || steps.size === 0) return;
    scheduled = true;
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(frame);
    else setTimeout(frame, 16);
  };
  return {
    add(step) {
      steps.add(step);
      schedule();
    },
    now,
  };
}

/** A ticker advanced by hand, for tests. */
export function createManualTicker(): Ticker & { advance(ms: number): void } {
  const steps = new Set<Step>();
  let time = 0;
  return {
    add(step) {
      steps.add(step);
    },
    now: () => time,
    advance(ms) {
      time += ms;
      for (const step of [...steps]) {
        if (!step(time)) steps.delete(step);
      }
    },
  };
}

let defaultTicker: Ticker | null = null;
function sharedTicker(): Ticker {
  defaultTicker ??= createFrameTicker();
  return defaultTicker;
}

let reducedMotion = false;
/** With reduced motion on, springs land on their target at once. */
export function setReducedMotion(value: boolean): void {
  reducedMotion = value;
}

interface Channel {
  target: number;
  /** Offset from target and velocity at `startedAt`. */
  offset: number;
  velocity: number;
  startedAt: number;
  config: SpringConfig;
  resting: boolean;
}

export interface SpringOptions {
  ticker?: Ticker;
  /** A channel rests once it is this close to its target. */
  precision?: number;
}

/**
 * A set of named numbers that move together on springs. `onUpdate` is called at
 * most once per frame with the current values; write them straight to the DOM.
 */
export class Spring<K extends string> {
  private readonly channels: Record<K, Channel>;
  private readonly keys: K[];
  private readonly ticker: Ticker;
  private readonly precision: number;
  private running = false;
  private onRest: (() => void) | null = null;

  constructor(
    initial: Record<K, number>,
    private readonly onUpdate: (values: Record<K, number>) => void,
    options: SpringOptions = {},
  ) {
    this.ticker = options.ticker ?? sharedTicker();
    this.precision = options.precision ?? 0.01;
    this.keys = Object.keys(initial) as K[];
    const startedAt = this.ticker.now();
    this.channels = {} as Record<K, Channel>;
    for (const key of this.keys) {
      this.channels[key] = {
        target: initial[key],
        offset: 0,
        velocity: 0,
        startedAt,
        config: SPRINGS.settle,
        resting: true,
      };
    }
  }

  /** Current values, sampled now. */
  get(): Record<K, number> {
    return this.sample(this.ticker.now()).values;
  }

  /** Current velocities in units per second. */
  velocity(): Record<K, number> {
    return this.sample(this.ticker.now()).velocities;
  }

  get isResting(): boolean {
    return !this.running;
  }

  /** Move to the given values with no animation. */
  jump(values: Partial<Record<K, number>>): void {
    const now = this.ticker.now();
    for (const key of this.keys) {
      const value = values[key];
      if (value === undefined) continue;
      Object.assign(this.channels[key], { target: value, offset: 0, velocity: 0, startedAt: now, resting: true });
    }
    this.onUpdate(this.sample(now).values);
    if (this.keys.every(key => this.channels[key].resting)) this.finish();
  }

  /**
   * Aim at new targets from wherever the values are now. `velocity` overrides the
   * carried velocity for a channel, e.g. the pointer's speed at release.
   */
  to(
    targets: Partial<Record<K, number>>,
    config: SpringConfig = SPRINGS.settle,
    extra: { velocity?: Partial<Record<K, number>>; onRest?: () => void } = {},
  ): void {
    if (reducedMotion) {
      this.onRest = extra.onRest ?? null;
      this.jump(targets);
      this.finish();
      return;
    }
    const now = this.ticker.now();
    const current = this.sample(now);
    for (const key of this.keys) {
      const target = targets[key];
      if (target === undefined) continue;
      const channel = this.channels[key];
      channel.offset = current.values[key] - target;
      channel.velocity = extra.velocity?.[key] ?? current.velocities[key];
      channel.target = target;
      channel.startedAt = now;
      channel.config = config;
      channel.resting = false;
    }
    this.onRest = extra.onRest ?? null;
    if (!this.running) {
      this.running = true;
      this.ticker.add(time => this.step(time));
    }
  }

  private sample(now: number): { values: Record<K, number>; velocities: Record<K, number> } {
    const values = {} as Record<K, number>;
    const velocities = {} as Record<K, number>;
    for (const key of this.keys) {
      const channel = this.channels[key];
      if (channel.resting) {
        values[key] = channel.target;
        velocities[key] = 0;
        continue;
      }
      const t = Math.max(0, (now - channel.startedAt) / 1000);
      const state = springAt(channel.config, channel.offset, channel.velocity, t);
      values[key] = channel.target + state.offset;
      velocities[key] = state.velocity;
    }
    return { values, velocities };
  }

  private step(now: number): boolean {
    if (!this.running) return false;
    const { values, velocities } = this.sample(now);
    let moving = false;
    for (const key of this.keys) {
      const channel = this.channels[key];
      if (channel.resting) continue;
      const settled =
        Math.abs(values[key] - channel.target) < this.precision &&
        Math.abs(velocities[key]) < this.precision * 20;
      if (settled) {
        channel.resting = true;
        channel.offset = 0;
        channel.velocity = 0;
        values[key] = channel.target;
      } else {
        moving = true;
      }
    }
    this.onUpdate(values);
    if (!moving) this.finish();
    return moving;
  }

  private finish(): void {
    this.running = false;
    const done = this.onRest;
    this.onRest = null;
    done?.();
  }
}
