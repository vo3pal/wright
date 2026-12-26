import { useState, type ReactNode } from "react";
import { CircleAlert } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { useChatProjectId } from "../ChatContext";

/** Named Studio objects share the same action in every activity surface. */
export function StudioLink({ path, children, disabled = false, className = "" }: {
  path: string;
  children: ReactNode;
  disabled?: boolean;
  className?: string;
}) {
  const [selecting, setSelecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const projectId = useChatProjectId();
  const select = async () => {
    if (disabled || selecting) return;
    setSelecting(true);
    setError(null);
    try {
      const ack = await hostClient.request({ type: "select_instance", path, ...(projectId ? { projectId } : {}) });
      if (!ack.ok) setError(ack.error ?? "Studio could not select this item.");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Studio could not select this item.");
    } finally { setSelecting(false); }
  };

  return <span className={`studio-object-reference ${className}`}>
    <span className="inline-flex studio-object-tooltip">
      <button type="button" className="studio-object-link" data-studio-path={path} aria-label={`Select ${path} in Studio`}
        aria-description={path} aria-busy={selecting} disabled={disabled || selecting}
        onClick={() => void select()}>{children}</button>
    </span>
    {error && <>
      <span className="studio-object-error" role="alert" aria-label={error} tabIndex={0}>
        <CircleAlert size={12} aria-hidden="true" />
      </span>
    </>}
  </span>;
}
