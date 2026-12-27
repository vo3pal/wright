/**
 * The move from the hello into setup. Pressing the hello's button swaps the
 * page under the heading, so the mark, the button and the heading's first
 * words are not the same elements before and after. This keeps a picture of
 * the hello as it is taken down and then plays setup in from it: the mark
 * travels to the title bar, "Welcome to" rolls into "Set up" while "Wright"
 * slides to its new place in the line, the panel and the steps arrive where
 * the mark stood, and the button turns into setup's where it stands.
 */

/** A picture older than this belongs to some other change of page. */
const FRESH_MS = 1500;
const EASE_OUT = "cubic-bezier(0.16, 1, 0.3, 1)";
const EASE_ROLL = "cubic-bezier(0.3, 0, 0.1, 1)";
const FLIGHT_MS = 780;
const ROLL_MS = 440;
const ARRIVE_MS = 640;

interface Piece { node: HTMLElement; rect: DOMRect }
interface Leaving { at: number; mark: Piece | null; button: Piece | null; lead: Piece | null; nameLeft: number | null }

const leaving = new WeakMap<Element, Leaving>();
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** A copy of one of the hello's elements and where it stood. Text takes its look with it, since the copy leaves its parent. */
function piece(wizard: HTMLElement, selector: string, text = false): Piece | null {
  const source = wizard.querySelector<HTMLElement>(selector);
  const rect = source?.getBoundingClientRect();
  if (!source || !rect || rect.width === 0) return null;
  const node = source.cloneNode(true) as HTMLElement;
  if (text) {
    const { font, letterSpacing, color, textAlign } = getComputedStyle(source);
    Object.assign(node.style, { font, letterSpacing, color, textAlign, whiteSpace: "nowrap" });
  }
  return { node, rect };
}

/** Call as the hello's button is pressed, while its elements are still laid out. */
export function captureHello(wizard: HTMLElement): void {
  if (reduced()) return;
  // Pressed while the hello was still arriving: it arrives at once, and setup plays in from the whole of it.
  for (const animation of wizard.getAnimations({ subtree: true })) {
    try { animation.finish(); } catch { /* one that never ends */ }
  }
  leaving.set(wizard, {
    at: performance.now(),
    mark: piece(wizard, ".ob-hello-mark"),
    button: piece(wizard, ".ob-primary"),
    lead: piece(wizard, ".ob-title-lead", true),
    nameLeft: wizard.querySelector(".ob-title-name")?.getBoundingClientRect().left ?? null,
  });
}

/** Call once setup's own elements are in the wizard. Does nothing unless the hello has only just left it. */
export function playSetupIn(wizard: HTMLElement): void {
  const from = leaving.get(wizard);
  leaving.delete(wizard);
  if (!from || performance.now() - from.at > FRESH_MS || reduced()) return;

  const origin = wizard.getBoundingClientRect();
  const layer = document.createElement("div");
  layer.className = "ob-ghosts";
  layer.setAttribute("aria-hidden", "true");
  layer.inert = true;
  const box = (rect: DOMRect, node: HTMLElement = document.createElement("div")) => {
    Object.assign(node.style, { position: "absolute", left: `${rect.left - origin.left}px`, top: `${rect.top - origin.top}px`, width: `${rect.width}px`, height: `${rect.height}px`, margin: "0", animation: "none" });
    layer.append(node);
    return node;
  };
  const find = (selector: string) => wizard.querySelector<HTMLElement>(selector);

  // The mark: across and up on two easings, so it travels to the title bar on an arc.
  const icon = find(".ob-brand img");
  if (from.mark && icon) {
    const to = icon.getBoundingClientRect();
    const carrier = box(from.mark.rect);
    Object.assign(from.mark.node.style, { display: "block", width: "100%", height: "100%", transformOrigin: "0 0", animation: "none" });
    carrier.append(from.mark.node);
    carrier.animate([{ transform: "translateX(0)" }, { transform: `translateX(${to.left - from.mark.rect.left}px)` }], { duration: FLIGHT_MS, easing: "cubic-bezier(0.5, 0, 0.15, 1)", fill: "forwards" });
    from.mark.node.animate(
      [{ transform: "translateY(0) scale(1)" }, { transform: `translateY(${to.top - from.mark.rect.top}px) scale(${to.width / from.mark.rect.width})` }],
      { duration: FLIGHT_MS, easing: "cubic-bezier(0.7, 0, 0.25, 1)", fill: "forwards" },
    );
    // The bar's own mark and name wait for it to land.
    icon.animate([{ opacity: 0 }, { opacity: 0 }], { duration: FLIGHT_MS });
    find(".ob-brand span")?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: FLIGHT_MS - 220, easing: "ease-out", fill: "backwards" });
  }

  // The heading: the old first words roll up out of their place in the line as the new ones roll in.
  const lead = find(".ob-title-lead");
  if (from.lead && lead) {
    const slot = box(from.lead.rect);
    slot.style.overflow = "hidden";
    from.lead.node.style.display = "block";
    slot.append(from.lead.node);
    from.lead.node.animate([{ transform: "translateY(0)", opacity: 1 }, { transform: "translateY(-100%)", opacity: 0 }], { duration: ROLL_MS, easing: EASE_ROLL, fill: "forwards" });
    lead.animate([{ transform: "translateY(100%)", opacity: 0 }, { transform: "translateY(0)", opacity: 1 }], { duration: ROLL_MS, easing: EASE_ROLL });
  }
  const name = find(".ob-title-name");
  if (from.nameLeft !== null && name) {
    name.animate([{ transform: `translateX(${from.nameLeft - name.getBoundingClientRect().left}px)` }, { transform: "translateX(0)" }], { duration: ROLL_MS, easing: EASE_OUT });
  }
  // The panel and the steps arrive where the mark stood, in its wake: the panel first, the steps once the mark has passed over their side.
  find(".ob-panel")?.animate([{ opacity: 0, transform: "scale(0.95)" }, { opacity: 1, transform: "none" }], { duration: ARRIVE_MS, delay: 120, easing: EASE_OUT, fill: "backwards" });
  find(".ob-steps")?.animate([{ opacity: 0, transform: "translateX(-18px)" }, { opacity: 1, transform: "none" }], { duration: ARRIVE_MS, delay: 300, easing: EASE_OUT, fill: "backwards" });

  // The button: the hello's fades over setup's, which glides from there if its page put it somewhere else.
  // Setup's label waits for the hello's to go, so the two are never read through each other.
  const button = find(".ob-footer .ob-primary");
  if (from.button && button) {
    const to = button.getBoundingClientRect();
    box(from.button.rect, from.button.node).animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, easing: "ease-in", fill: "forwards" });
    button.animate([{ color: "transparent" }, {}], { duration: 200, delay: 140, easing: "ease-out", fill: "backwards" });
    const dx = from.button.rect.left - to.left;
    const dy = from.button.rect.top - to.top;
    if (dx || dy) button.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: ARRIVE_MS, delay: 200, easing: EASE_OUT, fill: "backwards" });
  }

  wizard.append(layer);
  window.setTimeout(() => layer.remove(), FLIGHT_MS + 80);
}
