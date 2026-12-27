/**
 * Tooltip placement, kept pure so the smoke suite can check the geometry
 * without a DOM. The layer in Tooltip.tsx owns timing and events.
 */

export interface TooltipRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface TooltipPlacement {
  x: number;
  y: number;
  side: "above" | "below" | "beside";
}

/** Gap between the anchor and the tooltip, and the margin kept to the viewport. */
export const TOOLTIP_GAP = 7;
export const TOOLTIP_EDGE = 8;
/** A tip beside a menu row starts this far from the row, which clears the menu's own edge by the usual gap. */
export const TOOLTIP_BESIDE_GAP = 13;

/**
 * Centered over the anchor, above it when there is room, below when there is
 * not. When neither side fits fully the roomier one wins, clamped into the
 * viewport; horizontally the tip never leaves the screen.
 *
 * `beside` is for a row of a menu, where a tip above would cover the row
 * before it: the tip sits to the right of the anchor and level with it, or to
 * the left when the right has no room. With room on neither side it is placed
 * above or below as usual.
 */
export function placeTooltip(
  anchor: TooltipRect,
  tip: { width: number; height: number },
  viewport: { width: number; height: number },
  beside = false,
): TooltipPlacement {
  if (beside) {
    const right = anchor.right + TOOLTIP_BESIDE_GAP;
    const left = anchor.left - TOOLTIP_BESIDE_GAP - tip.width;
    const x = right + tip.width <= viewport.width - TOOLTIP_EDGE ? right : left >= TOOLTIP_EDGE ? left : null;
    const level = anchor.top + (anchor.bottom - anchor.top - tip.height) / 2;
    if (x !== null) return { x, y: Math.max(TOOLTIP_EDGE, Math.min(level, viewport.height - TOOLTIP_EDGE - tip.height)), side: "beside" };
  }
  const aboveY = anchor.top - TOOLTIP_GAP - tip.height;
  const belowY = anchor.bottom + TOOLTIP_GAP;
  const fitsAbove = aboveY >= TOOLTIP_EDGE;
  const fitsBelow = belowY + tip.height <= viewport.height - TOOLTIP_EDGE;
  let side: "above" | "below";
  if (fitsAbove) side = "above";
  else if (fitsBelow) side = "below";
  else {
    const roomAbove = anchor.top - TOOLTIP_GAP;
    const roomBelow = viewport.height - anchor.bottom - TOOLTIP_GAP;
    side = roomAbove >= roomBelow ? "above" : "below";
  }
  const center = anchor.left + (anchor.right - anchor.left) / 2;
  const x = Math.max(TOOLTIP_EDGE, Math.min(center - tip.width / 2, viewport.width - TOOLTIP_EDGE - tip.width));
  const y = side === "above"
    ? Math.max(TOOLTIP_EDGE, aboveY)
    : Math.min(belowY, Math.max(TOOLTIP_EDGE, viewport.height - TOOLTIP_EDGE - tip.height));
  return { x, y, side };
}

/** Controls that may be icon-only, in which case their aria-label is the tip. */
const LABELED_CONTROL = "button[aria-label], a[aria-label], [role='button'][aria-label], [role='tab'][aria-label], [role='radio'][aria-label]";

/**
 * The text an anchor offers: an explicit data-tooltip first, then the native
 * title, then — for a control with no visible text of its own — its
 * aria-label. Empty whitespace-only tips count as none.
 */
export function tooltipText(anchor: Element): string | null {
  const explicit = anchor.getAttribute("data-tooltip") ?? anchor.getAttribute("title");
  if (explicit && explicit.trim()) return explicit;
  if (explicit !== null) return null;
  if (!anchor.matches(LABELED_CONTROL)) return null;
  // A control with visible text already says what it is; only an icon-only
  // one leaves its name exclusively to the label. (svg carries no text.)
  if ((anchor.textContent ?? "").trim()) return null;
  const label = anchor.getAttribute("aria-label");
  return label && label.trim() ? label : null;
}

/**
 * The closest tooltip anchor at or above a target, or null. An anchor whose
 * popup is currently open (a menu it triggered) is skipped: the floating
 * surface already says what it is, and a tip beneath it reads as a bug.
 */
export function tooltipAnchor(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null;
  if (target.closest("[data-native-tooltip]")) return null;
  const anchor = target.closest(`[data-tooltip], [title], ${LABELED_CONTROL}`);
  if (!anchor || anchor.hasAttribute("data-native-tooltip") || anchor.getAttribute("aria-expanded") === "true") return null;
  return tooltipText(anchor) ? anchor : null;
}

/**
 * Adopt a native title as our own tip. The attribute must go before the
 * browser's own dwell timer fires, or both tips show at once.
 */
export function adoptTitle(anchor: Element): void {
  if (anchor.hasAttribute("data-native-tooltip")) return;
  const title = anchor.getAttribute("title");
  if (title !== null) {
    if (!anchor.hasAttribute("data-tooltip")) anchor.setAttribute("data-tooltip", title);
    anchor.removeAttribute("title");
  }
}
