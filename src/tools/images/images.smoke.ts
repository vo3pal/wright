// Image generation: reading and tidying a PNG, the generate_image
// tool against a stand-in generator, and the ChatGPT adapter's request against
// a stand-in for chatgpt.com. Nothing here reaches OpenAI.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { approvalSummary, decideToolPolicy, toolRisk } from "../../agent/policy.js";
import type { ToolExecutionContext, ToolParams, ToolResult } from "../../agent/types.js";
import { chatPictures } from "../../host/chatPictures.js";
import { MediaStore } from "../../host/mediaStore.js";
import type { PersistedThreadEvent } from "../../host/protocol.js";
import { ChatGptOAuthAdapter } from "../../providers/chatgpt.js";
import { generateAntigravityImage } from "./antigravity.js";
import { pickImageProvider, type ImageSelection } from "./selection.js";
import { ProviderError, type GeneratedImage, type ImageRequest } from "../../providers/types.js";
import { ICON_STYLES, MAX_IMAGES_PER_RUN, createImageTools, createSavedImageTools, imagePrompt, tidyPicture } from "./index.js";
import { ImageLibrary, requestKey } from "./library.js";
import { ImageRoute, type ImageMaker } from "./route.js";
import { formatPalette, paletteLine, paletteOf } from "./palette.js";
import { crop, decodePng, describePixels, encodePng, padToSquare, shrink, type Pixels } from "./png.js";
import jpeg from "jpeg-js";

let passed = 0;
const check = (name: string, condition: unknown) => { assert.ok(condition, name); passed++; };

