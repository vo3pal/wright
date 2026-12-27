/**
 * Smoke: tooltip placement geometry. Run with tsx (see package.json test:layout).
 */
import assert from "node:assert/strict";
import { placeTooltip, TOOLTIP_BESIDE_GAP, TOOLTIP_EDGE, TOOLTIP_GAP } from "./tooltipModel";

const viewport = { width: 1000, height: 700 };
const tip = { width: 120, height: 26 };

// A button in the middle of the window: centered above it.
{
  const anchor = { left: 440, top: 300, right: 480, bottom: 328 };
  const placement = placeTooltip(anchor, tip, viewport);
  assert.equal(placement.side, "above");
  assert.equal(placement.x, 460 - 60, "centered on the anchor's midpoint");
  assert.equal(placement.y, 300 - TOOLTIP_GAP - 26, "sits the gap above the anchor");
}

// Flush against the left edge: the tip clamps inside the viewport.
{
  const anchor = { left: 0, top: 300, right: 30, bottom: 328 };
  const placement = placeTooltip(anchor, tip, viewport);
  assert.equal(placement.x, TOOLTIP_EDGE);
}

// Flush against the right edge: the tip clamps to the far margin.
{
  const anchor = { left: 960, top: 300, right: 1000, bottom: 328 };
  const placement = placeTooltip(anchor, tip, viewport);
  assert.equal(placement.x, 1000 - TOOLTIP_EDGE - 120);
}

// No room above (top row): flips below.
{
  const anchor = { left: 440, top: 4, right: 480, bottom: 32 };
  const placement = placeTooltip(anchor, tip, viewport);
  assert.equal(placement.side, "below");
  assert.equal(placement.y, 32 + TOOLTIP_GAP);
}

// Cramped on both sides: the roomier side wins.
{
  const anchor = { left: 440, top: 300, right: 480, bottom: 660 };
  const placement = placeTooltip(anchor, { width: 120, height: 26 }, viewport);
  assert.equal(placement.side, "above", "more room above this very tall anchor");
}
{
  const anchor = { left: 440, top: 30, right: 480, bottom: 640 };
  const placement = placeTooltip(anchor, { width: 120, height: 500 }, viewport);
  assert.equal(placement.y >= TOOLTIP_EDGE, true, "clamped inside the viewport");
  assert.equal(placement.y + 500 <= viewport.height - TOOLTIP_EDGE + 1, true);
}

// A wide tip wider than the viewport margin still clamps.
{
  const anchor = { left: 440, top: 300, right: 480, bottom: 328 };
  const placement = placeTooltip(anchor, { width: 1200, height: 26 }, viewport);
  assert.equal(placement.x, TOOLTIP_EDGE);
}

// A menu row asks for its tip beside it: to the right, level with the row.
{
  const row = { left: 400, top: 300, right: 580, bottom: 330 };
  const placement = placeTooltip(row, tip, viewport, true);
  assert.equal(placement.side, "beside");
  assert.equal(placement.x, 580 + TOOLTIP_BESIDE_GAP);
  assert.equal(placement.y, 300 + (30 - 26) / 2, "centered on the row");
}

// A menu at the right edge: the tip goes to the row's left.
{
  const row = { left: 800, top: 300, right: 980, bottom: 330 };
  const placement = placeTooltip(row, tip, viewport, true);
  assert.equal(placement.side, "beside");
  assert.equal(placement.x, 800 - TOOLTIP_BESIDE_GAP - 120);
}

// A row at the bottom edge keeps its tip inside the window.
{
  const row = { left: 400, top: 680, right: 580, bottom: 710 };
  const placement = placeTooltip(row, tip, viewport, true);
  assert.equal(placement.y, 700 - TOOLTIP_EDGE - 26);
}

// No room on either side of the row: above or below, as for any other anchor.
{
  const row = { left: 20, top: 300, right: 980, bottom: 330 };
  const placement = placeTooltip(row, tip, viewport, true);
  assert.equal(placement.side, "above");
  assert.equal(placement.y, 300 - TOOLTIP_GAP - 26);
}

console.log("tooltipModel.smoke: ok");
