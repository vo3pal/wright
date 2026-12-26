import { useId, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { ChatGlyph, type ChatGlyphName } from "./ChatGlyph";
import { AnimatedCollapse } from "./AnimatedCollapse";

export function ArtifactFrame({
  glyph,
  leadingIcon,
  title,
  interactiveTitle = false,
  meta,
  status,
  open,
  onToggle,
  actions,
  children,
  footer,
  className = "",
}: {
  glyph?: ChatGlyphName;
  leadingIcon?: ReactNode;
  title: ReactNode;
  /** A linked title needs its own focus target beside the disclosure. */
  interactiveTitle?: boolean;
  meta?: ReactNode;
  status?: ReactNode;
  open: boolean;
  onToggle: () => void;
  actions?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
}) {
  const bodyId = useId();
  return (
    <section className={`chat-artifact ${className}`}>
      <div className="chat-artifact-header">
        {interactiveTitle ? <div className="chat-artifact-heading">
          <button type="button" aria-label={open ? "Collapse details" : "Expand details"}
            aria-expanded={open} aria-controls={bodyId} onClick={onToggle}
            className="chat-artifact-disclosure chat-artifact-icon-toggle">
            <span className="chat-icon-slot disclosure-icon-swap" aria-hidden="true">
              <span className="disclosure-icon-primary">{leadingIcon ?? (glyph ? <ChatGlyph name={glyph} /> : null)}</span>
              <ChevronDown size={12} strokeWidth={1.75} className={`disclosure-icon-chevron ${open ? "" : "is-closed"}`} />
            </span>
          </button>
          <span className="chat-artifact-title">{title}</span>
          {meta && <span className="chat-artifact-meta">{meta}</span>}
          {status && <span className="chat-artifact-status">{status}</span>}
          <button type="button" className="chat-artifact-detail-toggle" aria-label={open ? "Collapse details" : "Expand details"}
            aria-expanded={open} aria-controls={bodyId} onClick={onToggle}>
            <ChevronDown size={12} strokeWidth={1.75} className={open ? "" : "-rotate-90"} aria-hidden="true" />
          </button>
        </div> :
        <button
          type="button"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => {
            onToggle();
          }}
          className="chat-artifact-disclosure"
        >
          <span className="chat-icon-slot disclosure-icon-swap" aria-hidden="true">
            <span className="disclosure-icon-primary">{leadingIcon ?? (glyph ? <ChatGlyph name={glyph} /> : null)}</span>
            <ChevronDown size={12} strokeWidth={1.75} className={`disclosure-icon-chevron ${open ? "" : "is-closed"}`} />
          </span>
          <span className="chat-artifact-title">{title}</span>
          {meta && <span className="chat-artifact-meta">{meta}</span>}
          {status && <span className="chat-artifact-status">{status}</span>}
        </button>
        }
        {actions && <div className="chat-artifact-actions">{actions}</div>}
      </div>
      <AnimatedCollapse id={bodyId} open={open} className="chat-artifact-collapse" innerClassName="chat-artifact-collapse-inner">{() => <>
        <div className="chat-artifact-body">{children}</div>
        {footer && <div className="chat-artifact-footer">{footer}</div>}
      </>}</AnimatedCollapse>
    </section>
  );
}
