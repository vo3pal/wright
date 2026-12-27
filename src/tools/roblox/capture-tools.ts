import { setTimeout as delay } from "node:timers/promises";
import jpeg from "jpeg-js";
import type { Tool, ToolExecutionContext, ToolResult } from "../../agent/types.js";
import type { CommandResult } from "../../bridge/protocol.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import { commandMetadata, studioTargetBlocked } from "./helpers.js";
import type { StudioWindow, StudioWindowState } from "./studioWindow.js";
import { zFightingNote } from "./zFighting.js";

/** Long side of a screenshot sent to the model, in pixels. */
export const SCREENSHOT_MAX_SIDE = 1280;
/** Raw bytes pulled per message; a multiple of 3 so base64 pieces join cleanly. */
const CHUNK_BYTES = 384 * 1024;
const JPEG_QUALITY = 82;
/** The edit window reconnects about a second after a playtest takes the bridge. */
const EDIT_WINDOW_WAIT_MS = 8_000;
/** A window just put back on screen needs a moment before its scene is drawn again. */
const REVEAL_SETTLE_MS = 150;

/**
 * The size of the picture the model last saw. Input coordinates and UI bounds
 * are expressed in that picture's pixels, so the tools that use them pass it
 * to Studio, which scales to the real viewport.
 */
export interface ViewState {
  imageWidth?: number;
  imageHeight?: number;
}

export function viewParams(view: ViewState): Record<string, unknown> {
  return {
    maxSide: SCREENSHOT_MAX_SIDE,
    ...(view.imageWidth && view.imageHeight ? { imageWidth: view.imageWidth, imageHeight: view.imageHeight } : {}),
  };
}

interface CaptureInfo {
  captureId: string;
  width: number;
  height: number;
  nativeWidth: number;
  nativeHeight: number;
  bytes: number;
  lookAt?: string;
  orientation?: { yaw: number; pitch: number; roll: number };
}

function captureInfo(data: unknown): CaptureInfo | null {
  const info = data as Partial<CaptureInfo> | undefined;
  if (!info || typeof info.captureId !== "string") return null;
  const { width, height, bytes } = info;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width! < 1 || height! < 1 || bytes !== width! * height! * 4) return null;
  // A capture this large means Studio could not scale it down; refuse rather than pull tens of megabytes.
  if (width! > 4096 || height! > 4096) return null;
  return info as CaptureInfo;
}

