import type { ReactNode } from "react";

/** Screen-reader-only content. */
export function VisuallyHidden({ children }: { children: ReactNode }) {
  return (
    <span
      className="absolute h-px w-px overflow-hidden border-0 p-0 whitespace-nowrap"
      style={{ clip: "rect(0 0 0 0)", clipPath: "inset(50%)", margin: -1 }}
    >
      {children}
    </span>
  );
}