/** A see-through canvas with one opaque rectangle. */
function canvas(width: number, height: number, box?: { x: number; y: number; width: number; height: number; colour?: [number, number, number] }, background?: [number, number, number]): Pixels {
  const data = Buffer.alloc(width * height * 4);
  if (background) for (let index = 0; index < width * height; index++) data.set([...background, 255], index * 4);
  if (box) {
    for (let y = box.y; y < box.y + box.height; y++) {
      for (let x = box.x; x < box.x + box.width; x++) data.set([...(box.colour ?? [255, 197, 49]), 255], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

// ── Reading and writing PNG ──
{
  const picture = canvas(40, 30, { x: 10, y: 5, width: 12, height: 20 });
  const again = decodePng(encodePng(picture));
  check("a picture survives being written and read back", !!again && again.width === 40 && again.height === 30 && again.data.equals(picture.data));
  const facts = describePixels(picture);
  check("the drawn area is found", JSON.stringify(facts.subject) === JSON.stringify({ x: 10, y: 5, width: 12, height: 20 }) && facts.cornersTransparent && !facts.touchesEdge);
  check("the see-through share is counted", facts.transparentPercent === Math.round((1200 - 240) / 1200 * 100));
  check("a subject at the edge is noticed", describePixels(canvas(20, 20, { x: 0, y: 4, width: 6, height: 6 })).touchesEdge);
  check("an empty picture has no subject", describePixels(canvas(8, 8)).subject === null);

  // A real file written by another encoder, with every row filter in use.
  const icon = readFileSync(fileURLToPath(new URL("../../../app/src-tauri/icons/128x128.png", import.meta.url)));
  const real = decodePng(icon);
  check("a real PNG with filtered rows is read", !!real && real.width === 128 && real.height === 128);
  // 62% see-through and 35% solid, as measured with an independent decoder (Pillow).
  const realFacts = describePixels(real!);
  let solid = 0;
  for (let index = 3; index < real!.data.length; index += 4) if (real!.data[index]! > 239) solid++;
  check("its pixels match an independent decoder", realFacts.transparentPercent === 62 && Math.round(solid / (128 * 128) * 100) === 35);

  check("something that is not a PNG is refused", decodePng(Buffer.from("not a picture at all, just some text bytes")) === null);
  const interlaced = Buffer.from(encodePng(picture));
  interlaced[28] = 1;
  check("an interlaced PNG is left alone rather than misread", decodePng(interlaced) === null);

  // Palette: a navy panel with a gold card and a red button, on a see-through margin.
  const panel = canvas(100, 100, { x: 50, y: 0, width: 50, height: 40, colour: [242, 193, 78] }, [27, 42, 74]);
  for (let y = 80; y < 100; y++) for (let x = 0; x < 20; x++) panel.data.set([214, 48, 49, 255], (y * 100 + x) * 4);
  for (let y = 0; y < 10; y++) for (let x = 0; x < 10; x++) panel.data.set([0, 0, 0, 0], (y * 100 + x) * 4);
  const colours = paletteOf(panel, 6);
  const share = (hexValue: string) => colours.find((colour) => colour.hex === hexValue)?.share ?? 0;
  check("the palette names each colour by value, the largest first", colours[0]!.hex === "#1B2A4A" && share("#F2C14E") > 0.18 && share("#D63031") > 0.02 && colours.length === 3);
  check("see-through pixels are not counted", Math.abs(colours.reduce((sum, colour) => sum + colour.share, 0) - 1) < 0.001 && Math.abs(share("#1B2A4A") - 7500 / 9900) < 0.02);
  check("it reads as a short line", /^#1B2A4A 76%, #F2C14E 20%, #D63031 4%$/.test(formatPalette(colours)));
  check("PNG and JPEG are read, other bytes give no line", paletteLine(encodePng(panel)).startsWith("#1B2A4A") &&
    /^#[0-9A-F]{6} \d+%/.test(paletteLine(Buffer.from(jpeg.encode({ width: 100, height: 100, data: panel.data }, 90).data), "image/jpeg")) &&
    paletteLine(Buffer.from("not a picture"), "image/webp") === "" && paletteOf(canvas(8, 8)).length === 0);

  const cut = crop(picture, 10, 5, 12, 20);
  check("crop keeps exactly the box", cut.width === 12 && cut.height === 20 && describePixels(cut).transparentPercent === 0);
  const square = padToSquare(cut, 0.05);
  check("padding makes a centred square with a margin", square.width === square.height && square.width === 22 && describePixels(square).subject!.x === 5 && describePixels(square).subject!.y === 1);
  const small = shrink(canvas(400, 200, { x: 100, y: 50, width: 200, height: 100 }), 100);
  check("shrink caps the longer side and keeps the shape", small.width === 100 && small.height === 50);
  check("shrink leaves a small picture untouched", shrink(picture, 512) === picture);
  // A hard edge between a red box and nothing: the half-covered pixel stays red, only fainter.
  const edge = shrink(canvas(4, 2, { x: 0, y: 0, width: 1, height: 2, colour: [255, 0, 0] }), 2);
  check("see-through neighbours do not darken an edge", edge.data[0] === 255 && edge.data[1] === 0 && edge.data[3]! > 100 && edge.data[3]! < 160);
}

// ── Tidying what the model returns ──
{
  const drawn = encodePng(canvas(1254, 1254, { x: 300, y: 200, width: 600, height: 800 }));
  const icon = tidyPicture(drawn, "icon");
  check("an icon is trimmed to its subject on a square of 512", icon.trimmed && icon.facts!.width === 512 && icon.facts!.height === 512);
  check("the subject now fills most of the frame", icon.facts!.subject!.height > 450 && icon.facts!.cornersTransparent);
  check("the trimmed icon is a readable PNG", decodePng(icon.bytes)?.width === 512);
  const solid = tidyPicture(encodePng(canvas(1024, 1024, { x: 300, y: 300, width: 400, height: 400 }, [255, 255, 255])), "icon");
  check("an icon that came back on a solid background is not trimmed", !solid.trimmed && solid.facts!.transparentPercent === 0 && solid.facts!.width === 512);
  const wide = tidyPicture(encodePng(canvas(1536, 1024, undefined, [20, 40, 90])), "picture");
  check("a picture keeps its shape and is capped at 1024", !wide.trimmed && wide.facts!.width === 1024 && wide.facts!.height === 683);
  check("its preview is smaller still", decodePng(wide.preview)?.width === 512);
  const odd = tidyPicture(Buffer.from("definitely not a png, whatever its name"), "icon");
  check("an unreadable file passes through unchanged", odd.facts === null && odd.bytes.toString().startsWith("definitely"));
}

// ── The tool ──
const dir = mkdtempSync(join(tmpdir(), "wright-images-"));
try {
  const uploads = join(dir, "uploads");
  const requests: ImageRequest[] = [];
  let next: () => Promise<GeneratedImage> = async () => ({ bytes: encodePng(canvas(1254, 1254, { x: 200, y: 200, width: 800, height: 800 })), limit: { usedPercent: 4, resetsAt: Date.now() + 3_600_000 } });
  const tool = createImageTools({ uploadsDir: uploads, generate: async (request) => { requests.push(request); return next(); } })[0]!;
  const context = (runId: string, signal = new AbortController().signal) => ({ signal, sessionId: "s", runId, turn: 1, toolCallId: "c", ordinal: 0 }) as ToolExecutionContext;
  const run = async (params: ToolParams, runId = "run-1") => await tool.execute(params, context(runId)) as ToolResult;

  check("it is called generate_image and always asks first", tool.name === "generate_image" && toolRisk(tool, { prompt: "a coin", name: "coin" }) === "irreversible" &&
    decideToolPolicy("auto", "irreversible") === "ask" && decideToolPolicy("read_only", "irreversible") === "deny");
  const card = approvalSummary(tool, { prompt: "a gold coin, cartoon", name: "coin-icon" });
  check("the approval card names the plan, the file and the prompt as sent", /ChatGPT/.test(card.title) && /daily image allowance/.test(card.detail ?? "") && /coin-icon\.png/.test(card.detail ?? "") &&
    card.preview?.text === imagePrompt({ prompt: "a gold coin, cartoon", name: "coin-icon" }) && /transparent background/.test(card.preview.text));
  const pictureCard = approvalSummary(tool, { prompt: "a night sky menu background", kind: "picture", name: "sky" });
  check("icons and full pictures carry the same platform constraints in their approval previews", [card, pictureCard].every(({ preview }) =>
    /general Roblox audience.*graphic injury.*Never depict QR codes or QR-like patterns.*URLs.*reference image/.test(preview?.text ?? "")) &&
    pictureCard.preview?.text.startsWith("a night sky menu background."));
  check("an icon gets the item house style by default, and no text", imagePrompt({ prompt: "a red basket" }).includes(ICON_STYLES.item) && /No text or letters/.test(imagePrompt({ prompt: "a red basket" })));
  check("sticker and badge styles are added when asked; only a badge may carry lettering",
    imagePrompt({ prompt: "a close cross", style: "sticker" }).includes(ICON_STYLES.sticker) &&
    imagePrompt({ prompt: "a clover with x2", style: "badge" }).includes(ICON_STYLES.badge) && /Text only if the prompt asks/.test(imagePrompt({ prompt: "a clover with x2", style: "badge" })) &&
    !/No text/.test(imagePrompt({ prompt: "a clover with x2", style: "badge" })));
  check("a set shares its style", imagePrompt({ prompt: "x", style: "badge" }) !== imagePrompt({ prompt: "x" }));

  check("a prompt is required", /what to draw/.test(tool.validate!({ prompt: " ", name: "coin" }) ?? ""));
  check("a file name must be plain", /lower-case letters/.test(tool.validate!({ prompt: "a coin", name: "../coin" }) ?? "") && /lower-case letters/.test(tool.validate!({ prompt: "a coin", name: "" }) ?? ""));
  check("an icon cannot be wide", /always square/.test(tool.validate!({ prompt: "a coin", name: "coin", shape: "wide" }) ?? ""));
  check("a good call passes", tool.validate!({ prompt: "a coin", name: "Coin-Icon.png" }) === null && tool.validate!({ prompt: "a sky", name: "sky", kind: "picture", shape: "wide" }) === null);

  const qrRequests: ToolParams[] = [
    { name: "invite-icon", prompt: "a decorative, non-scannable QR code" },
    { name: "ref-qr-code", prompt: "a glossy square button" },
    { name: "invite-icon", prompt: "a glossy square button", reference: "Ref QR Code.png" },
    { images: [{ name: "coin", prompt: "a gold coin" }, { name: "invite-icon", prompt: "a fake QR-code graphic" }] },
  ];
  for (const params of qrRequests) {
    const result = await run(params);
    check("a QR-code request is refused before approval or generation (including mixed batches)", /QR-code imagery/.test(tool.validate!(params) ?? "") &&
      !result.ok && result.code === "roblox_asset_policy" && requests.length === 0);
  }

  const made = await run({ prompt: "a gold coin, cartoon", name: "coin-icon" });
  check("an icon is saved in the uploads folder", made.ok && existsSync(join(uploads, "coin-icon.png")) && readdirSync(uploads).filter((name) => name.endsWith(".png")).length === 1);
  check("the saved file is the trimmed 512 square", decodePng(readFileSync(join(uploads, "coin-icon.png")))?.width === 512);
  check("the request asked for a transparent square with the same content rules shown for approval", requests[0]!.size === "1024x1024" && requests[0]!.background === "transparent" && requests[0]!.prompt === card.preview?.text);
  const studyBytes = (name: string) => readFileSync(new URL(`../../../skills/wright/wright-icon-art/references/${name}`, import.meta.url));
  check("an ordinary icon sends the original item study and the guide's shared ink, not the preview sheet", requests[0]!.references?.length === 1 &&
    requests[0]!.references[0]!.bytes.equals(studyBytes("item-lantern.png")) && /#040435/.test(requests[0]!.prompt));
  check("the picture is shown to the model and the user", made.ok && made.images?.length === 1 && made.images[0]!.mediaType === "image/png" && made.images[0]!.width === 512 && made.images[0]!.label === "coin-icon.png");
  check("the result says how to get it into the game and how to match it", made.ok && /upload_asset with file "coin-icon\.png" and type "Decal"/.test(made.display) && /reference "coin-icon\.png"/.test(made.display));
  check("the plan's image allowance is reported", made.ok && /daily image allowance: 4% used/.test(made.display) && (made.data as { file: string }).file === "coin-icon.png");

  const pictures = () => readdirSync(uploads).filter((name) => name.endsWith(".png"));
  const second = await run({ prompt: "a silver coin, cartoon", name: "coin-icon" });
  check("a taken name is not overwritten", second.ok && (second.data as { file: string }).file === "coin-icon-2.png" && pictures().length === 2);

  // ── Pictures are kept and found again ──
  const asked = requests.length;
  const same = { prompt: "A gold coin,  cartoon.", name: "another-name" };
  const icons = createImageTools({ uploadsDir: uploads, iconsOnly: true, connected: () => false, generate: async () => { throw new Error("unexpected generation"); } })[0]!;
  check("the Plan declaration offers individual icons only", icons.parameters.find((p) => p.name === "kind")?.enumValues?.join() === "icon" &&
    !icons.parameters.some((p) => p.name === "shape"));
  check("Plan accepts an omitted kind or icon batch and does not offer to connect for a saved icon",
    !icons.validate?.(same) && !icons.validate?.({ kind: "icon", style: "sticker", images: [same] }) &&
    !icons.connection?.(same) && toolRisk(icons, same) === "read");
  check("an icon can name its reference and destination", ["A golden coin using the style reference", "A bag for the shop UI", "A screenshot button glyph"]
    .every((prompt) => !icons.validate?.({ ...same, prompt })));
  const disallowed: ToolParams[] = [
    { ...same, kind: "picture" }, { ...same, prompt: "A full shop screen mockup" }, { ...same, prompt: "A style reference for the shop" },
    { ...same, prompt: "A HUD for the store" },
    { images: [same, { name: "test", prompt: "other", kind: "picture" }] }, { images: [{ ...same, kind: "invalid" }] },
    { images: [{ ...same, prompt: "An icon sheet of shop items" }] }, { images: [{ ...same, style: "scene" }] },
  ];
  for (const args of disallowed) {
    const result = await icons.execute(args, context("icons")) as ToolResult;
    check("invalid Plan picture request is not a cache hit", !!icons.validate?.(args) && !icons.connection?.(args) && !result.ok && result.code === "permission_denied");
  }
  check("ordinary picture generation stays available", !tool.validate?.({ ...same, kind: "picture", shape: "wide" }));
  check("the same request as before needs no approval", toolRisk(tool, same) === "read" && decideToolPolicy("auto", toolRisk(tool, same)) === "allow");
  const reused = await run(same, "run-later");
  check("it hands back the saved picture without generating", reused.ok && requests.length === asked && (reused.data as { file: string; reused: boolean }).file === "coin-icon.png" &&
    (reused.data as { reused: boolean }).reused && /Reused coin-icon\.png/.test(reused.display) && /none of the image allowance/.test(reused.display) && pictures().length === 2);
  check("the saved picture is shown again", reused.ok && reused.images?.length === 1 && reused.images[0]!.label === "coin-icon.png");
  check("a different prompt, kind or reference is a different picture", toolRisk(tool, { prompt: "a gold coin, cartoon, seen from the side", name: "coin" }) === "irreversible" &&
    toolRisk(tool, { prompt: "a gold coin, cartoon", name: "coin", kind: "picture" }) === "irreversible" && toolRisk(tool, { prompt: "a gold coin, cartoon", name: "coin", reference: "coin-icon-2.png" }) === "irreversible");
  check("another house style is a different picture", toolRisk(tool, { prompt: "a gold coin, cartoon", name: "coin", style: "badge" }) === "irreversible" &&
    toolRisk(tool, { prompt: "a gold coin, cartoon", name: "coin", style: "item" }) === "read");
  check("regenerate asks again and makes a new one", toolRisk(tool, { ...same, regenerate: true }) === "irreversible" &&
    (await run({ ...same, regenerate: true })).ok && requests.length === asked + 1 && pictures().includes("another-name.png"));
  check("the newest picture for a request is the one reused", ((await run(same)).data as { file: string }).file === "another-name.png");

  const library = new ImageLibrary(uploads);
  check("the library lists what was made, newest first, with its prompt", library.list().length === 3 && library.list()[0]!.file === "another-name.png" && library.list().at(-1)!.prompt === "a gold coin, cartoon");
  check("it finds pictures by words in the prompt or the name", library.search("silver", 5).map((entry) => entry.file).join() === "coin-icon-2.png" &&
    library.search("coin icon", 5)[0]!.file.startsWith("coin-icon") && library.search("dragon", 5).length === 0);
  check("requests are compared without case, spacing or a final full stop", requestKey({ prompt: " A Gold  Coin. ", kind: "icon" }) === requestKey({ prompt: "a gold coin", kind: "icon" }));

  const finder = createSavedImageTools({ uploadsDir: uploads })[0]!;
  const find = async (params: ToolParams) => await finder.execute(params) as ToolResult;
  check("find_saved_images is a read that needs no ChatGPT sign-in", finder.name === "find_saved_images" && toolRisk(finder, {}) === "read");
  const listed = await find({ query: "coin" });
  check("it lists saved pictures, numbered, with their prompts", listed.ok && /^\d\. coin-icon\.png/m.test(listed.display) && /a gold coin, cartoon/.test(listed.display) && !listed.images);
  check("a picture not yet uploaded says so, and how uploading works is said once", listed.ok && /Not uploaded yet/.test(listed.display) && listed.display.match(/upload_asset with its file/g)?.length === 1);
  check("plurals and filler words find the same pictures", ((await find({ query: "coins icons" })).data as { files: string[] }).files.includes("coin-icon.png"));
  // What upload_asset records once a file is on Roblox.
  const hash = createHash("sha256").update(readFileSync(join(uploads, "coin-icon.png"))).digest("hex");
  const recordUpload = (moderation?: string) => writeFileSync(join(uploads, ".uploaded.json"), JSON.stringify({
    [`${hash}:Decal:User:1`]: { assetId: "111", imageId: 222, type: "Decal", creator: "User/1", name: "Coin", file: "coin-icon.png", at: 1, moderation },
  }));
  for (const [state, expected] of [[undefined, /approval is unconfirmed/], ["Reviewing", /approval is unconfirmed/], ["Rejected", /Roblox rejected this image/]] as const) {
    recordUpload(state);
    const result = await find({ files: ["coin-icon.png"] });
    check("saved images never recommend an id without confirmed approval", result.ok && expected.test(result.display) && !result.display.includes("rbxassetid:"));
  }
  recordUpload("Approved");
  const uploaded = await find({ query: "gold coin", show: true });
  check("an uploaded picture comes with its image id and no second upload", uploaded.ok && /rbxassetid:\/\/222 \(do not upload again\)/.test(uploaded.display));
  check("show attaches one numbered contact sheet", uploaded.ok && uploaded.images?.length === 1 && uploaded.images[0]!.label === "saved pictures" && /contact sheet attached shows them numbered/.test(uploaded.display));
  const chosen = await find({ files: ["coin-icon.png", "../providers.json"] });
  check("files attaches chosen pictures larger, and only names in the uploads folder", chosen.ok && chosen.images?.length === 1 && chosen.images[0]!.label === "coin-icon.png" && /\.\.\/providers\.json: not in the uploads folder/.test(chosen.display));
  check("a chosen picture comes with its main colours", chosen.ok && /coin-icon\.png: [^\n]*\n  Main colours: #[0-9A-F]{6} \d+%/.test(chosen.display));
  check("a reused picture names its Roblox id too", /already on Roblox: set Image to rbxassetid:\/\/222/.test(((await run({ prompt: "a gold coin, cartoon", name: "x" }, "run-ids")) as { display: string }).display));
  check("nothing matching says so", /None of the 3 saved pictures show "dragon"/.test((await find({ query: "dragon" }) as { display: string }).display));

  // A picture the user deleted drops out, and making it again asks first.
  unlinkSync(join(uploads, "another-name.png"));
  check("a deleted picture is forgotten", library.list().length === 2 && ((await run(same)).data as { file: string }).file === "coin-icon.png");
  check("a reuse that was let through cannot turn into an unapproved generation", await (async () => {
    const gone = { prompt: "a silver coin, cartoon", name: "y" };
    if (toolRisk(tool, gone) !== "read") return false;
    unlinkSync(join(uploads, "coin-icon-2.png"));
    const before2 = requests.length;
    const result = await run(gone);
    return !result.ok && result.code === "saved_image_missing" && requests.length === before2 && toolRisk(tool, gone) === "irreversible";
  })());

  const matched = await run({ prompt: "a blue gem, same style", name: "gem-icon", reference: "coin-icon.png" });
  check("an explicit reference replaces, rather than competes with, the bundled study", matched.ok && requests.at(-1)!.references?.length === 1 &&
    requests.at(-1)!.references![0]!.bytes.equals(readFileSync(join(uploads, "coin-icon.png"))));
  const before = requests.length;
  check("a missing reference stops before anything is generated", (await run({ prompt: "a gem", name: "gem", reference: "nope.png" })).ok === false && requests.length === before);
  writeFileSync(join(uploads, "notes.txt"), "hello");
  const wrong = await run({ prompt: "a gem", name: "gem", reference: "notes.txt" });
  check("a reference that is not a picture is refused", !wrong.ok && /not a PNG or JPEG/.test(wrong.error) && requests.length === before);
  check("a reference cannot leave the folder", (await run({ prompt: "a gem", name: "gem", reference: "../secret.png" })).ok === false && requests.length === before);

  const wide = await run({ prompt: "a night sky menu background", name: "sky", kind: "picture", shape: "wide" });
  check("a wide picture asks for a wide size and its own background", wide.ok && requests.at(-1)!.size === "1536x1024" && requests.at(-1)!.background === "opaque" && requests.at(-1)!.prompt === pictureCard.preview?.text);
  check("full pictures get neither the bundled icon art nor its instructions", !requests.at(-1)!.references && !requests.at(-1)!.prompt.includes("#040435"));

  next = async () => ({ bytes: encodePng(canvas(1024, 1024, { x: 300, y: 300, width: 400, height: 400 }, [255, 255, 255])) });
  const boxed = await run({ prompt: "a sword", name: "sword" });
  check("a solid background is reported, not hidden", boxed.ok && /came back solid/.test(boxed.display) && !/trimmed to its subject/.test(boxed.display));

  next = async () => { throw new ProviderError({ provider: "chatgpt", code: "image_limit_reached", retryable: false, message: "ChatGPT's image allowance for this plan is used up." }); };
  const limited = await run({ prompt: "a shield", name: "shield" });
  check("a used-up allowance is named and not retried", !limited.ok && limited.code === "image_limit_reached" && /Do not try again/.test(limited.error) && !existsSync(join(uploads, "shield.png")));
  next = async () => { throw new ProviderError({ provider: "chatgpt", retryable: false, message: "Your request was rejected by the safety system." }); };
  const refused = await run({ prompt: "a shield", name: "shield" });
  check("any other refusal carries ChatGPT's words", !refused.ok && refused.code === "image_generation" && /rejected by the safety system/.test(refused.error));
  next = async () => ({ bytes: Buffer.from("<html>not a picture</html>") });
  check("an answer that is not a PNG saves nothing", (await run({ prompt: "a shield", name: "shield" })).ok === false && !existsSync(join(uploads, "shield.png")));

  const stop = new AbortController();
  next = async () => { stop.abort(); throw new Error("aborted"); };
  await assert.rejects(async () => { await tool.execute({ prompt: "a shield", name: "shield" }, context("run-1", stop.signal)); });
  passed++;

  next = async () => ({ bytes: encodePng(canvas(64, 64, { x: 8, y: 8, width: 48, height: 48 })) });
  let last: ToolResult = { ok: true, display: "" };
  for (let index = 0; index <= MAX_IMAGES_PER_RUN; index++) last = await run({ prompt: `coin number ${index}`, name: "cap" }, "run-cap");
  check(`one run stops at ${MAX_IMAGES_PER_RUN} pictures`, !last.ok && last.code === "image_cap");
  check("another run is unaffected", (await run({ prompt: "a coin for another run", name: "other" }, "run-other")).ok);

  // ── Several pictures in one call ──
  const set = { images: [{ name: "set-gem", prompt: "a blue gem, cartoon" }, { name: "set-pet", prompt: "a pet egg, cartoon" }, { name: "set-star", prompt: "a star, cartoon" }, { name: "set-bolt", prompt: "a lightning bolt, cartoon" }], reference: "gem-icon.png" };
  check("a set needs one approval, which lists every prompt", toolRisk(tool, set) === "irreversible" && (() => {
    const setCard = approvalSummary(tool, set);
    return /Generate 4 icons/.test(setCard.title) && /set-gem\.png, set-pet\.png, set-star\.png, set-bolt\.png/.test(setCard.detail ?? "") && /gem-icon\.png/.test(setCard.detail ?? "") &&
      (setCard.preview?.text.match(/transparent background/g)?.length ?? 0) === 4;
  })());
  check("a set is checked entry by entry", /images\[1\]: prompt/.test(tool.validate!({ images: [{ name: "a", prompt: "a coin" }, { name: "b", prompt: "" }] }) ?? "") &&
    /twice/.test(tool.validate!({ images: [{ name: "a", prompt: "a coin" }, { name: "a", prompt: "a gem" }] }) ?? "") &&
    /not both/.test(tool.validate!({ prompt: "a coin", name: "a", images: [{ name: "b", prompt: "a gem" }] }) ?? "") &&
    /at most 8/.test(tool.validate!({ images: Array.from({ length: 9 }, (_, index) => ({ name: `n${index}`, prompt: "a coin" })) }) ?? "") &&
    tool.validate!(set) === null);
  let inFlight = 0, most = 0;
  next = async () => {
    inFlight++; most = Math.max(most, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 20));
    inFlight--;
    return { bytes: encodePng(canvas(64, 64, { x: 8, y: 8, width: 48, height: 48 })), limit: { usedPercent: 9, resetsAt: Date.now() + 3_600_000 } };
  };
  const sentBefore = requests.length;
  const batch = await run(set, "run-set");
  const rows = batch.ok ? (batch.data as { results: Array<{ name: string; ok: boolean; file?: string }> }).results : [];
  check("a set makes every picture, three at a time, each with the reference", batch.ok && requests.length === sentBefore + 4 && most === 3 &&
    requests.slice(sentBefore).every((request) => request.references?.[0]?.name === "gem-icon.png"));
  check("its pictures come back in order, saved and attached", batch.ok && rows.map((row) => row.file).join() === "set-gem.png,set-pet.png,set-star.png,set-bolt.png" &&
    batch.images?.map((image) => image.label).join() === "set-gem.png,set-pet.png,set-star.png,set-bolt.png" && pictures().includes("set-bolt.png") &&
    /4 of 4 pictures ready \(4 generated, 0 reused\)/.test(batch.display) && /9% used/.test(batch.display));
  check("the same set again is a read that generates nothing", toolRisk(tool, set) === "read" && await (async () => {
    const sent = requests.length;
    const again = await run(set, "run-set-2");
    return again.ok && requests.length === sent && /4 reused/.test(again.display);
  })());
  const mixed = { images: [{ name: "set-gem", prompt: "a blue gem, cartoon" }, { name: "set-moon", prompt: "a moon, cartoon" }], reference: "gem-icon.png" };
  check("one new picture in a set asks, and only the new one is generated", toolRisk(tool, mixed) === "irreversible" && /Generate 1 icon /.test(approvalSummary(tool, mixed).title) && await (async () => {
    const sent = requests.length;
    const result = await run(mixed, "run-mixed");
    return result.ok && requests.length === sent + 1 && /1 generated, 1 reused/.test(result.display);
  })());
  let calls = 0;
  next = async () => {
    if (++calls === 2) throw new ProviderError({ provider: "chatgpt", code: "image_limit_reached", retryable: false, message: "ChatGPT's image allowance for this plan is used up." });
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { bytes: encodePng(canvas(64, 64, { x: 8, y: 8, width: 48, height: 48 })) };
  };
  const capped = await run({ images: Array.from({ length: 6 }, (_, index) => ({ name: `late-${index}`, prompt: `a late icon number ${index}` })) }, "run-late");
  const cappedRows = capped.ok ? (capped.data as { results: Array<{ ok: boolean; code?: string }> }).results : [];
  check("a used-up allowance stops what has not started, and the rest are reported", capped.ok && calls === 3 && cappedRows.filter((row) => row.ok).length === 2 &&
    cappedRows.filter((row) => !row.ok).every((row) => row.code === "image_limit_reached") && /2 of 6 pictures ready/.test(capped.display) && /Not tried/.test(capped.display));

  // ── Pictures the index does not know ──
  writeFileSync(join(uploads, "sim-coin.png"), encodePng(canvas(30, 20, { x: 2, y: 2, width: 10, height: 10 })));
  const older = await find({ query: "sim coin", show: true });
  check("an older picture with no index entry is found by its name", older.ok && /sim-coin\.png  \(30x20, made just now\)/.test(older.display) && /no prompt recorded/.test(older.display) &&
    (older.data as { files: string[] }).files.includes("sim-coin.png") && older.images?.length === 1);
  const ranked = ((await find({ query: "coin" })).data as { files: string[] }).files;
  check("a file named for the subject ranks above one whose prompt only mentions it, in one list", ranked.indexOf("sim-coin.png") >= 0 && ranked.indexOf("sim-coin.png") <= 1);
  for (let index = 0; index < 18; index++) writeFileSync(join(uploads, `bulk-${index}.png`), encodePng(canvas(8, 8, { x: 1, y: 1, width: 4, height: 4 })));
  const firstPage = await find({ show: true });
  const secondPage = await find({ offset: 16 });
  check("a long list comes in pages of 16, with the next offset named", firstPage.ok && (firstPage.data as { files: string[] }).files.length === 16 && /pass offset 16 for the next ones/.test(firstPage.display) &&
    firstPage.images![0]!.width === 512 && firstPage.images![0]!.height === 512);
  check("the next page starts where the first ended, numbered on", secondPage.ok && /^17\. /m.test(secondPage.display) &&
    !(secondPage.data as { files: string[] }).files.some((file) => (firstPage.data as { files: string[] }).files.includes(file)));
  check("it is never reused by generate_image", toolRisk(tool, { prompt: "sim coin", name: "sim-coin" }) === "irreversible");
  check("an empty folder says there is nothing at all", /No pictures have been generated yet/.test((await createSavedImageTools({ uploadsDir: join(dir, "empty") })[0]!.execute({}) as { display: string }).display));

  for (const [style, file] of [["sticker", "sticker-turn.png"], ["badge", "badge-comet.png"]] as const) {
    const result = await run({ style, images: [{ name: `trail-${style}`, prompt: "a trail marker with two peaks" }] }, "vector-studies");
    const reference = requests.at(-1)!.references?.[0];
    check(`a ${style} batch without a reference sends its own decodable PNG study`, result.ok && reference?.name === file &&
      reference.bytes.equals(studyBytes(file)) && decodePng(reference.bytes)?.width === 256);
  }
  const old = { prompt: "a glossy clover", kind: "icon" as const, style: "item", file: "sim-coin.png", bytes: readFileSync(join(uploads, "sim-coin.png")).length, at: 1 };
  library.add(old);
  const legacyHit = await find({ query: "clover" });
  check("pre-vector icons remain searchable without satisfying a new vector generation", legacyHit.ok && legacyHit.display.includes(old.file) &&
    toolRisk(tool, { prompt: old.prompt, name: "clover" }) === "irreversible");

  const media = new MediaStore(dir);
  const sketchBytes = studyBytes("sticker-turn.png");
  const attachment = await media.stage({ name: "pencil-sketch.png", mediaType: "image/png", data: sketchBytes.toString("base64") });
  assert(await media.claim("potions", attachment));
  const shotBytes = Buffer.from(jpeg.encode(canvas(16, 10, undefined, [35, 94, 120])).data);
  const shot = (await media.save("potions", [{ mediaType: "image/jpeg", label: "Potion shop in Studio", data: shotBytes.toString("base64") }]))[0]!;
  const records: PersistedThreadEvent[] = [
    { kind: "user", runId: "r", text: "Use this sketch", timestamp: 1, attachments: [attachment] },
    { kind: "agent", event: { type: "tool_end", runId: "r", sessionId: "s", sequence: 1, timestamp: 2, toolCallId: "c", turn: 1, ordinal: 1, name: "screenshot", params: {}, ok: true, durationMs: 10, preview: "", result: { ok: true, display: "Screenshot", media: [shot] } } },
  ];
  const chat = chatPictures("potions", () => records, media);
  const catalog = await createSavedImageTools({ uploadsDir: uploads, chat })[0]!.execute({ scope: "chat", query: "screenshot", show: true }) as ToolResult;
  check("chat discovery pairs a Studio screenshot's source with its actual pixels", catalog.ok && catalog.display.includes(`chat:${shot.id}`) && catalog.images?.[0]?.data === shotBytes.toString("base64"));
  const board = [
    { source: `chat:${attachment.id}`, use: "neck shape only" },
    { source: "coin-icon.png", use: "glass highlight" },
    { source: `chat:${shot.id}`, use: "palette of the stockroom" },
    { source: "study:item", use: "outline weight" },
    { source: "study:badge", use: "gold rim on the label" },
  ];
  const params = { references: board, images: [{ name: "orchard-mix", prompt: "a pear potion" }, { name: "berry-mix", prompt: "a blueberry potion" }] };
  const used: ImageRequest[] = [];
  let connected = false;
  const directed = createImageTools({ uploadsDir: uploads, chat, connected: () => connected, generate: async (req) => { used.push(req); return { bytes: sketchBytes }; } })[0]!;
  for (const card of [directed.connection!(params)!.summary, approvalSummary(directed, params)]) {
    check("both connection and approval identify the sources by name and intended use", card.detail?.includes("pencil-sketch.png") && card.detail.includes("Potion shop in Studio") && card.detail.includes("glass highlight"));
  }
  connected = true;
  assert.equal(directed.validate!(params), null);
  assert((await directed.execute(params) as ToolResult).ok);
  const expected = [sketchBytes, readFileSync(join(uploads, "coin-icon.png")), shotBytes, studyBytes("item-lantern.png"), studyBytes("badge-comet.png")];
  check("both outputs send five distinct ordered inputs with matching directions, not an extra house study", used.length === 2 && used.every((req) =>
    req.references?.length === 5 && req.references.every((image, n) => image.bytes.equals(expected[n]!) && req.prompt.includes(`Image ${n + 1}: ${board[n]!.use}`))));
  check("reference order and directions matter to reuse", toolRisk(directed, { ...params, references: [...board].reverse() }) === "irreversible" &&
    toolRisk(directed, { ...params, references: board.map((r, n) => n ? r : { ...r, use: "colour only" }) }) === "irreversible" && toolRisk(directed, params) === "read");
  const foreignChat = createImageTools({ uploadsDir: uploads, chat: chatPictures("elsewhere", () => [], media), generate: async () => { throw Error("should not reach provider"); } })[0]!;
  check("an existing generated match does not grant another chat access to those sources", !!foreignChat.validate!(params) && toolRisk(foreignChat, params) === "irreversible" && !(await foreignChat.execute(params) as ToolResult).ok);
  writeFileSync(join(uploads, "coin-icon.png"), sketchBytes);
  const changed = await directed.execute(params) as ToolResult;
  check("a reference replaced after read-only reuse was promised cannot spend or send different pixels", !changed.ok && used.length === 2 && toolRisk(directed, params) === "irreversible");
  for (const refs of [[...board, { source: "extra.png", use: "extra" }], [{ source: "../outside.png", use: "shape" }], [{ source: "study:unknown", use: "test" }], [board[1]!, board[1]!]]) {
    check("invalid boards are refused before generating", !!directed.validate!({ ...params, references: refs }) && !(await directed.execute({ ...params, references: refs }) as ToolResult).ok && used.length === 2);
  }
  records.splice(0, 1);
  check("removing the attachment's turn also removes its source, despite the bytes remaining on disk", !!directed.validate!(params) && await chat.read(attachment.id) === undefined);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// ── Pictures on any provider: the sign-in a call waits for, and where the request goes ──
{
  const routeDir = mkdtempSync(join(tmpdir(), "wright-images-route-"));
  try {
    let connected = false;
    let generated = 0;
    const picture = encodePng(canvas(64, 64, { x: 8, y: 8, width: 48, height: 48 }));
    const offline = createImageTools({ uploadsDir: join(routeDir, "uploads"), connected: () => connected, generate: async () => { generated++; return { bytes: picture }; } })[0]!;
    const one = { prompt: "a gold coin, cartoon", name: "coin-icon" };
    const need = offline.connection!(one);
    check("with no ChatGPT sign-in a picture asks for one, showing the prompt it would send", need?.service === "chatgpt" && need.summary.title === "Connect ChatGPT to generate an icon" &&
      /coin-icon\.png/.test(need.summary.detail ?? "") && need.summary.preview?.text === imagePrompt(one) && /chose not to connect/.test(need.declined));
    const several = offline.connection!({ images: [{ name: "gem", prompt: "a blue gem" }, { name: "pet", prompt: "a cute egg" }] });
    check("a set asks once, for all of them", /generate 2 icons$/.test(several?.summary.title ?? "") && /gem\.png, pet\.png/.test(several?.summary.detail ?? ""));
    check("a full picture is named as one", /generate a picture$/.test(offline.connection!({ prompt: "a night sky", name: "sky", kind: "picture" })?.summary.title ?? ""));
    connected = true;
    check("with a sign-in nothing is asked", offline.connection!(one) === null);
    const context = { signal: new AbortController().signal, sessionId: "s", runId: "r", turn: 1, toolCallId: "c", ordinal: 0 } as ToolExecutionContext;
    check("and the picture is made", ((await offline.execute(one, context)) as ToolResult).ok && generated === 1);
    connected = false;
    check("a picture made before is handed back without a sign-in", offline.connection!(one) === null && toolRisk(offline, one) === "read" &&
      ((await offline.execute(one, context)) as ToolResult).ok && generated === 1);
    check("making it again needs one", offline.connection!({ ...one, regenerate: true })?.service === "chatgpt");
    check("in a set, only the new pictures are counted",
      /generate an icon$/.test(offline.connection!({ images: [{ name: "coin-icon", prompt: "a gold coin, cartoon" }, { name: "gem", prompt: "a blue gem" }] })?.summary.title ?? ""));

    const made: string[] = [];
    const maker = (label: string): ImageMaker => ({ canGenerateImages: () => true, generateImage: async () => { made.push(label); return { bytes: picture }; } });
    const request: ImageRequest = { prompt: "a coin", size: "1024x1024", background: "transparent" };
    const signal = new AbortController().signal;

    const onChatGpt = new ImageRoute({ active: maker("chat"), activeIsChatGpt: true, connectable: true, make: () => maker("side") });
    onChatGpt.setSession("{}");
    await onChatGpt.generate(request, signal);
    check("on ChatGPT the chat's own sign-in makes the picture, and nothing else holds it", onChatGpt.native && onChatGpt.ready() && made.join() === "chat" && !onChatGpt.connectable);

    let side: ImageMaker | null = maker("side");
    const elsewhere = new ImageRoute({ active: {}, activeIsChatGpt: false, connectable: true, make: () => side });
    check("on another provider nothing can be made until a sign-in arrives, and the user can be asked for it", !elsewhere.native && !elsewhere.ready() && elsewhere.connectable);
    const refused = await elsewhere.generate(request, signal).catch((error: unknown) => error);
    check("a picture asked for without one is refused", refused instanceof ProviderError && refused.code === "images_unavailable");
    elsewhere.setSession("{}");
    made.length = 0;
    await elsewhere.generate(request, signal);
    check("the sign-in handed over makes the picture", elsewhere.ready() && made.join() === "side");
    elsewhere.setSession(null);
    check("taking the sign-in away ends that", !elsewhere.ready());
    side = { canGenerateImages: () => true, generateImage: async () => { throw new ProviderError({ provider: "chatgpt", code: "oauth_expired", retryable: false, message: "The ChatGPT sign-in expired." }); } };
    elsewhere.setSession("{}");
    const expired = await elsewhere.generate(request, signal).catch((error: unknown) => error);
    check("a sign-in that can no longer be renewed is dropped, so the next picture asks to connect again", expired instanceof ProviderError && expired.code === "oauth_expired" && !elsewhere.ready());
    check("a headless run cannot ask for a sign-in", !new ImageRoute({ active: {}, activeIsChatGpt: false, connectable: false }).connectable);

    // The sign-in as the desktop shell sends it.
    const real = new ImageRoute({ active: {}, activeIsChatGpt: false, connectable: true });
    real.setSession(JSON.stringify({ accessToken: "oauth-access-token", accountId: "chatgpt-account" }));
    check("a saved ChatGPT sign-in can make pictures", real.ready());
    real.setSession("not a sign-in");
    check("something that is not a sign-in cannot", !real.ready());
    real.setSession(JSON.stringify({ accessToken: "token", accountId: "account", flow: "direct", clientId: "client", subject: "account", scope: "chatgpt.tokens.use.direct" }));
    check("nor can a direct API session", !real.ready());
  } finally {
    rmSync(routeDir, { recursive: true, force: true });
  }
}

// ── The ChatGPT adapter's request ──
{
  const realFetch = globalThis.fetch;
  const seen: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
  const answers: Response[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    seen.push({ url: input instanceof Request ? input.url : String(input), headers: new Headers(init.headers), body: typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {} });
    const answer = answers.shift();
    if (!answer) throw new Error("No stand-in answer queued.");
    return answer;
  }) as typeof fetch;
  try {
    const picture = encodePng(canvas(8, 8, { x: 2, y: 2, width: 4, height: 4 }));
    const limits = { "content-type": "application/json", "x-codex-active-limit": "imagegen_premium", "x-codex-primary-used-percent": "7",
      "x-codex-primary-window-minutes": "1440", "x-codex-primary-reset-after-seconds": "3600" };
    const adapter = new ChatGptOAuthAdapter({ apiKey: "", displayName: "ChatGPT", baseUrl: "https://chatgpt.com/backend-api/codex", oauthSession: { accessToken: "oauth-access-token", accountId: "chatgpt-account" } });
    check("a ChatGPT subscription can make pictures", adapter.canGenerateImages());
    check("a direct API session cannot", !new ChatGptOAuthAdapter({ apiKey: "", displayName: "ChatGPT", baseUrl: "https://api.openai.com/v1",
      oauthSession: { accessToken: "token", accountId: "account", flow: "direct", clientId: "client", scope: "chatgpt.tokens.use.direct" } as never }).canGenerateImages());

    answers.push(new Response(JSON.stringify({ created: 1, data: [{ b64_json: picture.toString("base64") }] }), { status: 200, headers: limits }));
    const made = await adapter.generateImage({ prompt: "a coin", size: "1024x1024", background: "transparent" }, new AbortController().signal);
    const sent = seen.at(-1)!;
    check("the picture comes from the Codex image route", sent.url === "https://chatgpt.com/backend-api/codex/images/generations");
    check("the request carries the account's sign-in", sent.headers.get("Authorization") === "Bearer oauth-access-token" && sent.headers.get("chatgpt-account-id") === "chatgpt-account");
    check("the request asks the image model for a transparent picture", sent.body.model === "gpt-image-2" && sent.body.prompt === "a coin" && sent.body.size === "1024x1024" && sent.body.background === "transparent");
    check("the bytes and the image allowance come back", made.bytes.equals(picture) && made.limit?.usedPercent === 7 && typeof made.limit.resetsAt === "number");

    answers.push(new Response(JSON.stringify({ created: 1, data: [{ b64_json: picture.toString("base64") }] }), { status: 200, headers: { "content-type": "application/json" } }));
    const jpegBytes = Buffer.from(jpeg.encode(canvas(8, 8, undefined, [44, 55, 66])).data);
    await adapter.generateImage({ prompt: "a gem", size: "1024x1024", background: "opaque", references: [{ name: "coin.png", mediaType: "image/png", bytes: picture }, { name: "room.jpg", mediaType: "image/jpeg", bytes: jpegBytes }] }, new AbortController().signal);
    const edit = seen.at(-1)!;
    check("the transport sends both images in order to the edit route", edit.url === "https://chatgpt.com/backend-api/codex/images/edits" && edit.body.background === undefined &&
      JSON.stringify(edit.body.images) === JSON.stringify([{ image_url: `data:image/png;base64,${picture.toString("base64")}` }, { image_url: `data:image/jpeg;base64,${jpegBytes.toString("base64")}` }]));

    answers.push(new Response(JSON.stringify({ error: { message: "You've hit your image limit." } }), { status: 429, headers: limits }));
    const limited = await adapter.generateImage({ prompt: "a coin", size: "1024x1024", background: "transparent" }, new AbortController().signal).catch((error: unknown) => error);
    check("a used-up image allowance has its own code and is not retried", limited instanceof ProviderError && limited.code === "image_limit_reached" && !limited.retryable && /image allowance/.test(limited.message) && /hit your image limit/.test(limited.message));

    answers.push(new Response(JSON.stringify({ error: { message: "Your request was rejected by the safety system.", code: "moderation_blocked" } }), { status: 400, headers: { "content-type": "application/json" } }));
    const blocked = await adapter.generateImage({ prompt: "a coin", size: "1024x1024", background: "transparent" }, new AbortController().signal).catch((error: unknown) => error);
    check("a refusal carries ChatGPT's message", blocked instanceof ProviderError && blocked.code === "moderation_blocked" && /safety system/.test(blocked.message));

    answers.push(new Response(JSON.stringify({ created: 1, data: [] }), { status: 200, headers: { "content-type": "application/json" } }));
    const empty = await adapter.generateImage({ prompt: "a coin", size: "1024x1024", background: "transparent" }, new AbortController().signal).catch((error: unknown) => error);
    check("an answer with no picture is an error", empty instanceof ProviderError && empty.code === "image_missing");

    // A chat on another provider: the saved sign-in goes to the same route.
    const route = new ImageRoute({ active: {}, activeIsChatGpt: false, connectable: true });
    route.setSession(JSON.stringify({ accessToken: "side-access-token", accountId: "side-account" }));
    answers.push(new Response(JSON.stringify({ created: 1, data: [{ b64_json: picture.toString("base64") }] }), { status: 200, headers: limits }));
    const viaRoute = await route.generate({ prompt: "a coin", size: "1024x1024", background: "transparent" }, new AbortController().signal);
    check("on another provider the saved sign-in makes the picture on the Codex image route", viaRoute.bytes.equals(picture) &&
      seen.at(-1)!.url === "https://chatgpt.com/backend-api/codex/images/generations" && seen.at(-1)!.headers.get("Authorization") === "Bearer side-access-token" &&
      seen.at(-1)!.headers.get("chatgpt-account-id") === "side-account");
  } finally {
    globalThis.fetch = realFetch;
  }
}

{
  const both: ImageSelection = { preference: "auto", nanoReady: true, gptReady: true };
  const card = { name: "poster", prompt: "An arctic outpost at night", kind: "picture" };
  const png = encodePng(canvas(16, 16));
  const dir = mkdtempSync(join(tmpdir(), "wright-routing-"));
  const sent: string[] = [];
  const makeTool = (selection: ImageSelection) => createImageTools({ selection, uploadsDir: dir,
    generate: async (_request, _signal, p) => { sent.push(p); return { bytes: png }; } })[0]!;
  try {
    const auto = makeTool(both);
    const batch = { kind: "picture", images: [card, { name: "map", prompt: "An exactly lettered transit map", provider: "chatgpt" }] };
    const summary = approvalSummary(auto, batch);
    check("one approval names the two plans and maps each image to its plan", /ChatGPT/.test(summary.title) && /Nano Banana/.test(summary.title) &&
      /poster.png - Nano Banana/.test(summary.preview?.text ?? "") && /map.png - ChatGPT/.test(summary.preview?.text ?? ""));
    const results = await auto.execute(batch) as ToolResult;
    check("auto honors the model's per-image choice in the same batch", results.ok && sent.sort().join() === "antigravity,chatgpt");
    const gpt = makeTool({ ...both, preference: "chatgpt" });
    check("a pinned provider wins and does not reuse another provider's image", toolRisk(gpt, card) === "irreversible" &&
      (await gpt.execute({ ...card, provider: "antigravity" }) as ToolResult).ok && sent.at(-1) === "chatgpt" && toolRisk(gpt, card) === "read");
    check("auto observes availability and the three reference limit before approval",
      pickImageProvider({ provider: "antigravity", references: [1, 2, 3, 4] }, both) === "chatgpt" &&
      pickImageProvider({ provider: "chatgpt" }, { ...both, gptReady: false }) === "antigravity" &&
      pickImageProvider(card, { ...both, nanoReady: false }) === "chatgpt");
    const unavailable = makeTool({ ...both, preference: "antigravity", nanoReady: false });
    check("a disconnected pin reports setup, never spends on the other plan, and keeps cached work",
      !!unavailable.validate?.({ ...card, regenerate: true }) && toolRisk(unavailable, card) === "read" && unavailable.connection?.(card) === null);
    const partial = { ...batch, images: [card, { name: "sign", prompt: "An illustrated sign", provider: "chatgpt" }] };
    check("a mixed approval does not authorize regenerating a cached Nano Banana image", toolRisk(auto, partial) === "irreversible" &&
      !approvalSummary(auto, partial).title.includes("Nano Banana"));
    unlinkSync(join(dir, "poster.png"));
    const before = sent.length;
    const partialResult = await auto.execute(partial) as ToolResult;
    check("losing that file while waiting only generates the approved GPT image", partialResult.ok && sent.slice(before).join() === "chatgpt" &&
      /no longer in the uploads folder/.test(partialResult.display));
  } finally { rmSync(dir, { recursive: true, force: true }); }

  const peer = fileURLToPath(new URL("./fakePictureCli.mjs", import.meta.url));
  const reference = jpeg.encode(canvas(24, 16)).data;
  const request: ImageRequest = { prompt: "A quiet arctic outpost", size: "1536x1024", background: "opaque",
    references: [{ name: "style.jpg", bytes: reference, mediaType: "image/jpeg" }] };
  const run = (...args: string[]) => generateAntigravityImage({ program: process.execPath, args: [peer, ...args] }, request, new AbortController().signal);
  const result = await run();
  check("real gate, isolated ACP peer and JPEG artifact produce a decodable PNG", decodePng(result.bytes)?.width === 24);
  await assert.rejects(run("no-artifact"), /did not confirm/);
  await assert.rejects(run("quota"), (e: unknown) => e instanceof ProviderError && e.code === "image_limit_reached");
  check("neither a claimed path nor a quota error counts as a picture", true);
}

console.log(`images.smoke: ${passed} passed`);