type Send = (command: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<CommandResult>;

/** Pull a held capture's RGBA pixels from Studio, piece by piece. */
async function pullPixels(send: Send, info: CaptureInfo): Promise<Buffer | string> {
  const pixels = Buffer.alloc(info.bytes);
  let offset = 0;
  try {
    while (offset < info.bytes) {
      const r = await send("capture_chunk", { captureId: info.captureId, offset, length: CHUNK_BYTES });
      if (!r.success) return r.error ?? "Studio stopped sending the screenshot.";
      const chunk = r.data as { offset?: number; length?: number; data?: string } | undefined;
      const piece = typeof chunk?.data === "string" ? Buffer.from(chunk.data, "base64") : null;
      if (!piece || chunk?.offset !== offset || piece.length === 0 || piece.length !== chunk.length || offset + piece.length > info.bytes) {
        return "Studio sent a damaged piece of the screenshot.";
      }
      piece.copy(pixels, offset);
      offset += piece.length;
    }
    return pixels;
  } finally {
    // Studio frees a capture after 90 seconds anyway; this is a courtesy.
    void send("capture_release", { captureId: info.captureId }).catch(() => undefined);
  }
}

export function encodeJpeg(pixels: Buffer, width: number, height: number): Buffer {
  return jpeg.encode({ data: pixels, width, height }, JPEG_QUALITY).data;
}

/**
 * True when nearly every pixel is one colour: a frame with no scene in it.
 * That is what a minimised Studio hands back (UI over a flat background), and
 * what a camera inside a wall or facing empty space looks like.
 */
export function looksUndrawn(pixels: Buffer): boolean {
  const counts = new Map<number, number>();
  let sampled = 0;
  let most = 0;
  // Every 17th pixel, so the samples do not line up in columns.
  for (let at = 0; at + 2 < pixels.length; at += 68) {
    const colour = ((pixels[at]! >> 2) << 12) | ((pixels[at + 1]! >> 2) << 6) | (pixels[at + 2]! >> 2);
    const count = (counts.get(colour) ?? 0) + 1;
    counts.set(colour, count);
    if (count > most) most = count;
    sampled++;
  }
  return sampled > 0 && most / sampled >= UNDRAWN_SHARE;
}
const UNDRAWN_SHARE = 0.9;

export interface CaptureToolOptions {
  /** Lets the screenshot tool see, and briefly undo, a minimised Studio window. */
  studioWindow?: StudioWindow;
}

interface Shot {
  info: CaptureInfo;
  pixels: Buffer;
  last: CommandResult;
  /** "edit", or during a playtest whether a player's screen ("play") or the server's view ("run") was taken. */
  shown: "edit" | "play" | "run";
  note: string;
  /** The game's UI was taken off screen for this picture. */
  uiHidden: boolean;
  /** Width of the viewport the picture was taken of, when Studio said. */
  viewportWidth: number;
}
const viewportWidthOf = (data: unknown): number => {
  const width = (data as { viewportWidth?: unknown } | undefined)?.viewportWidth;
  return typeof width === "number" && width > 0 ? width : 0;
};
/**
 * A Studio behind other windows sometimes hands back a picture far smaller
 * than its viewport (428x240 for 1068x600 in Studio 0.748), with the scene in
 * it but too coarse to judge UI. The next capture is usually full size.
 */
const isSmall = (shot: Shot): boolean => shot.viewportWidth > 0 && shot.info.nativeWidth < shot.viewportWidth * SMALL_SHARE;
const SMALL_SHARE = 0.6;
const SMALL_RETAKES = 2;
const SMALL_RETAKE_WAIT_MS = 150;
const uiWasHidden = (data: unknown): boolean => (data as { uiHidden?: unknown } | undefined)?.uiHidden === true;
type Failure = Extract<ToolResult, { ok: false }>;

export function createCaptureTools(bridge: StudioTarget, view: ViewState, options: CaptureToolOptions = {}): Tool[] {
  const studioWindow = options.studioWindow;
  const operationId = (context: ToolExecutionContext | undefined, step: string) =>
    context ? `${context.sessionId}:${context.runId}:${context.toolCallId}:${step}` : undefined;

  const screenshot: Tool = {
    name: "screenshot",
    risk: "read",
    description:
      "Take a picture of what Studio is showing and look at it. In edit mode this is the 3D viewport with any StarterGui UI; " +
      "during a playtest it is the player's screen (play mode) or the running scene (run mode). " +
      "Use it to check visual work: layout, colours, lighting, whether something is where it should be, what a player actually sees. " +
      "Prefer property reads for exact values; a screenshot is for how things look. Studio can be behind other windows. " +
      "Coordinates you pass to send_input, and the positions ui_snapshot reports, are pixels in the most recent screenshot.",
    parameters: [
      {
        name: "lookAt",
        description: "Edit mode only. Path of a part, model or folder of parts to frame before the picture. The camera is put back afterwards.",
        required: false,
        type: "string",
      },
      {
        name: "orientation",
        type: "object",
        required: false,
        description: "Edit camera angles in degrees (omitted axes default to 0). With lookAt, orbit the target: yaw 0 front, 90 right, 180 back, -90 left; pitch 90 directly above, -90 below. Without lookAt, turn in place: yaw 0 faces world -Z, 90 faces +X, positive pitch looks up. Roll tilts the camera. Restored after capture.",
        schema: { type: "object", properties: {
          yaw: { type: "number" }, pitch: { type: "number", minimum: -90, maximum: 90 }, roll: { type: "number" },
        }, additionalProperties: false },
      },
      {
        name: "hideUi",
        description: "Leave the game's own UI out of the picture: the StarterGui preview in edit mode, the player's ScreenGuis in a playtest. " +
          "It is put back straight afterwards. Defaults to true with lookAt, so UI never covers the object you framed, and false otherwise. " +
          "Pass false to see the object with the UI over it; pass true to see the scene alone. Leave it off when the UI is what you are checking.",
        required: false,
        type: "boolean",
      },
    ],
    example: '{ "lookAt": "Workspace.Lobby", "orientation": { "yaw": 45, "pitch": 30 } }',
    validate: ({ orientation }) => {
      if (orientation === undefined) return null;
      if (!orientation || typeof orientation !== "object" || !Object.keys(orientation).length ||
          Object.entries(orientation).some(([axis, value]) => !["yaw", "pitch", "roll"].includes(axis) ||
            typeof value !== "number" || !Number.isFinite(value) || (axis === "pitch" && Math.abs(value) > 90))) {
        return "Use orientation with numeric yaw, pitch (-90 to 90) or roll in degrees, e.g. {\"pitch\":90} for a top view with lookAt.";
      }
      return null;
    },
    execute: async (p, context): Promise<ToolResult> => {
      const signal = context?.signal;
      const lookAt = typeof p.lookAt === "string" && p.lookAt.trim() ? p.lookAt.trim() : undefined;
      const hideUi = typeof p.hideUi === "boolean" ? p.hideUi : lookAt !== undefined;

      const capture = async (attempt: string): Promise<Shot | Failure> => {
        const mode = bridge.studioMode;
        // Studio remembers a finished operation by its id, so every piece needs its own.
        const step = (command: string, params: Record<string, unknown>) =>
          operationId(context, (typeof params.offset === "number" ? `${command}:${params.offset}` : command) + attempt);
        const primary: Send = (command, params, timeoutMs) =>
          bridge.dispatch(command, params, { signal, timeoutMs, operationId: step(command, params) });

        if (mode === "edit") {
          const last = await primary("capture_screenshot", {
            maxSide: SCREENSHOT_MAX_SIDE, ...(lookAt ? { lookAt } : {}), ...(hideUi ? { hideUi: true } : {}),
            ...(p.orientation ? { orientation: p.orientation } : {}),
          }, 30_000);
          if (!last.success) return { ok: false, code: last.code ?? "screenshot_failed", error: last.error ?? "Studio could not take a screenshot.", operation: commandMetadata(last) };
          const info = captureInfo(last.data);
          if (!info) return { ok: false, code: "screenshot_failed", error: "Studio returned a screenshot Wright could not use." };
          const pixels = await pullPixels(primary, info);
          if (typeof pixels === "string") return { ok: false, code: "screenshot_failed", error: pixels };
          return { info, pixels, last, shown: "edit", note: "", uiHidden: uiWasHidden(last.data), viewportWidth: viewportWidthOf(last.data) };
        }
        if (mode !== "play" && mode !== "run") return studioTargetBlocked(bridge, "take a screenshot");
        if (p.orientation) return { ok: false, code: "wrong_mode", error: "orientation is for edit mode. Omit it to see the running game's own camera." };

        // The running game takes the picture; the edit window reads it. The
        // bridge's mode cannot tell a play server from Run mode, so ask for
        // the player's screen and fall back to the server's view when the
        // playtest has no player.
        let begun = await primary("capture_begin", { target: "client", ...(hideUi ? { hideUi: true } : {}) }, 40_000);
        const player = begun.success;
        if (!begun.success && begun.code === "no_client") begun = await primary("capture_begin", { target: "server", ...(hideUi ? { hideUi: true } : {}) }, 30_000);
        if (!begun.success) return { ok: false, code: begun.code ?? "screenshot_failed", error: begun.error ?? "Studio could not take a screenshot.", operation: commandMetadata(begun) };
        const contentId = (begun.data as { contentId?: unknown } | undefined)?.contentId;
        if (typeof contentId !== "string") return { ok: false, code: "screenshot_failed", error: "Studio did not return a screenshot." };
        try {
          await bridge.waitForPeer("edit", EDIT_WINDOW_WAIT_MS, signal);
        } catch (error) {
          if ((error as { name?: string }).name === "AbortError") throw error;
          return {
            ok: false,
            code: "edit_window_unavailable",
            error: "The playtest took the picture, but Studio's edit window is not connected to read it. " +
              "Make sure the Wright plugin is on in the edit window (its panel shows \"Helping a playtest\"), then try again.",
          };
        }
        const peer: Send = (command, params, timeoutMs) =>
          bridge.dispatchPeer("edit", command, params, { signal, timeoutMs, operationId: step(command, params) });
        const last = await peer("capture_read", { contentId, maxSide: SCREENSHOT_MAX_SIDE }, 30_000);
        if (!last.success) return { ok: false, code: last.code ?? "screenshot_failed", error: last.error ?? "Studio could not read the screenshot." };
        const info = captureInfo(last.data);
        if (!info) return { ok: false, code: "screenshot_failed", error: "Studio returned a screenshot Wright could not use." };
        const pixels = await pullPixels(peer, info);
        if (typeof pixels === "string") return { ok: false, code: "screenshot_failed", error: pixels };
        return {
          info, pixels, last, shown: player ? "play" : "run", uiHidden: uiWasHidden(begun.data), viewportWidth: viewportWidthOf(begun.data),
          note: lookAt ? " lookAt was ignored: the camera belongs to the running game during a playtest." : "",
        };
      };

      // A minimised Studio still hands back a picture, but with no scene in
      // it, and nothing inside Studio says so. Ask the operating system while
      // the capture runs, so an ordinary screenshot is no slower.
      const placeName = bridge.pluginInfo?.placeName;
      const asked: Promise<StudioWindowState> = studioWindow
        ? studioWindow.state(placeName).catch((): StudioWindowState => "unknown")
        : Promise.resolve("unknown");
      let shot = await capture("");
      const windowState = await asked;
      if (windowState === "minimised" && studioWindow) {
        // Put Studio back on screen behind the user's window, take the
        // picture again, and minimise it as it was.
        const revealed = await studioWindow.reveal(placeName).catch(() => null);
        if (!revealed) {
          return {
            ok: false,
            code: "window_minimised",
            error: "Studio's window is minimised, and a minimised Studio draws no scene, so the picture would be blank. " +
              "Ask the user to restore the Studio window (it can stay behind other windows), then take the picture again.",
          };
        }
        try {
          await delay(REVEAL_SETTLE_MS, undefined, { signal });
          shot = await capture(":shown");
        } finally {
          await revealed.hide().catch(() => undefined);
        }
      }
      if ("ok" in shot) return shot;
      let small = isSmall(shot);
      for (let retake = 1; small && retake <= SMALL_RETAKES; retake++) {
        await delay(SMALL_RETAKE_WAIT_MS, undefined, { signal });
        const again = await capture(`:sharp${retake}`);
        // A retake that fails keeps the small picture: something to look at beats nothing.
        if ("ok" in again) break;
        if (again.info.nativeWidth > shot.info.nativeWidth) shot = again;
        small = isSmall(shot);
      }

      const { info, pixels, last, shown } = shot;
      let note = shot.note;
      if (info.orientation) note += ` Camera angles in degrees: ${JSON.stringify(info.orientation)}. The camera is back in place.`;
      if (shot.uiHidden) note += " The game's UI was hidden for this picture and is back now.";
      if (small) {
        note += ` Studio handed back a small picture (${info.nativeWidth}x${info.nativeHeight}) of a larger viewport, even after trying again, so fine detail and small text may be unreadable. ` +
          "This happens while Studio is behind other windows. If detail matters, ask the user to bring Studio to the front and take the picture again.";
      }
      if (looksUndrawn(pixels)) {
        note += windowState === "unknown"
          ? " This picture is almost one flat colour, so it shows little or nothing of the scene. Studio draws no scene while its window is minimised: " +
            "if it is, ask the user to restore it and take the picture again. Otherwise the camera is inside something or facing empty space; move it and take the picture again."
          : " This picture is almost one flat colour, so it shows little or nothing of the scene. If that is not what you expected, " +
            "the camera is inside something or facing empty space; move it (workspace.CurrentCamera) and take the picture again.";
      }
      const image = encodeJpeg(pixels, info.width, info.height);
      view.imageWidth = info.width;
      view.imageHeight = info.height;
      // A framed build is checked for z-fighting too: flicker is easy to miss in one still picture.
      const zNote = shown === "edit" && info.lookAt ? await zFightingNote(bridge, info.lookAt, signal) : "";
      const subject = shown === "edit" ? (info.lookAt ? `Studio viewport framed on ${info.lookAt}` : "Studio viewport") : shown === "play" ? "Player's screen in the playtest" : "Running scene in the playtest";
      return {
        ok: true,
        display: `${subject}, ${info.width}x${info.height} pixels (${shown} mode). The picture is attached.${note}${zNote}`,
        data: { mode: shown, width: info.width, height: info.height, nativeWidth: info.nativeWidth, nativeHeight: info.nativeHeight, ...(info.lookAt ? { lookAt: info.lookAt } : {}), ...(info.orientation ? { orientation: info.orientation } : {}), ...(shot.uiHidden ? { uiHidden: true } : {}) },
        images: [{ mediaType: "image/jpeg", data: image.toString("base64"), width: info.width, height: info.height, label: subject }],
        operation: commandMetadata(last),
      };
    },
  };

  return [screenshot];
}
