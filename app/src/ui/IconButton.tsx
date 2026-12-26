import { forwardRef, type ButtonHTMLAttributes } from "react";

/**
 * Icon-only control: no border/background at rest, muted icon,
 * color-only hover feedback and a generous ≥40px tap target.
 * Every icon button REQUIRES an accessible name (aria-label). The same label
 * is its tooltip: the tooltip layer picks up data-tooltip everywhere.
 */

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  label: string;
  size?: "sm" | "md";
  /** Tooltip text when it should differ from the label, e.g. to carry a shortcut. */
  tip?: string;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  function IconButton({ label, tip, size = "md", className = "", children, ...rest }, ref) {
    // Chrome-level controls (title bar) keep the generous 40px target;
    // `sm` fits inside dense 28px list rows and card headers.
    const box = size === "sm" ? "h-7 w-7 rounded-full" : "h-10 w-10 rounded-full";
    return (
      <button
        ref={ref}
        aria-label={label}
        data-tooltip={tip ?? label}
        className={
          `inline-flex ${box} items-center justify-center text-secondary/75 ` +
          `transition-colors hover:bg-hover-wash hover:text-primary ` +
          `aria-[expanded=true]:bg-hover-wash aria-[expanded=true]:text-primary ` +
          `focus-visible:outline-1 focus-visible:outline-accent ` +
          `disabled:opacity-40 disabled:pointer-events-none cursor-pointer ${className}`
        }
        {...rest}
      >
        {children}
      </button>
    );
  },
);
