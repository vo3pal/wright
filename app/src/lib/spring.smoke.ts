import { Spring, SPRINGS, createManualTicker, setReducedMotion, springAt } from "./spring";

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

// Closed form
{
  const start = springAt(SPRINGS.settle, 100, 0, 0);
  check("a spring starts where it was put", start.offset === 100 && start.velocity === 0);
  const late = springAt(SPRINGS.settle, 100, 0, 2);
  check("a critically damped spring reaches its target", Math.abs(late.offset) < 0.001);
  let overshoot = false;
  for (let t = 0; t <= 1; t += 0.005) {
    if (springAt(SPRINGS.settle, 100, 0, t).offset < -0.0001) overshoot = true;
  }
  check("a critically damped spring never overshoots from rest", !overshoot);
  let bounced = false;
  for (let t = 0; t <= 1; t += 0.005) {
    if (springAt(SPRINGS.release, 100, 0, t).offset < -0.5) bounced = true;
  }
  check("the release spring overshoots slightly", bounced);
  check(
    "the release spring still settles",
    Math.abs(springAt(SPRINGS.release, 100, 0, 2).offset) < 0.001,
  );
  // The reported velocity matches the slope of the position.
  const h = 1e-5;
  for (const config of [SPRINGS.settle, SPRINGS.release]) {
    const a = springAt(config, 80, -300, 0.1);
    const b = springAt(config, 80, -300, 0.1 + h);
    check(
      `velocity is the derivative of position (damping ${config.damping})`,
      Math.abs((b.offset - a.offset) / h - a.velocity) < 0.05,
    );
  }
}

// Animated values
{
  const ticker = createManualTicker();
  let latest = { x: 0, y: 0 };
  let updates = 0;
  let rested = 0;
  const spring = new Spring({ x: 0, y: 0 }, values => { latest = values; updates += 1; }, { ticker });
  check("a new spring is at rest", spring.isResting);

  spring.to({ x: 100 }, SPRINGS.settle, { onRest: () => { rested += 1; } });
  check("aiming a spring starts it", !spring.isResting);
  ticker.advance(16);
  check("the value moves toward the target", latest.x > 0 && latest.x < 100);
  check("an untouched channel stays put", latest.y === 0);
  const midVelocity = spring.velocity().x;
  check("the value has velocity mid-flight", midVelocity > 0);

  // Retarget mid-flight: position and velocity carry over.
  ticker.advance(48);
  const before = spring.get().x;
  const beforeVelocity = spring.velocity().x;
  spring.to({ x: -50 });
  check("retargeting keeps the current position", Math.abs(spring.get().x - before) < 1e-9);
  check("retargeting keeps the current velocity", Math.abs(spring.velocity().x - beforeVelocity) < 1e-9);
  check("a replaced animation does not report rest", rested === 0);

  let done = false;
  spring.to({ x: -50 }, SPRINGS.settle, { onRest: () => { done = true; } });
  for (let i = 0; i < 200; i += 1) ticker.advance(16);
  check("the spring lands exactly on its target", latest.x === -50);
  check("the spring reports rest once", done && spring.isResting);
  const settledUpdates = updates;
  ticker.advance(160);
  check("a resting spring stops updating", updates === settledUpdates);

  // Release velocity is honoured.
  spring.jump({ x: 0 });
  spring.to({ x: 0 }, SPRINGS.release, { velocity: { x: 800 } });
  ticker.advance(32);
  check("a flick moves a spring that is already on target", latest.x > 5);
  for (let i = 0; i < 200; i += 1) ticker.advance(16);
  check("a flicked spring returns to its target", latest.x === 0);
}

// Reduced motion
{
  const ticker = createManualTicker();
  let latest = { x: 0 };
  let rested = false;
  const spring = new Spring({ x: 0 }, values => { latest = values; }, { ticker });
  setReducedMotion(true);
  spring.to({ x: 40 }, SPRINGS.settle, { onRest: () => { rested = true; } });
  setReducedMotion(false);
  check("reduced motion lands at once", latest.x === 40 && spring.isResting);
  check("reduced motion still reports rest", rested);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
