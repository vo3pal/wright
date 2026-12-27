import { useLayoutEffect, useState, type ReactNode } from "react";

/** Keep content mounted through the closing transition, then release heavy
 * Markdown and diff trees. A newly opened panel mounts before it expands. */
export function AnimatedCollapse({ id, open, className, innerClassName, children }: {
  id: string;
  open: boolean;
  className: string;
  innerClassName: string;
  children: () => ReactNode;
}) {
  const [mounted, setMounted] = useState(open);
  const [expanded, setExpanded] = useState(open);

  useLayoutEffect(() => {
    if (open) {
      setMounted(true);
      let secondFrame = 0;
      const firstFrame = requestAnimationFrame(() => {
        secondFrame = requestAnimationFrame(() => setExpanded(true));
      });
      return () => {
        cancelAnimationFrame(firstFrame);
        cancelAnimationFrame(secondFrame);
      };
    }
    setExpanded(false);
    // Also unmount when reduced motion prevents transitionend.
    const timer = window.setTimeout(() => setMounted(false), 280);
    return () => window.clearTimeout(timer);
  }, [open]);

  return (
    <div
      id={id}
      className={`${className} ${expanded ? "is-open" : ""}`}
      aria-hidden={!open}
      inert={!open}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && !open && event.propertyName === "grid-template-rows") {
          setMounted(false);
        }
      }}
    >
      <div className={innerClassName}>{mounted ? children() : null}</div>
    </div>
  );
}
