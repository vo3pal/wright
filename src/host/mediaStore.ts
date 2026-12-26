import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolImage, ToolImageMediaType, ToolMediaRef } from "../agent/types.js";
import {
  ATTACHMENT_IMAGE_TYPES,
  MAX_ATTACHMENT_IMAGE_BYTES,
  MAX_ATTACHMENT_TEXT_BYTES,
  type MessageAttachment,
} from "./protocol.js";

const EXTENSIONS: Record<ToolImageMediaType, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};
const MEDIA_TYPES = new Map(Object.entries(EXTENSIONS).map(([type, extension]) => [extension, type as ToolImageMediaType]));

/** The largest picture kept. A screenshot is far smaller; this bounds a bad tool. */
export const MAX_MEDIA_BYTES = 12 * 1024 * 1024;
const MEDIA_ID = /^[a-f0-9]{24}$/;
/** Uploads not sent within this long are swept at the next start. */
const STAGED_RETENTION_MS = 24 * 3_600_000;

/** A display name with no path or control characters. */
export function cleanAttachmentName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  return base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120) || "file";
}

/**
 * Pictures a chat's tools produced, kept beside its history as ordinary files
 * so events and saved chats carry a small reference instead of the bytes.
 */
export class MediaStore {
  private readonly root: string;

  constructor(dataDir: string) {
    this.root = join(dataDir, "media");
  }

  private threadDir(threadId: string): string {
    return join(this.root, createHash("sha256").update(threadId).digest("hex").slice(0, 32));
  }

  async save(threadId: string, images: readonly ToolImage[]): Promise<ToolMediaRef[]> {
    const directory = this.threadDir(threadId);
    await mkdir(directory, { recursive: true });
    const refs: ToolMediaRef[] = [];
    for (const image of images) {
      const extension = EXTENSIONS[image.mediaType];
      if (!extension) throw new Error(`Unsupported image type ${String(image.mediaType)}.`);
      const bytes = Buffer.from(image.data, "base64");
      if (bytes.length === 0 || bytes.length > MAX_MEDIA_BYTES) throw new Error("A tool returned an empty or oversized image.");
      const id = randomBytes(12).toString("hex");
      await writeFile(join(directory, `${id}.${extension}`), bytes);
      refs.push({
        id, mediaType: image.mediaType, bytes: bytes.length,
        ...(image.width ? { width: image.width } : {}),
        ...(image.height ? { height: image.height } : {}),
        ...(image.label ? { label: image.label } : {}),
      });
    }
    return refs;
  }

  /** The picture as base64, or undefined when it is gone or the id is not one of ours. */
  async read(threadId: string, id: string): Promise<{ mediaType: ToolImageMediaType; data: string } | undefined> {
    if (!MEDIA_ID.test(id)) return undefined;
    const directory = this.threadDir(threadId);
    for (const [extension, mediaType] of MEDIA_TYPES) {
      const path = join(directory, `${id}.${extension}`);
      const info = await stat(path).catch(() => undefined);
      if (!info?.isFile() || info.size > MAX_MEDIA_BYTES) continue;
      return { mediaType, data: (await readFile(path)).toString("base64") };
    }
    return undefined;
  }

  private get stagedDir(): string {
    return join(this.root, "staged");
  }

