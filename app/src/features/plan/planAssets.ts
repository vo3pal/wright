/** Pictures in a plan's notes: fetched from the host once and kept as object URLs for the session. */
import { hostClient } from "@/bridge/client";
import type { MessageAttachment } from "@/protocol/messages";
import { isSourceImage } from "./planModel";

const cache = new Map<string, Promise<string>>();

function objectUrl(mediaType: string, base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return URL.createObjectURL(new Blob([bytes], { type: mediaType }));
}

/** An address the window can show for a picture in the plan. Rejects when the picture is gone. */
export function planAssetUrl(projectId: string, planKey: string, path: string): Promise<string> {
  if (isSourceImage(path)) return planSourceUrl(projectId, planKey, path.slice(7));
  const id = `${planKey}\n${path}`;
  let pending = cache.get(id);
  if (!pending) {
    pending = hostClient.request({ type: "plan", projectId, action: "asset", path }).then((ack) => {
      const image = ack.data as { mediaType?: string; data?: string } | undefined;
      if (!ack.ok || !image?.data || !image.mediaType) throw new Error(ack.error ?? "That picture is no longer in the plan.");
      return objectUrl(image.mediaType, image.data);
    });
    // A failure is not remembered: the picture may arrive (another window is still adding it).
    pending.catch(() => { if (cache.get(id) === pending) cache.delete(id); });
    cache.set(id, pending);
  }
  return pending;
}

/** A source's picture, by the source's id. */
export function planSourceUrl(projectId: string, planKey: string, sourceId: string): Promise<string> {
  const id = `${planKey}\nsource:${sourceId}`;
  let pending = cache.get(id);
  if (!pending) {
    pending = hostClient.request({ type: "plan", projectId, action: "asset", source: sourceId }).then((ack) => {
      const image = ack.data as { mediaType?: string; data?: string } | undefined;
      if (!ack.ok || !image?.data || !image.mediaType) throw new Error(ack.error ?? "That source is no longer in the plan.");
      return objectUrl(image.mediaType, image.data);
    });
    pending.catch(() => { if (cache.get(id) === pending) cache.delete(id); });
    cache.set(id, pending);
  }
  return pending;
}

/** Move a picture the window has uploaded (stage_attachment) into the plan; returns its path for the note's Markdown. */
export async function claimPlanAsset(projectId: string, attachment: MessageAttachment): Promise<string> {
  const ack = await hostClient.request({ type: "plan", projectId, action: "asset_claim", attachment });
  const path = (ack.data as { path?: string } | undefined)?.path;
  if (!ack.ok || !path) throw new Error(ack.error ?? "Wright could not add that picture to the plan.");
  return path;
}

export function clearPlanAssetCache(planKey: string): void {
  const prefix = `${planKey}\n`;
  for (const [key, pending] of cache) {
    if (!key.startsWith(prefix)) continue;
    cache.delete(key);
    void pending.then((url) => URL.revokeObjectURL(url), () => {});
  }
}
