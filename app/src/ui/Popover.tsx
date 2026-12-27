import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Popover — anchored floating surface (model selector, menus). Traps focus
 * loosely: Escape closes, outside click closes, focus returns to the anchor.
 */
export function Popover({
  open,
  onClose,
  onEscape,
  anchor,
  children,
  width = 320,
  align = "start",
  label = "Popover",
  className = "",
  holdOpen = false,
}: {
  open: boolean;
  onClose: () => void;
  /** Override Escape, e.g. to clear a search before dismissing the picker. */
  onEscape?: () => void;
  anchor: HTMLElement | null;
  children: ReactNode;
  width?: number;
  align?: "start" | "end";
  /** Every modal popover needs an exposed purpose, not an unnamed dialog. */
  label?: string;
  className?: string;
  /** A menu opened from inside owns Escape and outside clicks until it closes. */
  holdOpen?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState<DOMRect | null>(null);
  // Follow the anchor while open: layout around it can shift (a notice
  // appears, the composer re-centres) without any resize or scroll.
  useLayoutEffect(() => {
    if (!open || !anchor) return;
    let frame = 0;
    let last: DOMRect | null = null;
    let lastHeight = window.innerHeight;
    let lastWidth = window.innerWidth;
    const update = () => {
      const rect = anchor.getBoundingClientRect();
      if (!last || rect.top !== last.top || rect.left !== last.left || rect.right !== last.right || rect.bottom !== last.bottom || window.innerHeight !== lastHeight || window.innerWidth !== lastWidth) {
        last = rect; lastHeight = window.innerHeight; lastWidth = window.innerWidth;
        setBounds(rect);
      }
      frame = window.requestAnimationFrame(update);
    };
    update();
    return () => window.cancelAnimationFrame(frame);
  }, [open, anchor]);
  const previousFocus = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  const holdOpenRef = useRef(holdOpen);
  holdOpenRef.current = holdOpen;

  useEffect(() => {
    if (!open) return;
    previousFocus.current = document.activeElement as HTMLElement | null;
    const onKey = (e: KeyboardEvent) => {
      if (holdOpenRef.current) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        (onEscapeRef.current ?? onCloseRef.current)();
        return;
      }
      if (e.key === "Tab" && ref.current) {
        const focusable = ref.current.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
        );
        if (focusable.length === 0) return;
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    const onPointer = (e: MouseEvent) => {
      if (
        !holdOpenRef.current &&
        ref.current &&
        !ref.current.contains(e.target as Node) &&
        anchor &&
        !anchor.contains(e.target as Node)
      ) {
        onCloseRef.current();
      }
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onPointer);
    const focusId = window.requestAnimationFrame(() => {
      ref.current
        ?.querySelector<HTMLElement>(
          'input:not([disabled]), textarea:not([disabled]), button:not([disabled]), [href], select:not([disabled])',
        )
        ?.focus();
    });
    return () => {
      window.cancelAnimationFrame(focusId);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onPointer);
      (previousFocus.current ?? anchor)?.focus?.();
    };
  }, [open, anchor]);

  if (!open || !anchor) return null;

  const rect = bounds ?? anchor.getBoundingClientRect();
  const above = rect.top - 14;
  const below = window.innerHeight - rect.bottom - 14;
  const opensAbove = above >= Math.min(380, below);
  const style: React.CSSProperties = {
    position: "fixed",
    width,
    // Keep wide picker panels usable in a deliberately narrow desktop window
    // instead of letting their fixed width escape the viewport.
    maxWidth: "calc(100vw - 16px)",
    boxSizing: "border-box",
    left:
      align === "start"
        ? Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
        : Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)),
    ...(opensAbove ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }),
    maxHeight: Math.max(80, opensAbove ? above : below),
    zIndex: 60,
  };

  return createPortal(
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      style={style}
      className={`flex flex-col overflow-y-auto rounded-xl border border-border-strong/50 bg-sidebar shadow-(--popover-shadow) ${className}`}
    >
      {children}
    </div>, document.body
  );
}
