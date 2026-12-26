import { hostClient } from "@/bridge/client";
import type { ToolMediaRef } from "@/protocol/agentEvents";

const MAX_CACHED = 24;
const cache = new Map<string, Promise<string | null>>();

/** A data URL for one stored picture, or null when the host no longer has it. */
export function loadMedia(threadId: string, media: ToolMediaRef): Promise<string | null> {
  const key = `${threadId}:${media.id}`;
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const pending = hostClient.request({ type: "get_media", threadId, mediaId: media.id }, 30_000)
    .then((ack) => {
      const data = ack.data as { mediaType?: unknown; data?: unknown } | undefined;
      return ack.ok && typeof data?.data === "string" && typeof data.mediaType === "string" && data.mediaType.startsWith("image/")
        ? `data:${data.mediaType};base64,${data.data}` : null;
    })
    .catch(() => null);
  cache.set(key, pending);
  void pending.then((url) => { if (url === null && cache.get(key) === pending) cache.delete(key); });
  while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  return pending;
}
