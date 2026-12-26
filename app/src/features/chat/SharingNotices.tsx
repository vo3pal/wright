/**
 * Notices about sharing Studio with another running chat: a line
 * while this chat's edit waits its turn, and a note when both chats changed the
 * same place.
 */
import { Clock3, GitMerge } from "lucide-react";
import { useThreadsStore } from "@/state/threadsStore";
import type { Turn } from "@/state/turnReducer";
import { leafName } from "@/lib/studioReference";

function ChatName({ threadId }: { threadId: string | undefined }) {
  const title = useThreadsStore((state) => state.threads.find((thread) => thread.id === threadId)?.title);
  const selectThread = useThreadsStore((state) => state.selectThread);
  if (!threadId || title === undefined) return <>another chat</>;
  return (
    <button type="button" className="sharing-chat" onClick={() => selectThread(threadId)}>
      {title.trim() || "Untitled chat"}
    </button>
  );
}

export function WaitingForChat({ turn }: { turn: Turn }) {
  const waiting = turn.status === "running" ? turn.waitingFor : null;
  if (!waiting) return null;
  return (
    <p className="sharing-notice" role="status">
      <Clock3 size={13} strokeWidth={1.75} aria-hidden="true" />
      <span>
        {waiting.reason === "playtest"
          ? <>Waiting for the playtest in <ChatName threadId={waiting.threadId} /> to end. Edits are paused while it runs.</>
          : <>Waiting for <ChatName threadId={waiting.threadId} /> to finish its edit.</>}
      </span>
    </p>
  );
}

export function OverlapNotices({ turn }: { turn: Turn }) {
  const overlaps = turn.overlaps;
  if (!overlaps || overlaps.length === 0) return null;
  return (
    <>
      {overlaps.map((entry) => {
        const names = entry.paths.slice(0, 3).map(leafName);
        const more = entry.paths.length - names.length;
        return (
          <p key={`${entry.otherThreadIds.join()}:${entry.paths[0]}`} className="sharing-notice is-overlap" role="status">
            <GitMerge size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>
              <span className="selectable" title={entry.paths.join("\n")}>{names.join(", ")}{more > 0 ? ` and ${more} more` : ""}</span>
              {entry.paths.length === 1 ? " was" : " were"} also changed by{" "}
              {entry.otherThreadIds.length > 0
                ? entry.otherThreadIds.map((id, index) => <span key={id}>{index > 0 ? ", " : ""}<ChatName threadId={id} /></span>)
                : "another chat"}
              {" "}while this task was running. Check the result before building on it.
            </span>
          </p>
        );
      })}
    </>
  );
}