  /**
   * Keep a file the user attached but has not sent yet. Images are checked by
   * their leading bytes, text must be UTF-8 without NUL characters.
   */
  async stage(upload: { name: string; mediaType: string; data: string; width?: number; height?: number }): Promise<MessageAttachment> {
    const id = randomBytes(12).toString("hex");
    const name = cleanAttachmentName(upload.name);
    await mkdir(this.stagedDir, { recursive: true });
    if ((ATTACHMENT_IMAGE_TYPES as readonly string[]).includes(upload.mediaType)) {
      const mediaType = upload.mediaType as ToolImageMediaType;
      const bytes = Buffer.from(upload.data, "base64");
      if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_IMAGE_BYTES) throw new Error(`${name} is too large to attach.`);
      if (!matchesSignature(bytes, mediaType)) throw new Error(`${name} is not a valid ${EXTENSIONS[mediaType].toUpperCase()} image.`);
      await writeFile(join(this.stagedDir, `${id}.${EXTENSIONS[mediaType]}`), bytes);
      return { id, name, kind: "image", mediaType, bytes: bytes.length,
        ...(upload.width ? { width: upload.width } : {}), ...(upload.height ? { height: upload.height } : {}) };
    }
    const bytes = Buffer.from(upload.data, "utf8");
    if (bytes.length > MAX_ATTACHMENT_TEXT_BYTES) throw new Error(`${name} is larger than ${MAX_ATTACHMENT_TEXT_BYTES / 1024} KB.`);
    if (upload.data.includes("\u0000")) throw new Error(`${name} looks like a binary file. Attach images or text files.`);
    await writeFile(join(this.stagedDir, `${id}.txt`), bytes);
    return { id, name, kind: "text", mediaType: "text/plain", bytes: bytes.length, lines: upload.data.replace(/\n$/, "").split("\n").length };
  }

  /**
   * Move an uploaded file into a chat. A file the chat already holds (a retry
   * of an earlier message) is accepted as it is. Returns false when the file
   * is in neither place.
   */
  async claim(threadId: string, attachment: MessageAttachment): Promise<boolean> {
    if (!MEDIA_ID.test(attachment.id)) return false;
    const extension = attachment.kind === "text" ? "txt" : EXTENSIONS[attachment.mediaType as ToolImageMediaType];
    if (!extension) return false;
    const file = `${attachment.id}.${extension}`;
    const directory = this.threadDir(threadId);
    const target = join(directory, file);
    if ((await stat(target).catch(() => undefined))?.isFile()) return true;
    const source = join(this.stagedDir, file);
    if (!(await stat(source).catch(() => undefined))?.isFile()) return false;
    await mkdir(directory, { recursive: true });
    // A rename can fail across volumes; a copy then a delete cannot.
    await rename(source, target).catch(async () => { await copyFile(source, target); await rm(source, { force: true }); });
    return true;
  }

  /** Where an uploaded file waits before it is sent, while it is still there. */
  async staged(attachment: MessageAttachment): Promise<{ path: string; extension: string } | undefined> {
    if (!MEDIA_ID.test(attachment.id)) return undefined;
    const extension = attachment.kind === "text" ? "txt" : EXTENSIONS[attachment.mediaType as ToolImageMediaType];
    if (!extension) return undefined;
    const path = join(this.stagedDir, `${attachment.id}.${extension}`);
    return (await stat(path).catch(() => undefined))?.isFile() ? { path, extension } : undefined;
  }

  async readText(threadId: string, id: string): Promise<string | undefined> {
    if (!MEDIA_ID.test(id)) return undefined;
    const path = join(this.threadDir(threadId), `${id}.txt`);
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile() || info.size > MAX_ATTACHMENT_TEXT_BYTES) return undefined;
    return readFile(path, "utf8");
  }

  /** Remove uploads that were never sent. */
  async sweepStaged(now = Date.now()): Promise<void> {
    for (const entry of await readdir(this.stagedDir).catch(() => [] as string[])) {
      const path = join(this.stagedDir, entry);
      const info = await stat(path).catch(() => undefined);
      if (info && now - info.mtimeMs > STAGED_RETENTION_MS) await rm(path, { force: true }).catch(() => {});
    }
  }

  async removeThread(threadId: string): Promise<void> {
    await rm(this.threadDir(threadId), { recursive: true, force: true });
  }

  async count(threadId: string): Promise<number> {
    return (await readdir(this.threadDir(threadId)).catch(() => [])).length;
  }
}

function matchesSignature(bytes: Buffer, mediaType: ToolImageMediaType): boolean {
  switch (mediaType) {
    case "image/png": return bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case "image/jpeg": return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/webp": return bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP";
  }
}
