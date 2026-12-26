import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolImage, ToolParams } from "../../agent/types.js";
import type { ImageRequest } from "../../providers/types.js";
import { imageFormat } from "../opencloud/index.js";

export const ICON_STUDIES = { item: "item-lantern.png", sticker: "sticker-turn.png", badge: "badge-comet.png" } as const;
export type IconStyle = keyof typeof ICON_STUDIES;
export interface VisualReference { source: string; use: string }
export interface ChatPicture { id: string; name: string; origin: string }
/** Both callbacks are bound to one chat by the host, never to a model-supplied thread id. */
export interface ChatPictures {
  list(): ChatPicture[];
  read(id: string): Promise<ToolImage | undefined>;
}
type InputImage = NonNullable<ImageRequest["references"]>[number];
type Loaded = { ok: true; image: InputImage } | { ok: false; error: string };
const MAX_IMAGES = 5; // The ChatGPT edits route accepts five inputs.
const MAX_BYTES = 20 * 1024 * 1024;
const bare = (s: string) => /^[^\\/:*?"<>|\u0000-\u001f]{1,200}$/.test(s) && !s.startsWith(".");
const text = (s: unknown) => typeof s === "string" ? s.trim() : "";

export const boardSchema = {
  type: "array", minItems: 1, maxItems: MAX_IMAGES, items: {
    type: "object", additionalProperties: false, required: ["source", "use"],
    properties: { source: { type: "string" }, use: { type: "string", maxLength: 180 } },
  },
};

export function boardOf(params: ToolParams): VisualReference[] {
  return Array.isArray(params.references) ? params.references.map((raw) => {
    const row = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    return { source: text(row.source), use: text(row.use) };
  }) : [];
}

export function boardProblem(params: ToolParams, chat?: ChatPictures): string | null {
  if (text(params.reference) && !bare(text(params.reference))) return "reference must be the bare name of a file in uploads, not a path.";
  if (params.references === undefined) return null;
  if (text(params.reference)) return "Use reference for one saved style anchor or references for a directed set, not both.";
  const rows = boardOf(params);
  if (!rows.length || rows.length > MAX_IMAGES) return "references must contain 1 to 5 {source, use} entries.";
  if (new Set(rows.map((row) => row.source)).size !== rows.length) return "List each reference source once; combine its uses in one instruction.";
  const catalog = rows.some((row) => row.source.startsWith("chat:")) ? chat?.list() : undefined;
  for (const { source, use } of rows) {
    if (!use || use.length > 180) return "Say what to borrow from each source in use (1 to 180 characters).";
    if (source.startsWith("chat:")) {
      if (!/^chat:[a-f0-9]{24}$/.test(source) || !catalog?.some((row) => `chat:${row.id}` === source)) return "Unknown chat picture. Use a source from find_saved_images with scope chat in this chat.";
    } else if (source.startsWith("study:")) {
      if (!Object.hasOwn(ICON_STUDIES, source.slice(6))) return "The bundled studies are study:item, study:sticker and study:badge.";
    } else if (!bare(source)) return "Use a bare uploads filename, a chat: source, or a study: source; not a path or URL.";
  }
  return null;
}

// Chat IDs are immutable and studies ship with the style version. An uploads filename can be replaced.
export function boardStamp(rows: VisualReference[], dir: string): string {
  return JSON.stringify(rows.filter(({ source }) => bare(source)).map(({ source }) => {
    try {
      const stat = lstatSync(join(dir, source), { bigint: true });
      if (stat.isFile() && !stat.isSymbolicLink()) return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch { /* missing */ }
    return null;
  }));
}

export function sourceLabel(source: string, chat?: ChatPictures): string {
  if (!source.startsWith("chat:")) return source;
  const row = chat?.list().find((item) => item.id === source.slice(5));
  return row ? `${row.name} (${row.origin}, ${source.slice(-6)})` : source;
}

function checked(name: string, bytes: Buffer): Loaded {
  const format = imageFormat(bytes.subarray(0, 16));
  if (format !== "png" && format !== "jpg" && format !== "webp") return { ok: false, error: `"${name}" is not a PNG or JPEG or WebP image.` };
  if (bytes.length > MAX_BYTES) return { ok: false, error: `"${name}" exceeds the 20 MB reference limit.` };
  return { ok: true, image: { name, bytes, mediaType: format === "jpg" ? "image/jpeg" : format === "png" ? "image/png" : "image/webp" } };
}

function readFileImage(dir: string, name: string): Loaded {
  if (!bare(name)) return { ok: false, error: "reference must be a bare filename, not a path." };
  const path = join(dir, name);
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_BYTES) return { ok: false, error: `"${name}" is not a regular image under 20 MB.` };
    return checked(name, readFileSync(path));
  } catch { return { ok: false, error: `Cannot read "${name}". Use a filename from find_saved_images or list_upload_files.` }; }
}

/** Resolve the shared board once, before any member of the batch spends an image. */
export async function loadReferences(params: ToolParams, defaultStudy: IconStyle | undefined, uploads: string, skills: string | null, chat?: ChatPictures):
Promise<{ ok: true; images: InputImage[] } | { ok: false; error: string }> {
  const read = async (source: string): Promise<Loaded> => {
    if (source.startsWith("chat:")) {
      const row = chat?.list().find((entry) => `chat:${entry.id}` === source);
      const picture = row && await chat?.read(row.id);
      return picture && row ? checked(row.name, Buffer.from(picture.data, "base64")) : { ok: false, error: "That chat picture is no longer available." };
    }
    if (source.startsWith("study:")) {
      const role = source.slice(6);
      return skills && Object.hasOwn(ICON_STUDIES, role)
        ? readFileImage(join(skills, "wright", "wright-icon-art", "references"), ICON_STUDIES[role as IconStyle])
        : { ok: false, error: `The bundled ${source} illustration is unavailable.` };
    }
    return readFileImage(uploads, source);
  };
  const sources = boardOf(params).map((row) => row.source);
  if (!sources.length && text(params.reference)) sources.push(text(params.reference));
  const implicit = !sources.length && defaultStudy;
  if (implicit) sources.push(`study:${defaultStudy}`);
  const images: InputImage[] = [];
  let bytes = 0;
  for (const source of sources) {
    const result = await read(source);
    if (!result.ok) {
      if (implicit) continue; // A text-only installation still has the full house prompt.
      return result;
    }
    bytes += result.image.bytes.length;
    if (bytes > MAX_BYTES) return { ok: false, error: "The selected reference pictures exceed 20 MB together. Choose smaller copies or fewer pictures." };
    images.push(result.image);
  }
  return { ok: true, images };
}
