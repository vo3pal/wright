/**
 * Files attached in the composer. Each file is checked and prepared in the
 * window (pictures are scaled down to what a model can use, text must be
 * UTF-8), then uploaded to the host right away so sending stays instant. The
 * message itself only carries the host's small references.
 */
import { hostClient } from "@/bridge/client";
import type { MessageAttachment } from "@/protocol/messages";
import { useComposerStore, type ComposerAttachment } from "@/state/composerStore";

export const MAX_ATTACHMENTS = 8;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_IMAGE_SOURCE_BYTES = 40 * 1024 * 1024;
/** Models gain little from larger pictures, and pay for every pixel. */
const MAX_IMAGE_SIDE = 2048;
const MAX_UPLOAD_IMAGE_BYTES = 4 * 1024 * 1024;
const THUMBNAIL_SIDE = 160;
const PASSTHROUGH_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif|bmp)$/i;
const KNOWN_BINARY = /\.(rbxm|rbxl|rbxmx?z?|exe|dll|zip|7z|rar|gz|tar|mp3|wav|ogg|mp4|mov|fbx|obj|glb|gltf|blend|psd|ttf|otf|woff2?)$/i;

/** What the file input offers by default; anything else is still checked on add. */
export const ATTACH_ACCEPT = "image/png,image/jpeg,image/webp,image/gif,image/bmp,.lua,.luau,.txt,.md,.json,.csv,.xml,.rbxmx,.toml,.yaml,.yml,.ts,.js,.py,.html,.css,.log";

export interface PreparedUpload {
  name: string;
  kind: "image" | "text";
  mediaType: string;
  data: string;
  bytes: number;
  width?: number;
  height?: number;
  previewUrl?: string;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isImage(file: File): boolean {
  return file.type.startsWith("image/") || IMAGE_EXTENSIONS.test(file.name);
}

function base64FromBuffer(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function canvasFor(bitmap: ImageBitmap, maxSide: number, background?: string): HTMLCanvasElement {
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d")!;
  if (background) {
    context.fillStyle = background;
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  context.imageSmoothingQuality = "high";
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("encode")), type, quality));
}

export async function prepareImage(file: File): Promise<PreparedUpload> {
  if (file.size > MAX_IMAGE_SOURCE_BYTES) throw new Error(`Larger than ${formatBytes(MAX_IMAGE_SOURCE_BYTES)}.`);
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error("Wright couldn't read this image."); });
  try {
    const previewUrl = canvasFor(bitmap, THUMBNAIL_SIDE).toDataURL("image/png");
    const fits = Math.max(bitmap.width, bitmap.height) <= MAX_IMAGE_SIDE && file.size <= MAX_UPLOAD_IMAGE_BYTES;
    let blob: Blob;
    if (fits && PASSTHROUGH_TYPES.has(file.type)) {
      blob = file;
    } else {
      // Keep transparency as PNG when that stays small; otherwise use JPEG.
      const canvas = canvasFor(bitmap, MAX_IMAGE_SIDE);
      blob = file.type === "image/jpeg" ? await canvasBlob(canvas, "image/jpeg", 0.9) : await canvasBlob(canvas, "image/png");
      if (blob.size > MAX_UPLOAD_IMAGE_BYTES) blob = await canvasBlob(canvasFor(bitmap, MAX_IMAGE_SIDE, "#ffffff"), "image/jpeg", 0.88);
    }
    const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
    return {
      name: file.name || "Pasted image.png",
      kind: "image",
      mediaType: blob.type || file.type,
      data: base64FromBuffer(await blob.arrayBuffer()),
      bytes: blob.size,
      width: Math.max(1, Math.round(bitmap.width * scale)),
      height: Math.max(1, Math.round(bitmap.height * scale)),
      previewUrl,
    };
  } finally {
    bitmap.close();
  }
}

export async function prepareText(file: File): Promise<PreparedUpload> {
  if (/\.pdf$/i.test(file.name)) throw new Error("PDFs can't be attached yet. Attach text or an image.");
  if (KNOWN_BINARY.test(file.name)) throw new Error("This is a binary file. Attach text files or images.");
  if (file.size > MAX_TEXT_BYTES) throw new Error(`Text files can be up to ${formatBytes(MAX_TEXT_BYTES)}.`);
  const buffer = new Uint8Array(await file.arrayBuffer());
  if (buffer.includes(0)) throw new Error("This looks like a binary file. Attach text files or images.");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw new Error("This file isn't UTF-8 text.");
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (!text.trim()) throw new Error("This file is empty.");
  return { name: file.name || "Pasted text.txt", kind: "text", mediaType: "text/plain", data: text, bytes: buffer.length };
}

function newId(): string {
  return typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
}

/** Add files to a chat's composer and upload each one in the background. */
export function addAttachments(chatKey: string, files: Iterable<File>): void {
  stageAttachments(chatKey, [...files]);
}

/** Keep the excerpt out of filenames and the draft's inline Studio references. */
export function addTextMention(chatKey: string, text: string): void {
  const file = new File([text], "Chat excerpt.txt", { type: "text/plain" });
  stageAttachments(chatKey, [file], text);
}

function stageAttachments(chatKey: string, incoming: File[], mentionText?: string): void {
  const store = useComposerStore.getState();
  const existing = (store.attachments[chatKey] ?? []).filter((item) => item.status !== "error").length;
  if (incoming.length === 0) return;
  const entries: Array<{ item: ComposerAttachment; file: File }> = incoming.map((file, index) => {
    const overLimit = existing + index >= MAX_ATTACHMENTS;
    return {
      file,
      item: {
        localId: newId(),
        name: file.name || (isImage(file) ? "Pasted image.png" : "Pasted file"),
        kind: isImage(file) ? "image" : "text",
        bytes: file.size,
        mentionText,
        status: overLimit ? "error" : "uploading",
        ...(overLimit ? { error: `Only ${MAX_ATTACHMENTS} files can be sent with one message.` } : {}),
      },
    };
  });
  store.updateAttachments(chatKey, (current) => [...current, ...entries.map((entry) => entry.item)]);

  const patch = (localId: string, change: Partial<ComposerAttachment>) =>
    useComposerStore.getState().updateAttachments(chatKey, (current) =>
      current.map((item) => item.localId === localId ? { ...item, ...change } : item));

  for (const { item, file } of entries) {
    if (item.status === "error") continue;
    void (async () => {
      try {
        const prepared = isImage(file) ? await prepareImage(file) : await prepareText(file);
        patch(item.localId, { name: prepared.name, bytes: prepared.bytes, previewUrl: prepared.previewUrl });
        const ack = await hostClient.request({
          type: "stage_attachment",
          name: prepared.name,
          mediaType: prepared.mediaType,
          data: prepared.data,
          ...(prepared.width ? { width: prepared.width, height: prepared.height } : {}),
        }, 60_000);
        const attachment = ack.data as MessageAttachment | undefined;
        if (!ack.ok || !attachment?.id) throw new Error(ack.error ?? "Wright couldn't attach this file.");
        patch(item.localId, { status: "ready", attachment });
      } catch (error) {
        patch(item.localId, { status: "error", error: error instanceof Error ? error.message : "Wright couldn't attach this file." });
      }
    })();
  }
}

export function removeAttachment(chatKey: string, localId: string): void {
  useComposerStore.getState().updateAttachments(chatKey, (current) => current.filter((item) => item.localId !== localId));
}

/** True when a drag carries files (not text or a chat being moved). */
export function dragHasFiles(event: { dataTransfer: DataTransfer | null }): boolean {
  return !!event.dataTransfer && [...event.dataTransfer.types].includes("Files");
}
