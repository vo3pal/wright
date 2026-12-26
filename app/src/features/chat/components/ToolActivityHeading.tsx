import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";

/** The disclosure fills the row; Studio links sit beside it as independent
 * controls, so selecting an object never toggles its tool details. */
export function ToolActivityHeading({ icon, children, open, bodyId, label, onToggle, active, failed }: {
  icon: ReactNode;
  children: ReactNode;
  open: boolean;
  bodyId: string;
  label: string;
  onToggle: () => void;
  active?: boolean;
  failed?: boolean;
}) {
  return <div className="inspection-entry-heading tool-activity-heading chat-activity-row">
    <button type="button" className="tool-activity-disclosure" aria-expanded={open} aria-controls={bodyId}
      aria-label={`${open ? "Collapse" : "Expand"} ${label}`} onClick={onToggle} />
    <span className="chat-icon-slot" aria-hidden="true">{icon}</span>
    <span className={`tool-activity-label min-w-0 truncate ${active ? "shimmer-text" : failed ? "text-fail" : ""}`}>{children}</span>
    <span className="inspection-result-toggle" aria-hidden="true">
      <ChevronDown size={12} strokeWidth={1.75} className={open ? "" : "-rotate-90"} />
    </span>
  </div>;
}
