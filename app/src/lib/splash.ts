/**
 * Controls the pre-JS startup splash defined in index.html (#wright-splash).
 * The splash renders before any script or bundle loads so the window never
 * flashes white or an empty layout; once React and the desktop host are ready,
 * this fades it out cleanly and removes it from the DOM.
 */

let dismissed = false;

export function dismissSplash(): void {
  if (dismissed || typeof document === "undefined") return;
  dismissed = true;
  const el = document.getElementById("wright-splash");
  if (!el) return;

  const reduced =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  if (reduced) {
    el.remove();
    return;
  }

  let removed = false;
  const cleanup = () => {
    if (removed) return;
    removed = true;
    el.remove();
  };
  el.addEventListener("transitionend", cleanup, { once: true });
  // Ensure removal even if the window is hidden/minimized and skips transitions.
  window.setTimeout(cleanup, 260);
  requestAnimationFrame(() => {
    el.classList.add("is-hiding");
  });
}
