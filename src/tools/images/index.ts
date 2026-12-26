/**
 * Image generation: icons and pictures for a game's
 * UI, made on the selected image subscription independently of the chat model.
 *
 * A picture is only ever written into Wright's uploads folder. Getting it into
 * Roblox is `upload_asset`'s job, with its own approval.
 */
import { lstatSync, readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { planIconProblem } from "../../agent/policy.js";
import type { ConnectionNeed, Tool, ToolExecutionContext, ToolImage, ToolParams, ToolResult } from "../../agent/types.js";
import { ProviderError, type GeneratedImage, type ImageRequest } from "../../providers/types.js";
import { imageFormat, uploadedDecal } from "../opencloud/index.js";
import { mentionsQrCode } from "../robloxAssetPolicy.js";
import { resolveBundledSkillsDir } from "../skills/index.js";
import { ImageLibrary, type SavedImage } from "./library.js";
import { paletteLine } from "./palette.js";
import { IMAGE_PROVIDER_NAMES, NANO_MAX_REFS, pickImageProvider, type ImageProvider, type ImageSelection } from "./selection.js";
import { boardOf, boardProblem, boardSchema, boardStamp, loadReferences, sourceLabel, type ChatPictures, type IconStyle } from "./references.js";
import { contactSheet, crop, decodePng, describePixels, encodePng, isPng, padToSquare, shrink, type PictureFacts } from "./png.js";

export type ImageGenerator = (request: ImageRequest, signal: AbortSignal, provider: ImageProvider) => Promise<GeneratedImage>;

export interface ImageToolOptions {
  iconsOnly?: boolean;
  generate: ImageGenerator;
  selection?: ImageSelection;
  /** The folder `upload_asset` reads from; generated pictures are saved here. */
  uploadsDir: string;
  /** Restrict reusable IDs to the current verified owner, not the most recent upload in another game. */
  uploadOwner?: () => string | null;
  chat?: ChatPictures;
  /** False while no ChatGPT sign-in can make pictures: a call that would generate then asks the user to connect one. Absent means it always can. */
  connected?: () => boolean;
}

/** What the model reads when the user chose not to connect ChatGPT for a picture. */
export const IMAGES_NOT_CONNECTED =
  "The user chose not to connect a ChatGPT subscription, so no picture was made. Do not call generate_image again in this run. " +
  "Use a picture find_saved_images lists, or carry on without one (an emoji or a plain shape where an icon was planned), and tell the user that generating pictures needs their ChatGPT subscription connected.";

export const MAX_IMAGES_PER_RUN = 24;
/** Pictures one call may ask for, and how many of them ChatGPT is asked for at once. */
export const MAX_IMAGES_PER_CALL = 8;
const PARALLEL = 3;
const MAX_PROMPT_CHARS = 2_000;
const NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
/** An icon is saved at this size: sharp on any screen and a small upload. */
const ICON_SIDE = 512;
const PICTURE_SIDE = 1024;
/** The copy shown in the chat and to the model. */
const PREVIEW_SIDE = 512;
const SIZES = { square: "1024x1024", wide: "1536x1024", tall: "1024x1536" } as const;
/** All three roles belong on the same HUD. The longer art direction lives in wright-icon-art. */
const ICON_ART_DIRECTION = "Draw as crisp 2D vector game art. Cut a chunky, slightly asymmetric silhouette in a continuous midnight-navy outline (#040435), about 3 pixels around a 60-pixel subject. " +
  "Use thinner ink only where parts overlap. Build volume with adjoining hard-edged colour shapes: a saturated main face, a lighter upper-left plane and a richer lower or side plane. Let colour changes meet without black seams. " +
  "Make shine a small cut of pale colour that follows the material; any cast shadow is one close, hard-edged translucent navy footprint just below and left. No airbrushed gradients, 3D render, bloom, white sticker rim or texture.";
export const ICON_STYLES = {
  item: "Show the item's most telling face. For a solid prop show a sliver of its top or side; for a round fruit or pet keep the distinctive contour. Enlarge its defining feature so it reads at HUD size.",
  sticker: "Make the control a broad, mostly front-facing cutout. Exaggerate its arrowhead, opening or other identifying shape. Give it a narrow darker lip, not a button tile.",
  badge: "Make the badge itself the subject: a shallow die-cut medal with a stepped rim, a contrasting enamel face and one large emblem. Keep rays and ribbons inside the silhouette rather than filling the canvas.",
} as const;
export type { IconStyle } from "./references.js";
const ICON_RULES = "One centred subject filling most of the frame, nothing else in the picture, no frame or border, transparent background.";
const NO_TEXT = " No text or letters.";
const BADGE_TEXT = " Text only if the prompt asks for it (such as x2 or VIP): short, chunky, white with a thick dark outline, along the bottom of the badge.";
const ROBLOX_IMAGE_RULES = "Make original art suitable for a general Roblox audience. No nudity, sexualized content, graphic injury, gore, strong language, hateful imagery, personal information, or unrequested brands or recognizable third-party characters. Never depict QR codes or QR-like patterns (even fake or decorative ones), URLs, social handles, or directions to off-site content. Omit them even when present in a reference image.";
const REVIEW_IMAGE = "Inspect the pixels and text, and confirm usage rights before using or uploading the image to Roblox. If you cannot inspect it or are unsure it meets Roblox's asset rules, leave it local.";
const QR_IMAGE_ERROR = "Wright does not make or use QR-code imagery for Roblox, even if decorative or unscannable. Describe a different subject, such as a gift or ticket, without QR imagery.";
const styleOf = (params: ToolParams): IconStyle => text(params.style) === "sticker" ? "sticker" : text(params.style) === "badge" ? "badge" : "item";

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const kindOf = (params: ToolParams) => text(params.kind) === "picture" ? "picture" : "icon";
const fileStem = (params: ToolParams) => text(params.name).toLowerCase().replace(/\.png$/, "");

/** The prompt exactly as it is sent, which is also what the approval card shows. */
export function imagePrompt(params: ToolParams): string {
  const prompt = text(params.prompt);
  const subject = `${prompt}${/[.!?]$/.test(prompt) ? "" : "."}`;
  const board = boardOf(params);
  const directions = board.length ? `Use these visual inputs only for the indicated traits, in attachment order:\n${board.map((row, i) => `Image ${i + 1}: ${row.use}`).join("\n")}\n` : "";
  if (kindOf(params) !== "icon") return `${subject} ${directions}${ROBLOX_IMAGE_RULES}`;
  const style = styleOf(params);
  const reference = text(params.reference) ? "the supplied style reference" : "Wright's bundled icon study, if present";
  return `${subject} ${ICON_ART_DIRECTION} ${ICON_STYLES[style]} ${directions || `Match the drawing treatment of ${reference}, not its subject or layout. `}${ICON_RULES}${style === "badge" ? BADGE_TEXT : NO_TEXT} ${ROBLOX_IMAGE_RULES}`;
}

/** A name in the folder that is not taken: coin.png, then coin-2.png, and so on. */
function freeName(dir: string, stem: string): string {
  for (let index = 1; index < 1_000; index++) {
    const name = index === 1 ? `${stem}.png` : `${stem}-${index}.png`;
    try { lstatSync(join(dir, name)); } catch { return name; }
  }
  return `${stem}-${Date.now()}.png`;
}

/** Trim an icon to its subject on a square; cap a picture's size. Unreadable files pass through unchanged. */
export function tidyPicture(bytes: Buffer, kind: "icon" | "picture"): { bytes: Buffer; facts: PictureFacts | null; trimmed: boolean; preview: Buffer } {
  const pixels = decodePng(bytes);
  if (!pixels) return { bytes, facts: null, trimmed: false, preview: bytes };
  const before = describePixels(pixels);
  let result = pixels;
  let trimmed = false;
  // Only a picture that really has a see-through background can be trimmed to its subject.
  if (kind === "icon" && before.subject && before.cornersTransparent && before.transparentPercent >= 5) {
    const { x, y, width, height } = before.subject;
    result = padToSquare(crop(pixels, x, y, width, height), 0.04);
    trimmed = true;
  }
  result = shrink(result, kind === "icon" ? ICON_SIDE : PICTURE_SIDE);
  const changed = result !== pixels;
  const saved = changed ? encodePng(result) : bytes;
  const preview = Math.max(result.width, result.height) > PREVIEW_SIDE ? encodePng(shrink(result, PREVIEW_SIDE)) : saved;
  return { bytes: saved, facts: changed ? describePixels(result) : before, trimmed, preview };
}

/** The pictures one call asks for: its own prompt and name, or each entry of images with the call's kind, shape, style, reference and regenerate. */
export function imageItems(params: ToolParams): ToolParams[] {
  if (!Array.isArray(params.images)) return [params];
  const shared: ToolParams = {};
  for (const key of ["kind", "shape", "style", "reference", "references", "regenerate", "provider"] as const) if (params[key] !== undefined) shared[key] = params[key];
  return params.images.map((item) => {
    const value = (item && typeof item === "object" ? item : {}) as ToolParams;
    return { ...shared, ...(value.provider !== undefined ? { provider: value.provider } : {}), prompt: value.prompt ?? "", name: value.name ?? "" };
  });
}

function validateOne(params: ToolParams, chat?: ChatPictures): string | null {
  if (params.provider !== undefined && params.provider !== "chatgpt" && params.provider !== "antigravity") return "provider must be chatgpt or antigravity.";
  const prompt = text(params.prompt);
  if (prompt.length < 3) return "prompt must say what to draw.";
  if (prompt.length > MAX_PROMPT_CHARS) return `prompt is ${prompt.length} characters; keep it under ${MAX_PROMPT_CHARS}.`;
  if (!NAME.test(fileStem(params))) return "name must be 1 to 48 lower-case letters, digits or hyphens, starting with a letter or digit, e.g. \"coin-icon\".";
  return boardProblem(params, chat) ?? qrImageProblem(params, chat);
}

function qrImageProblem(params: ToolParams, chat?: ChatPictures): string | null {
  return [text(params.prompt), fileStem(params), text(params.reference), ...boardOf(params).flatMap((row) => [sourceLabel(row.source, chat), row.use])].some(mentionsQrCode) ? QR_IMAGE_ERROR : null;
}

/** What the model asked for, as the library keys it. */
function requestOf(params: ToolParams, dir?: string): Pick<SavedImage, "prompt" | "kind" | "shape" | "style" | "reference" | "references" | "referenceStamp"> {
  const kind = kindOf(params);
  const shape = text(params.shape) === "wide" ? "wide" : text(params.shape) === "tall" ? "tall" : "square";
  // Pre-vector entries (e.g. "item") stay searchable, but must not satisfy a request in the new style.
  const board = boardOf(params);
  return { prompt: text(params.prompt), kind, ...(kind === "picture" ? { shape } : { style: `ink-cut-v1:${styleOf(params)}` }), ...(text(params.reference) ? { reference: text(params.reference) } : {}),
    ...(board.length ? { references: board, ...(dir ? { referenceStamp: boardStamp(board, dir) } : {}) } : {}) };
}

/** The copy of a saved file that is shown in the chat and to the model. */
function previewOf(bytes: Buffer, label: string): ToolImage {
  const format = imageFormat(bytes.subarray(0, 16));
  if (format === "jpg" || format === "webp") return { mediaType: format === "jpg" ? "image/jpeg" : "image/webp", data: bytes.toString("base64"), label };
  const pixels = decodePng(bytes);
  const small = pixels && Math.max(pixels.width, pixels.height) > PREVIEW_SIDE ? shrink(pixels, PREVIEW_SIDE) : pixels;
  const shown = small && small !== pixels ? encodePng(small) : bytes;
  return { mediaType: "image/png", data: shown.toString("base64"), ...(small ? { width: small.width, height: small.height } : {}), label };
}

/** How to use a saved picture in the game: its Roblox id when it was uploaded, the upload call when it was not. */
function useNote(uploadsDir: string, file: string, bytes: Buffer, owner?: string | null): string {
  if (mentionsQrCode(file)) return QR_IMAGE_ERROR;
  const uploaded = uploadedDecal(uploadsDir, bytes, owner);
  if (!uploaded && owner === null) return `Use upload_asset with file "${file}" and type "Decal" to check the game's owner and reuse or submit the image with approval.`;
  if (uploaded?.moderation === "Rejected") return "Roblox rejected this image. Do not use or reupload it.";
  if (uploaded && uploaded.moderation !== "Approved") return `Submitted to Roblox, but approval is unconfirmed. Do not use or reupload it. Checking the existing upload with upload_asset for "${file}" does not create a new asset for the same creator.`;
  if (uploaded?.imageId) return `It is already on Roblox: set Image to rbxassetid://${uploaded.imageId}. Do not upload it again.`;
  if (uploaded) return `It is already on Roblox as Decal ${uploaded.assetId}; call upload_asset with file "${file}" and type "Decal" to get its image id (nothing is uploaded twice).`;
  return `Not uploaded yet: upload_asset with file "${file}" and type "Decal" (the user approves the upload), then set an ImageLabel or ImageButton's Image to the image id it returns.`;
}

/** The one-line version for a listing: the image id, or that it still needs uploading. */
function shortUse(uploadsDir: string, file: string, bytes: Buffer, owner?: string | null): string {
  if (mentionsQrCode(file)) return "Do not use in Roblox: QR code in the filename";
  const uploaded = uploadedDecal(uploadsDir, bytes, owner);
  if (!uploaded && owner === null) return "Upload owner not checked";
  if (uploaded?.moderation === "Rejected") return "Rejected by Roblox: do not use or reupload";
  if (uploaded && uploaded.moderation !== "Approved") return "Submitted to Roblox, but approval is unconfirmed: do not use or reupload";
  if (uploaded?.imageId) return `On Roblox: rbxassetid://${uploaded.imageId} (do not upload again)`;
  return uploaded ? `On Roblox as Decal ${uploaded.assetId}; upload_asset returns its image id without uploading again` : "Not uploaded yet";
}

const SHEET_SIZE = 16;
const clipped = (value: string, length: number) => value.length > length ? `${value.slice(0, length - 1)}…` : value;

function age(at: number): string {
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  if (minutes < 60) return minutes <= 1 ? "just now" : `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return hours === 1 ? "an hour ago" : `${hours} hours ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/**
 * Looking through pictures Wright made earlier. This needs no ChatGPT
 * sign-in, so every provider can reuse what an earlier chat generated.
 */
export function createSavedImageTools(options: Pick<ImageToolOptions, "uploadsDir" | "chat" | "uploadOwner">): Tool[] {
  const library = new ImageLibrary(options.uploadsDir);
  const findSaved: Tool = {
    name: "find_saved_images",
    readOnly: true,
    risk: "read",
    description:
      "Look through the pictures Wright generated before, in any chat: icons and images saved in the uploads folder, each with the prompt it was made from and, once uploaded, its Roblox image id. " +
      `Call this before generating an icon or picture: one that already fits can be used again at no cost, and one already uploaded needs no new upload. With show, one numbered contact sheet of up to ${SHEET_SIZE} pictures is attached; ` +
      "pass files to see chosen ones larger. Use scope chat for image attachments, Studio screenshots and other pictures tools returned in this chat, with chat: IDs for generate_image.",
    parameters: [
      { name: "scope", type: "enum", enumValues: ["uploads", "chat"], required: false, description: "uploads (default): shared saved files. chat: this chat's visual references, newest first; files takes their chat: IDs." },
      { name: "query", type: "string", required: false, description: "What the picture shows, e.g. \"coin\" or \"shop oven\". Plurals and words like icon or game are ignored. Leave empty for the newest." },
      { name: "show", type: "boolean", required: false, description: `Attach a numbered contact sheet of the listed pictures (up to ${SHEET_SIZE}) so you can judge them. Default false: the list only.` },
      { name: "files", type: "array", required: false, schema: { type: "array", items: { type: "string" }, maxItems: 4 }, description: "Up to 4 file names from an earlier listing to attach at full preview size, e.g. [\"sim-coin.png\"]." },
      { name: "offset", type: "integer", required: false, description: `Skip this many results, to see the next page of a long list (pages are ${SHEET_SIZE}).` },
    ],
    example: '{ "query": "coin", "show": true }',
    execute: async (params): Promise<ToolResult> => {
      if (params.scope === "chat") {
        const chat = options.chat;
        const query = text(params.query).toLowerCase();
        const picks = Array.isArray(params.files) ? params.files.map(text).slice(0, 4) : [];
        const catalog = chat?.list() ?? [];
        const entries = picks.length ? picks.flatMap((pick) => catalog.filter((row) => `chat:${row.id}` === pick))
          : catalog.filter((row) => `${row.name} ${row.origin}`.toLowerCase().includes(query));
        if (picks.length !== 0 && picks.length !== entries.length) return { ok: false, code: "not_found", error: "One or more pictures are not in this chat. List scope chat for their exact IDs." };
        const offset = picks.length ? 0 : Math.max(0, Math.floor(Number(params.offset) || 0));
        const page = entries.slice(offset, offset + SHEET_SIZE);
        const images: ToolImage[] = [];
        if (picks.length || params.show === true) {
          for (const row of page.slice(0, 4)) {
            const image = await chat?.read(row.id);
            if (image) images.push({ ...image, label: row.name });
          }
        }
        const lines = page.map((row) => `chat:${row.id}  ${row.name} (${row.origin})`);
        return { ok: true, data: { sources: page.map((row) => `chat:${row.id}`), total: entries.length }, ...(images.length ? { images } : {}),
          display: (lines.length ? `Chat picture references, newest first:\n${lines.join("\n")}` : "No matching pictures in this chat.") +
            (offset + page.length < entries.length ? `\nMore at offset ${offset + page.length}.` : "") +
            (images.length ? `\nAttached: ${images.map((image) => image.label).join(", ")}.` : "") };
      }
      const read = (file: string) => { try { return readFileSync(join(options.uploadsDir, file)); } catch { return null; } };
      const chosen = Array.isArray(params.files) ? params.files.map((file) => text(file)).filter(Boolean).slice(0, 4) : [];
      if (chosen.length) {
        // Only names the library lists, so a path cannot reach outside the uploads folder.
        const known = new Set(library.lookup("", 500).map((row) => row.file));
        const images: ToolImage[] = [];
        const lines = chosen.map((file) => {
          const bytes = known.has(file) ? read(file) : null;
          if (!bytes) return `- ${file}: not in the uploads folder.`;
          images.push(previewOf(bytes, file));
          const colours = paletteLine(bytes);
          return `- ${file}: ${useNote(options.uploadsDir, file, bytes, options.uploadOwner?.())}${colours ? `\n  Main colours: ${colours}` : ""}`;
        });
        if (!images.length) return { ok: false, code: "not_found", error: `None of those files is in the uploads folder:\n${lines.join("\n")}` };
        return { ok: true, images, data: { files: chosen }, display: `${images.length} of ${chosen.length} attached, in this order:\n${lines.join("\n")}\n\n${REVIEW_IMAGE}` };
      }
      const query = text(params.query);
      const rows = library.lookup(query, 500);
      if (rows.length === 0) {
        const total = library.lookup("", 500).length;
        return { ok: true, data: { files: [] }, display: total === 0 ? "No pictures have been generated yet, and the uploads folder has no other pictures." : `None of the ${total} saved picture${total === 1 ? "" : "s"} show "${query}". Call again without a query to see them all.` };
      }
      const offset = Math.max(0, Math.min(rows.length - 1, Math.floor(Number(params.offset) || 0)));
      const page = rows.slice(offset, offset + SHEET_SIZE);
      const files = page.map((row) => ({ row, bytes: read(row.file) }));
      const lines = files.map(({ row, bytes }, index) => {
        const entry = row.entry;
        const pixels = entry?.width && entry.height ? `${entry.width}x${entry.height}` : bytes && isPng(bytes) && bytes.length >= 24 ? `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}` : "";
        const facts = [pixels, entry?.kind, `made ${age(row.at)}`].filter(Boolean).join(", ");
        const prompt = entry ? `\n   ${clipped(entry.prompt, 150)}${entry.reference ? ` (style of ${entry.reference})` : ""}` : "\n   (no prompt recorded: made before Wright kept an index, or added by the user)";
        return `${offset + index + 1}. ${row.file}  (${facts})${prompt}\n   ${bytes ? shortUse(options.uploadsDir, row.file, bytes, options.uploadOwner?.()) : "The file could not be read."}`;
      });
      const sheet = params.show === true ? contactSheet(files.map(({ bytes }) => bytes && isPng(bytes) ? decodePng(bytes) : null), offset + 1) : null;
      const more = offset + page.length < rows.length ? `\nShowing ${offset + 1} to ${offset + page.length} of ${rows.length}; pass offset ${offset + page.length} for the next ones.` : "";
      return {
        ok: true,
        data: { files: page.map((row) => row.file), total: rows.length },
        ...(sheet ? { images: [{ mediaType: "image/png" as const, data: encodePng(sheet).toString("base64"), width: sheet.width, height: sheet.height, label: "saved pictures" }] } : {}),
        display: `${rows.length} saved picture${rows.length === 1 ? "" : "s"}${query ? ` for "${query}"` : ""}, best match first:\n${lines.join("\n")}${more}\n\n` +
          (sheet ? "The contact sheet attached shows them numbered as listed, left to right and top to bottom. Pass files to see chosen ones larger." : "Pass show true to see them on one contact sheet.") +
          ` ${REVIEW_IMAGE} To use one that is not on Roblox yet: upload_asset with its file and type "Decal" (the user approves), then set an ImageLabel's Image to the image id it returns.`,
      };
    },
  };
  return [findSaved];
}

export function createImageTools(options: ImageToolOptions): Tool[] {
  const made = new Map<string, number>();
  const library = new ImageLibrary(options.uploadsDir);
  const bundledSkills = resolveBundledSkillsDir();
  /** Per call, not per prompt: concurrent batches can receive different approvals. */
  const promisedReuse = new WeakMap<ToolParams, Set<number>>();
  const providerOf = (params: ToolParams) => pickImageProvider(params, options.selection);
  const requestFor = (params: ToolParams, dir?: string) => ({ ...requestOf(params, dir), provider: providerOf(params) });
  const sameAsBefore = (params: ToolParams): SavedImage | undefined => params.regenerate === true || boardProblem(params, options.chat) ? undefined : library.findSame(requestFor(params, options.uploadsDir));
  const routeProblem = (params: ToolParams) => {
    if (providerOf(params) !== "antigravity" || sameAsBefore(params)) return null;
    if (!options.selection?.nanoReady) return "Nano Banana needs Antigravity CLI 1.5.16 or later signed in. Open Settings > Providers > Antigravity to check it. No other plan was used.";
    return boardOf(params).length > NANO_MAX_REFS ? `Nano Banana accepts up to ${NANO_MAX_REFS} reference images through Antigravity. Use fewer references or select GPT Image.` : null;
  };
  const referenceDetail = (params: ToolParams) => {
    const board = boardOf(params);
    if (board.length) return ` Reference images sent: ${board.map(({ source, use }, i) => `${i + 1}. ${sourceLabel(source, options.chat)} (${use})`).join("; ")}.`;
    return text(params.reference) ? ` Sends ${text(params.reference)} as a style reference.` : kindOf(params) === "icon" ? " Includes Wright's icon style study when available." : "";
  };

  /** One picture: handed back from the library when the same request was made before, generated otherwise. */
  const makeOne = async (params: ToolParams, readInputs: () => ReturnType<typeof loadReferences>, request: ReturnType<typeof requestFor>, reuseOnly: boolean, context?: ToolExecutionContext): Promise<ToolResult> => {
    const provider = request.provider;
    const label = IMAGE_PROVIDER_NAMES[provider];
    const saved = params.regenerate !== true && library.findSame(request);
    if (saved) {
      if (mentionsQrCode(saved.file)) return { ok: false, code: "roblox_asset_policy", error: QR_IMAGE_ERROR };
      let bytes: Buffer;
      try { bytes = readFileSync(join(options.uploadsDir, saved.file)); } catch { return { ok: false, code: "saved_image_missing", error: `The saved picture ${saved.file} could not be read. Call generate_image again to make it.` }; }
      const use = useNote(options.uploadsDir, saved.file, bytes, options.uploadOwner?.());
      return {
        ok: true,
        data: { file: saved.file, kind: saved.kind, provider, reused: true, ...(saved.width && saved.height ? { width: saved.width, height: saved.height } : {}), use },
        images: [previewOf(bytes, saved.file)],
        display: `Reused ${saved.file}, made ${age(saved.at)} from this same request, so nothing was generated and none of the image allowance was used. The picture is attached.\n` +
          `${REVIEW_IMAGE}\n${use}`,
      };
    }
    // Let through as a reuse, but the saved file has since gone: generating now would skip the approval.
    if (reuseOnly) {
      return { ok: false, code: "saved_image_missing", error: "The saved picture for this request is no longer in the uploads folder. Call generate_image again to make it; the user will be asked first." };
    }
    const inputs = await readInputs();
    if (!inputs.ok) return { ok: false, code: "bad_reference", error: inputs.error };
    context?.signal.throwIfAborted();
    const runId = context?.runId ?? "";
    const count = made.get(runId) ?? 0;
    if (count >= MAX_IMAGES_PER_RUN) {
      return { ok: false, code: "image_cap", error: `This run has already generated ${MAX_IMAGES_PER_RUN} pictures, the most one run may. Use what exists, or ask the user to continue in a new message.` };
    }
    const kind = kindOf(params);
    const stem = fileStem(params);
    const shape = text(params.shape) === "wide" ? "wide" : text(params.shape) === "tall" ? "tall" : "square";
    const signal = context?.signal ?? new AbortController().signal;
    let answer: GeneratedImage;
    try {
      // Counted before the request: a picture that fails after ChatGPT drew it still used the allowance.
      made.set(runId, count + 1);
      if (made.size > 64) made.delete(made.keys().next().value!);
      answer = await options.generate({
        prompt: imagePrompt(params),
        size: kind === "icon" ? SIZES.square : SIZES[shape],
        background: kind === "icon" ? "transparent" : "opaque",
        ...(inputs.images.length ? { references: inputs.images } : {}),
      }, signal, provider);
    } catch (error) {
      if (signal.aborted) throw error;
      const code = error instanceof ProviderError ? error.code : undefined;
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        code: code === "image_limit_reached" ? "image_limit_reached" : "image_generation",
        error: code === "image_limit_reached"
          ? `${message} No picture was made. Do not try again in this run; tell the user, and use an emoji or text in its place for now.`
          : `${label} did not make the picture: ${message}`,
      };
    }
    if (!isPng(answer.bytes)) return { ok: false, code: "image_generation", error: `${label} returned something that is not a PNG picture, so nothing was saved.` };

    const tidy = tidyPicture(answer.bytes, kind);
    await mkdir(options.uploadsDir, { recursive: true });
    const file = freeName(options.uploadsDir, stem);
    const temporary = join(options.uploadsDir, `.${file}.${process.pid}.tmp`);
    await writeFile(temporary, tidy.bytes);
    await rename(temporary, join(options.uploadsDir, file));

    const facts = tidy.facts;
    // Remembered so a later run can find it instead of drawing it again. A failure here loses only that.
    try {
      library.add({ file, ...request, ...(facts ? { width: facts.width, height: facts.height } : {}), bytes: tidy.bytes.length, at: Date.now() });
    } catch { /* the picture itself is saved */ }
    const notes: string[] = [];
    if (facts) {
      if (kind === "icon" && !tidy.trimmed) notes.push("The background came back solid, not transparent, so the icon was not trimmed. Use a matching background, or choose GPT Image for a transparent cutout.");
      if (kind === "icon" && tidy.trimmed && 100 - facts.transparentPercent < 12) notes.push("Very little of the frame is drawn on; the icon may read poorly at button size.");
    } else {
      notes.push("Wright could not read the picture's pixels, so it was saved as it came and not checked.");
    }
    const limit = answer.limit?.usedPercent;
    const preview = decodePng(tidy.preview);
    const image: ToolImage = {
      mediaType: "image/png",
      data: tidy.preview.toString("base64"),
      ...(preview ? { width: preview.width, height: preview.height } : {}),
      label: file,
    };
    const size = facts ? `${facts.width}x${facts.height}` : "size unknown";
    return {
      ok: true,
      data: { file, kind, provider, ...(facts ? { width: facts.width, height: facts.height, transparentPercent: facts.transparentPercent } : {}), ...(notes.length ? { notes } : {}), ...(typeof limit === "number" ? { imageAllowanceUsedPercent: limit } : {}) },
      images: [image],
      display: `Generated ${file} with ${label} (${size}${kind === "icon" && tidy.trimmed ? ", transparent background, trimmed to its subject" : ""}). The picture is attached. ${REVIEW_IMAGE}\n` +
        `It is in the uploads folder. To use it in the game: upload_asset with file "${file}" and type "Decal" (the user approves the upload), then set an ImageLabel or ImageButton's Image to the image id it returns.` +
        `${kind === "icon" ? `\nFor more icons in the same style, pass reference "${file}".` : ""}` +
        `${notes.length ? `\n${notes.join("\n")}` : ""}` +
        `${typeof limit === "number" ? `\nChatGPT's daily image allowance: ${limit}% used.` : ""}`,
    };
  };

  const approval = (params: ToolParams) => {
    const items = imageItems(params);
    const reused = promisedReuse.get(params) ?? new Set<number>();
    items.forEach((item, index) => { if (sameAsBefore(item)) reused.add(index); });
    promisedReuse.set(params, reused);
    const fresh = items.filter((_, index) => !reused.has(index));
    const noun = kindOf(params) === "icon" ? "icon" : "picture";
    const count = Array.isArray(params.images) ? `${fresh.length} ${noun}${fresh.length === 1 ? "" : "s"}` : noun === "icon" ? "an icon" : "a picture";
    const providers = [...new Set(fresh.map(providerOf))];
    const allowance = providers.map((p) => p === "chatgpt" ? "your ChatGPT plan's daily image allowance" : "your Antigravity plan's quota").join(" and ");
    return {
      title: `Generate ${count} with ${providers.map((p) => IMAGE_PROVIDER_NAMES[p]).join(" and ")}`,
      detail: `Uses ${allowance}. Saved as ${fresh.map((item) => `${fileStem(item)}.png`).join(", ")} in Wright's uploads folder; nothing is uploaded to Roblox.` +
        (fresh.length < items.length ? ` ${items.length - fresh.length} reused.` : "") + referenceDetail(params),
      preview: { language: "text", text: Array.isArray(params.images) ? fresh.map((item) =>
        `${fileStem(item)}.png - ${IMAGE_PROVIDER_NAMES[providerOf(item)]}\n${imagePrompt(item)}`).join("\n\n") : imagePrompt(params) },
    };
  };
  const generateImage: Tool = {
    name: "generate_image",
    // It draws on the user's ChatGPT plan, so it is approved like anything else that leaves this computer.
    // The same request as an earlier one only hands back the saved file: nothing is spent, so nothing is asked.
    risk: (params) => {
      const items = imageItems(params);
      const reused = new Set(items.flatMap((item, i) => sameAsBefore(item) ? [i] : []));
      promisedReuse.set(params, reused);
      return reused.size === items.length ? "read" : "irreversible";
    },
    describeApproval: approval,
    connection: (params): ConnectionNeed | null => {
      if (options.iconsOnly && planIconProblem(params)) return null;
      if (options.connected?.() !== false) return null;
      // A picture that already exists is handed back without ChatGPT.
      const fresh = imageItems(params).filter((item) => !sameAsBefore(item));
      if (!fresh.some((item) => providerOf(item) === "chatgpt")) return null;
      const noun = kindOf(params) === "icon" ? "icon" : "picture";
      return {
        service: "chatgpt",
        summary: {
          title: `Connect ChatGPT to generate ${fresh.length === 1 ? (noun === "icon" ? "an icon" : "a picture") : `${fresh.length} ${noun}s`}`,
          detail: `No ChatGPT subscription is connected. Connecting approves this request; this chat keeps its model. ${approval(params).detail}`,
          preview: approval(params).preview,
        },
        declined: IMAGES_NOT_CONNECTED,
      };
    },
    description:
      "Generate a game icon or full picture using the user's image plan. " +
      (options.selection?.preference === "auto"
        ? `Choose provider separately for each image. Ready: ${[options.selection.gptReady && "chatgpt", options.selection.nanoReady && "antigravity"].filter(Boolean).join(", ") || "none"}. Prefer chatgpt for transparent cutouts, exact lettering and tightly specified layouts; antigravity (Nano Banana) for opaque scenes, edits and character/object consistency across references (max 3). `
        : `The user selected ${IMAGE_PROVIDER_NAMES[options.selection?.preference ?? "chatgpt"]}; do not change providers. `) +
      "Icons use Wright's ink-cut vector art and a bundled style reference (wright-icon-art). Describe the subject, its colours and defining detail. " +
      "If the user declines, carry on without the picture. " +
      "Inspect the PNG before using it. Never use or upload QR-like graphics, off-site links, or unreviewed images. " +
      "To use it in the game, call upload_asset with that file and type Decal, then set an ImageLabel or ImageButton's Image to the image id it returns. " +
      `For several pictures at once pass images, a list of up to ${MAX_IMAGES_PER_CALL} { name, prompt }, instead of prompt and name; they are made ${PARALLEL} at a time with one approval, sharing kind, shape and reference. ` +
      "For siblings use one accepted icon as reference, or combine up to five visual inputs with references and say which feature each contributes. " +
      "Every picture is kept: call find_saved_images first, and a request identical to an earlier one returns that picture without generating or asking. Not callable inside multi.",
    parameters: [
      { name: "prompt", type: "string", required: false, description: "For an icon: subject, colour, and defining feature, e.g. \"a gold trail token stamped with a bootprint\". The tool adds the drawing style. For a full picture, describe the scene and its style." },
      { name: "name", type: "string", required: false, description: "File name without extension: lower-case letters, digits and hyphens, e.g. \"coin-icon\"." },
      ...(options.selection?.preference === "auto" ? [{ name: "provider", type: "enum" as const, enumValues: ["chatgpt", "antigravity"], required: false, description: "Your choice for this visual brief; a batch entry can override it." }] : []),
      { name: "images", type: "array", required: false, description: `Several pictures in one call, in place of prompt and name: up to ${MAX_IMAGES_PER_CALL} entries. kind, shape, style, reference and regenerate apply to all of them.`,
        schema: { type: "array", minItems: 1, maxItems: MAX_IMAGES_PER_CALL, items: { type: "object", properties: { name: { type: "string" }, prompt: { type: "string" },
          ...(options.selection?.preference === "auto" ? { provider: { type: "string", enum: ["chatgpt", "antigravity"] } } : {}) }, required: ["name", "prompt"] } } },
      { name: "kind", type: "enum", enumValues: ["icon", "picture"], required: false, description: "icon (default): one subject on a transparent background, trimmed to a 512 pixel square. picture: a full image with its own background, up to 1024 pixels." },
      { name: "shape", type: "enum", enumValues: ["square", "wide", "tall"], required: false, description: "For kind picture only. Default square." },
      { name: "style", type: "enum", enumValues: ["item", "sticker", "badge"], required: false,
        description: "Three roles in one outlined vector family: item (default) for objects, currency and pets; sticker for control glyphs; badge for a pass or boost medallion, with short lettering only if requested." },
      { name: "reference", type: "string", required: false, description: "One style anchor, by bare filename in uploads. With no explicit references, icons get their house study and full pictures get none." },
      { name: "references", type: "array", required: false, schema: boardSchema,
        description: "Instead of reference: 1-5 ordered {source,use} entries shared by all outputs. Source: uploads filename (PNG/JPEG/WebP), chat: ID from find_saved_images(scope: chat), or study:item/sticker/badge. Say what to borrow: shape, palette, finish, composition, etc." },
      { name: "regenerate", type: "boolean", required: false, description: "Make a new picture even though the same request was generated before. Only when the saved one is not good enough." },
    ],
    example: '{ "prompt": "a gold trail token stamped with a bootprint", "name": "trail-token" } or { "images": [{ "name": "gem-icon", "prompt": "an ice-blue gem with a split tip" }, { "name": "egg-icon", "prompt": "a honey-yellow egg with a teal zigzag" }], "reference": "trail-token.png" }',
    validate: (params) => {
      const problem = (options.iconsOnly && planIconProblem(params)) || boardProblem(params, options.chat);
      if (problem) return problem;
      if (params.images !== undefined) {
        if (!Array.isArray(params.images) || params.images.length === 0) return "images must be a list of { name, prompt }.";
        if (text(params.prompt) || text(params.name)) return "Pass prompt and name for one picture, or images for several, not both.";
        if (params.images.length > MAX_IMAGES_PER_CALL) return `images has ${params.images.length} entries; one call makes at most ${MAX_IMAGES_PER_CALL}. Split the rest into another call.`;
        const items = imageItems(params);
        for (const [index, item] of items.entries()) {
          const problem = validateOne(item, options.chat) ?? routeProblem(item);
          if (problem) return `images[${index}]: ${problem}`;
        }
        const names = items.map(fileStem);
        const twice = names.find((name, index) => names.indexOf(name) !== index);
        if (twice) return `images names ${twice} twice; give each picture its own name.`;
      } else {
        const problem = validateOne(params, options.chat) ?? routeProblem(params);
        if (problem) return problem;
      }
      if (text(params.shape) && text(params.shape) !== "square" && kindOf(params) === "icon") return "An icon is always square. Use kind picture for a wide or tall image.";
      return null;
    },
    execute: async (params, context): Promise<ToolResult> => {
      const forbidden = options.iconsOnly && planIconProblem(params);
      if (forbidden) return { ok: false, code: "permission_denied", error: forbidden };
      const items = imageItems(params);
      const invalid = boardProblem(params, options.chat);
      if (invalid) return { ok: false, code: "bad_reference", error: invalid };
      for (const item of items) {
        const problem = qrImageProblem(item, options.chat);
        if (problem) return { ok: false, code: "roblox_asset_policy", error: problem };
        const unavailable = routeProblem(item);
        if (unavailable) return { ok: false, code: "images_unavailable", error: unavailable };
      }
      const requests = items.map((item) => requestFor(item, options.uploadsDir));
      // Reuses need no bytes; fresh outputs share one snapshot of the board, including failures.
      let pending: ReturnType<typeof loadReferences> | undefined;
      const inputs = () => pending ??= loadReferences(params, kindOf(params) === "icon" ? styleOf(params) : undefined, options.uploadsDir, bundledSkills, options.chat);
      const reuseOnly = promisedReuse.get(params);
      promisedReuse.delete(params);
      if (!Array.isArray(params.images)) return makeOne(params, inputs, requests[0]!, !!reuseOnly?.has(0), context);
      const results: ToolResult[] = new Array(items.length);
      const stopped = new Map<ImageProvider, { code: string; error: string }>();
      let next = 0;
      // A few at a time: a set of icons is ready in about the time of three, and a used-up allowance stops what has not started.
      const worker = async () => {
        while (next < items.length) {
          const index = next++;
          const provider = requests[index]!.provider;
          const unavailable = stopped.get(provider);
          if (unavailable && !sameAsBefore(items[index]!)) { results[index] = { ok: false, ...unavailable }; continue; }
          const result = await makeOne(items[index]!, inputs, requests[index]!, !!reuseOnly?.has(index), context);
          results[index] = result;
          if (!result.ok && (result.code === "image_limit_reached" || result.code === "image_cap")) {
            stopped.set(provider, { code: result.code, error: result.code === "image_cap" ? "Not tried: this run has made as many pictures as one run may." : `Not tried: ${IMAGE_PROVIDER_NAMES[provider]}'s image allowance is used up.` });
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));

      type Made = { file: string; reused?: boolean; width?: number; height?: number; transparentPercent?: number; notes?: string[]; use?: string; imageAllowanceUsedPercent?: number };
      const rows = items.map((item, index) => {
        const result = results[index]!;
        if (!result.ok) return { name: fileStem(item), ok: false as const, code: result.code, error: result.error };
        const data = result.data as Made;
        return { name: fileStem(item), ok: true as const, provider: providerOf(item), file: data.file, ...(data.reused ? { reused: true } : {}), ...(data.width && data.height ? { width: data.width, height: data.height } : {}),
          ...(data.notes?.length ? { notes: data.notes } : {}), ...(data.use ? { use: data.use } : {}) };
      });
      const good = rows.filter((row) => row.ok);
      const lines = rows.map((row) => row.ok
        ? `- ${row.file}: ${row.reused ? "reused, made before from this same request" : "generated"} with ${IMAGE_PROVIDER_NAMES[row.provider]}${row.width ? `, ${row.width}x${row.height}` : ""}${row.notes ? `. ${row.notes.join(" ")}` : ""}${row.use ? ` ${row.use}` : ""}`
        : `- ${row.name}: not made. ${row.error}`);
      if (!good.length) return { ok: false, code: rows.find((row) => !row.ok)?.code ?? "image_generation", error: `None of the ${items.length} pictures was made:\n${lines.join("\n")}` };
      const limits = results.map((result) => result.ok ? (result.data as Made).imageAllowanceUsedPercent : undefined).filter((value): value is number => typeof value === "number");
      const limit = limits.length ? Math.max(...limits) : undefined;
      const generated = good.filter((row) => !row.reused);
      return {
        ok: true,
        data: { files: good.map((row) => row.file), results: rows, ...(typeof limit === "number" ? { imageAllowanceUsedPercent: limit } : {}) },
        images: results.flatMap((result) => result.ok ? result.images ?? [] : []),
        display: `${good.length} of ${items.length} pictures ready (${generated.length} generated, ${good.length - generated.length} reused). They are attached in this order; look at them before using them.\n${lines.join("\n")}\n` +
          `They are in the uploads folder. ${REVIEW_IMAGE} To use one in the game: upload_asset with its file and type "Decal" (the user approves each upload), then set an ImageLabel or ImageButton's Image to the image id it returns.` +
          `${good.length < items.length ? "\nCall again with only the ones that were not made, if they are still wanted." : ""}` +
          `${typeof limit === "number" ? `\nChatGPT's daily image allowance: ${limit}% used.` : ""}`,
      };
    },
  };

  if (options.iconsOnly) {
    generateImage.description = "Generate requested game icons only, one subject per transparent vector-style PNG, not SVG. Never generate mockups, screens, scenes, style references or sheets. Check find_saved_images first. New icons require approval. Use images for a batch of separate icons.";
    generateImage.parameters = generateImage.parameters.filter(({ name }) => name !== "shape").map((param) => {
      if (param.name === "kind") return { ...param, enumValues: ["icon"], description: "Individual game icon (default)." };
      if (param.name === "prompt") return { ...param, description: "One icon's subject, colours and defining detail." };
      if (param.name === "images") return { ...param, description: `Up to ${MAX_IMAGES_PER_CALL} separate icons sharing style and references.` };
      if (param.name === "reference") return { ...param, description: "One style anchor by bare filename in uploads. Without references, icons get their house study." };
      return param;
    });
  }
  return [generateImage];
}
