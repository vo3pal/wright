import { useThreadsStore } from "@/state/threadsStore";
import type { ToolMediaRef } from "@/protocol/agentEvents";
import { useChatThreadId } from "../ChatContext";
import { TextAttachment } from "./MessageAttachments";
import { MediaImage } from "./ToolMedia";

/** Never resolve a model-authored filename, path or another pane's media. */
export function ChatFileReference({ id, label, embed = false }: { id: string; label: string; embed?: boolean }) {
  const threadId = useChatThreadId();
  const entry = useThreadsStore((state) => {
    const turns = threadId ? state.turnsByThread[threadId] : undefined;
    for (let i = (turns?.length ?? 0) - 1; i >= 0; i--) {
      const turn = turns![i]!;
      const attached = turn.attachments.find((a) => a.id === id);
      if (attached) return attached;
      for (const call of Object.values(turn.toolCalls)) {
        const media = call.result?.ok && call.result.media?.find((item) => item.id === id);
        if (media) return media;
      }
    }
    return undefined;
  });
  if (!entry || !threadId) return <span>{label || "Unavailable reference"}</span>;
  if ("kind" in entry && entry.kind === "text") return <TextAttachment threadId={threadId} attachment={entry} />;
  const media: ToolMediaRef = "kind" in entry ? { ...entry, mediaType: entry.mediaType as ToolMediaRef["mediaType"], label: entry.name } : entry;
  return <MediaImage threadId={threadId} media={media} linkLabel={embed ? undefined : label || media.label || "Picture"} />;
}
