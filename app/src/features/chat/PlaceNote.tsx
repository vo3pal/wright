/**
 * A chat changed place: its place was published to Roblox, or the user moved
 * the chat to another open place. One muted line between turns, saved with
 * the chat. The place is named as the sidebar names it now.
 */
import { memo } from "react";
import type { PlaceChange } from "@/protocol/messages";
import { useThreadsStore } from "@/state/threadsStore";
import { projectName } from "@/features/shell/sidebarModel";

export const PlaceNote = memo(function PlaceNote({ change }: { change: PlaceChange }) {
  const now = useThreadsStore((state) => state.projects.find((project) => project.id === change.to));
  const name = now ? projectName(now) : change.placeName;
  return (
    <div className="place-note chat-turn px-3.5 text-[13px] transcript-notice text-muted" role="status">
      {change.reason === "published" ? `Published to Roblox as ${name}` : `Moved here from ${change.fromName}`}
    </div>
  );
});
