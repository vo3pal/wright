import type { ChatPicture, ChatPictures } from "../tools/images/references.js";
import type { MediaStore } from "./mediaStore.js";
import type { PersistedThreadEvent } from "./protocol.js";

/** Derive the catalog from visible turns, not the media directory (deleted turns may still have files there). */
export function chatPictures(threadId: string, events: () => readonly PersistedThreadEvent[], media: MediaStore): ChatPictures {
  const list = (): ChatPicture[] => {
    const rows = new Map<string, ChatPicture>();
    for (const record of events()) {
      if (record.kind === "user") {
        for (const item of record.attachments ?? []) {
          if (item.kind === "image") rows.set(item.id, { id: item.id, name: item.name, origin: "attachment" });
        }
      } else if (record.kind === "agent") {
        const event = record.event;
        // The finder reattaches existing pictures. Never index its own previews as new sources.
        if (event.type !== "tool_end" || !event.result.ok || (event.name === "find_saved_images" && event.params.scope === "chat")) continue;
        for (const item of event.result.media ?? []) rows.set(item.id, { id: item.id, name: item.label || event.name, origin: event.name });
      }
    }
    return [...rows.values()].reverse();
  };
  return {
    list,
    read: async (id) => list().some((row) => row.id === id) ? media.read(threadId, id) : undefined,
  };
}
