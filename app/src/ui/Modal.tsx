import { createPortal } from "react-dom";
import { useEffect, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { IconButton } from "./IconButton";

/**
 * Modal — centered overlay (search, confirm revert). Focus is trapped while
 * open, Escape closes, and focus returns to the opener. The
 * overlay is quiet: no dim-the-world theatrics beyond a soft scrim.
 */
export function Modal({
  open,
  onClose,
  title,
  children,
  width = 560,
  showClose = true,
  returnFocus,
  className = "",
}: {
  open: boolean;
  onClose: () => void;
  title?: string;
  children: ReactNode;
  width?: number;
  showClose?: boolean;
  /** Stable trigger to restore after nested/conditional controls unmount. */
  returnFocus?: HTMLElement | null;
  /** Extra classes for the dialog box, e.g. to place it on a different surface. */
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<Element | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    previousFocus.current = document.activeElement;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
      if (e.key === "Tab" && ref.current) {
        // Trap focus within the modal.
        const focusable = ref.current.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"]):not([aria-disabled="true"])',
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
    document.addEventListener("keydown", onKey, true);
    const firstField =
      ref.current?.querySelector<HTMLElement>(
        "input:not(:disabled), textarea:not(:disabled), button:not(:disabled):not([aria-label='Close'])",
      ) ?? ref.current?.querySelector<HTMLElement>("button:not(:disabled)");
    firstField?.focus();
    return () => {
      document.removeEventListener("keydown", onKey, true);
      const fallback = previousFocus.current as HTMLElement | null;
      const target =
        returnFocus && document.contains(returnFocus)
          ? returnFocus
          : fallback && document.contains(fallback)
            ? fallback
            : null;
      target?.focus?.();
    };
  }, [open, returnFocus]);

  if (!open) return null;

  // Rendered on <body>: inside the transcript, a settled turn's
  // content-visibility (and a pane's will-change) would become the "screen"
  // a fixed overlay covers, clipping the backdrop and moving the dialog.
  return createPortal(
    <div
      className="overlay-scrim is-centered"
      onMouseDown={(e) => {
        if (e.button === 0 && e.target === e.currentTarget) onCloseRef.current();
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        style={{ width, maxWidth: "calc(100vw - 32px)" }}
        className={`overflow-hidden rounded-xl border border-border-strong/55 bg-sidebar shadow-(--popover-shadow) ${className}`}
      >
        {(title || showClose) && (
          <div className="flex items-center justify-between border-b border-surface/60 px-4 py-2.5">
            <span className="text-sm font-medium text-primary">{title}</span>
            {showClose && (
              <IconButton label="Close" size="sm" onClick={onClose}>
                <X size={15} />
              </IconButton>
            )}
          </div>
        )}
        {children}
      </div>
    </div>,
    document.body,
  );
}
