/**
 * The move from the home screen into a chat. Sending the first message swaps
 * one tree for another, so nothing on screen is the same element before and
 * after. This keeps a picture of the home screen as it is taken down (where
 * its composer stood, and copies of its heading and starters) and then plays
 * the chat in from it: the docked composer travels down from where the centred
 * one was, the copies drift out, and the conversation fades in.
 */
import "./homeMorph.css";

/** A picture older than this belongs to some other change of scene. */
const FRESH_MS = 1500;
const EASE = "cubic-bezier(0.2, 0, 0, 1)";
const TRAVEL_MS = 480;
const LEAVE_MS = 240;

interface Ghost { node: HTMLElement; left: number; top: number; width: number; drift: number }
interface Leaving { at: number; composer: DOMRect | null; ghosts: Ghost[] }

const leaving = new WeakMap<Element, Leaving>();
const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Call as the home screen unmounts, while its elements are still laid out. */
export function captureHome(home: HTMLElement): void {
  const pane = home.closest<HTMLElement>("[data-chat-pane]");
  if (!pane || reduced()) return;
  const origin = pane.getBoundingClientRect();
  const ghosts: Ghost[] = [];
  // The heading leaves upward and the starters downward, away from the composer between them.
  for (const [selector, drift] of [[".welcome-heading", -20], [".starter-grid", 16]] as const) {
    const source = home.querySelector<HTMLElement>(selector);
    const rect = source?.getBoundingClientRect();
    if (!source || !rect || rect.width === 0) continue;
    ghosts.push({ node: source.cloneNode(true) as HTMLElement, left: rect.left - origin.left, top: rect.top - origin.top, width: rect.width, drift });
  }
  leaving.set(pane, { at: performance.now(), composer: home.querySelector(".composer-frame")?.getBoundingClientRect() ?? null, ghosts });
}

/** Call once the chat's own elements are in the pane. Does nothing unless the home screen has only just left it. */
export function playChatIn(pane: HTMLElement): void {
  const from = leaving.get(pane);
  leaving.delete(pane);
  if (!from || performance.now() - from.at > FRESH_MS || reduced()) return;

  const composer = pane.querySelector<HTMLElement>(".pane-composer .composer-frame");
  if (composer && from.composer) {
    const to = composer.getBoundingClientRect();
    const dx = from.composer.left + from.composer.width / 2 - (to.left + to.width / 2);
    const dy = from.composer.top - to.top;
    composer.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "translate(0, 0)" }], { duration: TRAVEL_MS, easing: EASE });
  }

  pane.querySelector<HTMLElement>(".chat-transcript")?.animate(
    [{ opacity: 0, transform: "translateY(12px)" }, { opacity: 1, transform: "translateY(0)" }],
    { duration: 360, delay: 110, easing: EASE, fill: "backwards" },
  );

  if (from.ghosts.length === 0) return;
  const layer = document.createElement("div");
  layer.className = "home-ghosts";
  layer.setAttribute("aria-hidden", "true");
  layer.inert = true;
  for (const ghost of from.ghosts) {
    Object.assign(ghost.node.style, { position: "absolute", left: `${ghost.left}px`, top: `${ghost.top}px`, width: `${ghost.width}px`, margin: "0" });
    layer.append(ghost.node);
    ghost.node.animate(
      [{ opacity: 1, transform: "translateY(0)" }, { opacity: 0, transform: `translateY(${ghost.drift}px)` }],
      { duration: LEAVE_MS, easing: EASE, fill: "forwards" },
    );
  }
  pane.append(layer);
  window.setTimeout(() => layer.remove(), LEAVE_MS + 60);
}
