/**
 * The backing around the composer. It shows only while the chat's running
 * task is paused for the user, with what it is paused on above the message
 * box: a tool call that needs approval, or a question Wright asked. Otherwise
 * it is invisible and the composer looks as it always does. `children` is the
 * composer's own surface, which never moves.
 */
import { useMemo, type ReactNode } from "react";
import { ApprovalCard } from "@/features/chat/approvals/ApprovalCard";
import { useThreadsStore } from "@/state/threadsStore";
import { DockQuestion } from "./DockQuestion";
import type { Asking } from "./questionStore";
import "./dock.css";

export function ComposerDock({ threadId, asking, children }: { threadId: string | null; asking: Asking | null; children: ReactNode }) {
  // The record keeps its identity until an approval changes, so a streaming reply does not redraw the composer.
  const approvals = useThreadsStore((state) => {
    if (!threadId) return undefined;
    const turn = state.turnsByThread[threadId]?.at(-1);
    return turn?.status === "running" ? turn.approvals : undefined;
  });
  const waiting = useMemo(() => Object.values(approvals ?? {}).filter((approval) => approval.status === "waiting"), [approvals]);
  return (
    <div className="composer-dock">
      {threadId && waiting.map((approval) => <ApprovalCard key={approval.approvalId} approval={approval} threadId={threadId} />)}
      {asking && <DockQuestion key={asking.questionId} asking={asking} />}
      {children}
    </div>
  );
}
