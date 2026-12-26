import type { Message, ToolImage, ToolResult } from "./types.js";

/** Pictures kept in the model's context; older ones are replaced by a note. */
export const MAX_HISTORY_IMAGES = 3;
/** Rough input cost of one picture, used where a provider gives no count. */
export const IMAGE_TOKEN_ESTIMATE = 1_500;

export const TOOL_IMAGES_PREFIX = "TOOL IMAGES (not a new user request):";
const DROPPED_NOTE = "[An earlier picture was removed from context to save space. Capture it again if you need to see it.]";

export function modelAcceptsImages(modelInfo?: { inputModalities?: string[] }): boolean {
  return modelInfo?.inputModalities?.includes("image") === true;
}

function describe(image: ToolImage): string {
  const size = image.width && image.height ? ` (${image.width}x${image.height})` : "";
  return `${image.label?.trim() || "image"}${size}`;
}

/** One user-role message that carries the pictures a tool batch returned. */
export function toolImagesMessage(entries: Array<{ tool: string; images: ToolImage[] }>): Message {
  const images = entries.flatMap((entry) => entry.images);
  const lines = entries.flatMap((entry) => entry.images.map((image) => `${entry.tool}: ${describe(image)}`));
  return {
    role: "user",
    internalContext: "tool_images",
    content: `${TOOL_IMAGES_PREFIX} the tool call(s) above returned ${images.length === 1 ? "this picture" : "these pictures"}, in order.\n` +
      lines.map((line, index) => `${index + 1}. ${line}`).join("\n"),
    images,
  };
}

/** Keep only the newest pictures. Returns how many were removed. */
export function pruneHistoryImages(messages: Message[], keep = MAX_HISTORY_IMAGES): number {
  let remaining = Math.max(0, keep);
  let removed = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (!message.images?.length) continue;
    if (message.images.length <= remaining) { remaining -= message.images.length; continue; }
    const kept = remaining > 0 ? message.images.slice(-remaining) : [];
    removed += message.images.length - kept.length;
    remaining = 0;
    const { images: _images, ...rest } = message;
    messages[index] = {
      ...rest,
      ...(kept.length ? { images: kept } : {}),
      content: message.content.includes(DROPPED_NOTE) ? message.content : `${message.content}\n${DROPPED_NOTE}`,
    };
  }
  return removed;
}

/** The copy of a result that is safe to put in an event: no image bytes. */
export function withoutImages(result: ToolResult): ToolResult {
  if (!result.ok || !result.images) return result;
  const { images: _images, ...rest } = result;
  return rest;
}

export function imagesNotViewableNote(count: number): string {
  return `\n(${count} picture${count === 1 ? " was" : "s were"} shown to the user. The selected model cannot view images, so describe what to check instead of relying on ${count === 1 ? "it" : "them"}.)`;
}
