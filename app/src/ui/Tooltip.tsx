/**
 * The app's one tooltip. A single layer watches the whole document, so any
 * element can carry a tip without wiring one up:
 *
 * - `data-tooltip="…"` is the explicit form.
 * - A native `title` is adopted on first hover and shown the same way, so the
 *   browser's own tip never appears anywhere in the app.
 * - Every IconButton tips its label automatically.
 *
 * The tip appears above the anchor after a short hover dwell, flips below
 * when there is no room, and stays inside the viewport. An anchor with
 * `data-tooltip-side="beside"` (a row of a menu) gets it beside it instead. Once one tip has
 * shown, neighbours appear right away. It hides on scroll, click, any key,
 * and when its anchor leaves the DOM, and it never traps the pointer.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { adoptTitle, placeTooltip, tooltipAnchor, tooltipText, type TooltipPlacement } from "./tooltipModel";

/** Hover dwell before the first tip; keyboard focus is a little quicker. */
const HOVER_DELAY = 400;
const FOCUS_DELAY = 200;
/** After a tip shows, neighbours open almost at once for this long. */
const REUSE_WINDOW = 1500;
const REUSE_DELAY = 60;

interface TipState {
  anchor: Element;
  text: string;
}

export function TooltipLayer() {
  const [tip, setTip] = useState<TipState | null>(null);
  const [placement, setPlacement] = useState<TooltipPlacement | null>(null);
  const tipRef = useRef<TipState | null>(null);
  const pendingAnchorRef = useRef<Element | null>(null);
  const showTimer = useRef(0);
  const lastShownAt = useRef(-Infinity);
  const lastPointerDownAt = useRef(-Infinity);
  const tipEl = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const show = (anchor: Element) => {
      adoptTitle(anchor);
      const text = tooltipText(anchor);
      // Its popup may have opened while the dwell timer ran.
      if (!text || anchor.getAttribute("aria-expanded") === "true") return;
      const next = { anchor, text };
      tipRef.current = next;
      setTip(next);
    };
    const hide = () => {
      window.clearTimeout(showTimer.current);
      pendingAnchorRef.current = null;
      if (tipRef.current) lastShownAt.current = Date.now();
      tipRef.current = null;
      setTip(null);
    };
    const schedule = (anchor: Element, delay: number) => {
      window.clearTimeout(showTimer.current);
      pendingAnchorRef.current = anchor;
      const fresh = Date.now() - lastShownAt.current < REUSE_WINDOW;
      showTimer.current = window.setTimeout(() => {
        if (pendingAnchorRef.current === anchor) show(anchor);
      }, fresh ? Math.min(delay, REUSE_DELAY) : delay);
    };

    // One mouseover pass settles everything: entering a descendant of the
    // same anchor re-finds it, entering anything else clears it.
    const onMouseOver = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-native-tooltip]")) {
        hide();
        return;
      }
      const anchor = tooltipAnchor(event.target);
      // Adopt the title now, not at show time: the browser's own tip must
      // never get its dwell, however short the hover ends up being.
      if (anchor) adoptTitle(anchor);
      if (anchor === tipRef.current?.anchor || anchor === pendingAnchorRef.current) return;
      hide();
      if (anchor) schedule(anchor, HOVER_DELAY);
    };
    // Leaving the window entirely fires no mouseover to catch.
    const onMouseOut = (event: MouseEvent) => {
      if (!event.relatedTarget) hide();
    };
    const onFocusIn = (event: FocusEvent) => {
      // Focus that came from a click is not keyboard navigation; the pointer
      // either shows its own tip or the press just hid one.
      if (Date.now() - lastPointerDownAt.current < 600) return;
      const anchor = tooltipAnchor(event.target);
      if (anchor) {
        adoptTitle(anchor);
        schedule(anchor, FOCUS_DELAY);
      }
    };
    const onFocusOut = (event: FocusEvent) => {
      // Only the anchor's own blur is a leave. A menu moves focus to the row
      // under the pointer, and that must not drop the tip the row is waiting for.
      const anchor = tooltipAnchor(event.target);
      if (anchor && (anchor === tipRef.current?.anchor || anchor === pendingAnchorRef.current)) hide();
    };
    const onKey = () => hide();
    const onScroll = () => hide();
    const onPointerDown = () => {
      lastPointerDownAt.current = Date.now();
      hide();
    };
    const onBlurWindow = () => hide();

    document.addEventListener("mouseover", onMouseOver, true);
    document.addEventListener("mouseout", onMouseOut, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("focusout", onFocusOut, true);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", onBlurWindow);
    window.addEventListener("resize", onBlurWindow);

    // A React re-render can take the anchor away without a mouse event.
    const guard = window.setInterval(() => {
      if (tipRef.current && !tipRef.current.anchor.isConnected) hide();
    }, 250);

    return () => {
      window.clearTimeout(showTimer.current);
      window.clearInterval(guard);
      document.removeEventListener("mouseover", onMouseOver, true);
      document.removeEventListener("mouseout", onMouseOut, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("focusout", onFocusOut, true);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", onBlurWindow);
      window.removeEventListener("resize", onBlurWindow);
    };
  }, []);

  useLayoutEffect(() => {
    if (!tip || !tipEl.current) {
      setPlacement(null);
      return;
    }
    if (!tip.anchor.isConnected) return;
    const rect = tip.anchor.getBoundingClientRect();
    const box = tipEl.current.getBoundingClientRect();
    setPlacement(placeTooltip(rect, { width: box.width, height: box.height }, { width: window.innerWidth, height: window.innerHeight },
      tip.anchor.getAttribute("data-tooltip-side") === "beside"));
  }, [tip]);

  if (!tip) return null;

  return createPortal(
    <div
      ref={tipEl}
      role="tooltip"
      data-side={placement?.side ?? "above"}
      className="wright-tooltip"
      style={placement
        ? { left: placement.x, top: placement.y }
        : { left: 0, top: 0, visibility: "hidden" }}
    >
      {tip.text}
    </div>,
    document.body,
  );
}
