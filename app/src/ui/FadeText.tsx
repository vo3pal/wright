import { useLayoutEffect, useRef, type HTMLAttributes } from "react";

/**
 * Single-line text that fades out at its right edge when it does not fit,
 * instead of ending in "…". The fade appears only while the text is actually
 * clipped, so short labels keep their last letters crisp.
 *
 * One shared ResizeObserver serves every instance; long lists stay cheap.
 * Text can also change width without its box resizing (the web font loading
 * in after first paint), so every instance re-checks once fonts are ready.
 */
type Check = { read: () => boolean; write: (clipped: boolean) => void };
const checks = new Map<Element, Check>();
let observer: ResizeObserver | null = null;
let fontsHooked = false;

function sharedObserver() {
  // Read every size first, then write: alternating reads and writes would
  // force a fresh layout per row on every frame of a resize.
  observer ??= new ResizeObserver((entries) => runChecks(entries.map((entry) => entry.target)));
  if (!fontsHooked && typeof document !== "undefined" && document.fonts) {
    fontsHooked = true;
    const recheckAll = () => runChecks([...checks.keys()]);
    void document.fonts.ready.then(recheckAll);
    document.fonts.addEventListener?.("loadingdone", recheckAll);
  }
  return observer;
}

function runChecks(targets: Element[]) {
  const results = targets.map((target) => {
    const check = checks.get(target);
    return check ? [check, check.read()] as const : null;
  });
  for (const result of results) if (result) result[0].write(result[1]);
}

export function FadeText({ children, className = "", ...rest }: HTMLAttributes<HTMLSpanElement>) {
  const ref = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const check: Check = {
      read: () => element.scrollWidth > element.clientWidth,
      write: (clipped) => { if (clipped !== (element.dataset.clipped === "true")) element.dataset.clipped = String(clipped); },
    };
    check.write(check.read());
    checks.set(element, check);
    sharedObserver().observe(element);
    return () => {
      checks.delete(element);
      sharedObserver().unobserve(element);
    };
  }, [children]);

  return <span ref={ref} className={`fade-text ${className}`} {...rest}>{children}</span>;
}
