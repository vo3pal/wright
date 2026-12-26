/** Follow a moving scroll target without restarting a CSS smooth scroll on every token. */
export function createSmoothScroller() {
  let frame: number | null = null;
  let element: HTMLElement | null = null;
  let target = 0;

  const cancel = () => {
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
    element = null;
  };

  const tick = () => {
    if (!element) return;
    const limit = Math.max(0, element.scrollHeight - element.clientHeight);
    const destination = Math.max(0, Math.min(target, limit));
    const remaining = destination - element.scrollTop;
    if (Math.abs(remaining) < 1) {
      element.scrollTop = destination;
      frame = null;
      return;
    }
    element.scrollTop += remaining * 0.28;
    frame = window.requestAnimationFrame(tick);
  };

  return {
    scrollTo(nextElement: HTMLElement, nextTarget: number) {
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        cancel();
        nextElement.scrollTop = nextTarget;
        return;
      }
      if (element !== nextElement) cancel();
      element = nextElement;
      target = nextTarget;
      if (frame === null) frame = window.requestAnimationFrame(tick);
    },
    cancel,
    get running() { return frame !== null; },
  };
}
