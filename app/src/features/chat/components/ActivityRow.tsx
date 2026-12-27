import type { ReactNode } from "react";
import { ChatGlyph, type ChatGlyphName } from "./ChatGlyph";

export function ActivityRow({ glyph, leadingIcon, label, detail, active, failed }: {
  glyph?: ChatGlyphName;
  leadingIcon?: ReactNode;
  label: ReactNode;
  detail?: ReactNode;
  active?: boolean;
  failed?: boolean;
}) {
  return (
    <div className="chat-activity-row" role={failed ? "alert" : active ? "status" : undefined}>
      {(leadingIcon || glyph) && <span className="chat-icon-slot">{leadingIcon ?? (glyph ? <ChatGlyph name={glyph} /> : null)}</span>}
      <span className={active ? "shimmer-text" : failed ? "text-fail" : undefined}>{label}</span>
      {detail && <span className="chat-activity-detail">{detail}</span>}
    </div>
  );
}
