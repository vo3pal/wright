import { useLayoutEffect, useState, type RefObject } from "react";

/** True only while the element has content scrolled out of view below it.
 *  Re-measures on scroll, on resize, and whenever `deps` change, so a fade
 *  never outlives the overflow that justified it. */
export function useOverflowBelow(ref: RefObject<HTMLElement | null>, deps: unknown[] = []): boolean {
  const [overflows, setOverflows] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) { setOverflows(false); return; }
    const measure = () => setOverflows(el.scrollHeight - el.scrollTop - el.clientHeight >= 2);
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", measure);
      observer.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return overflows;
}
