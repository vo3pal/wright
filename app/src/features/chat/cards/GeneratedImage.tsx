/**
 * A generated image in the chat: one quiet row, and under it a tile drawn in
 * the same ASCII glyphs as the pane's backdrop. While ChatGPT works, the
 * glyphs gather in the middle of the tile as if something were being
 * sketched. When the picture arrives it is first drawn in glyphs of its own
 * colours, and then the real picture resolves out of them, in the same place,
 * so nothing jumps.
 *
 * ChatGPT sends no progress for a picture, so the row shows the time that has
 * passed instead of a made-up percentage.
 */
import { useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { ASCII_RAMP } from "@/features/workspace/asciiFieldModel";
import { useThreadsStore } from "@/state/threadsStore";
import { inspectLabel, type ToolCallState } from "@/state/turnReducer";
import { ChatThreadContext } from "../ChatContext";
import { ActivityRow } from "../components/ActivityRow";
import { toolMedia } from "../components/ToolMedia";
import { loadMedia } from "../media";
import type { ToolMediaRef } from "@/protocol/agentEvents";
import { ToolErrorNotice } from "../components/ToolErrorNotice";
import { generatedPictures } from "./generatedImages";
import { ImageViewer } from "./ImageViewer";
import "./generatedImage.css";

/** The viewer for one picture, with every other picture this chat generated beside it. Mounted only while open. */
function ChatImageViewer({ threadId, mediaId, onClose }: { threadId: string; mediaId: string; onClose: () => void }) {
  const turns = useThreadsStore((state) => state.turnsByThread[threadId]);
  const pictures = useMemo(() => generatedPictures(turns ?? []), [turns]);
  const start = pictures.find((picture) => picture.media.id === mediaId) ?? pictures.at(-1);
  if (!start) return null;
  return <ImageViewer threadId={threadId} pictures={pictures} startKey={start.key} onClose={onClose} />;
}

const CELL_WIDTH = 8;
const CELL_HEIGHT = 13;
const FONT_SIZE = 10.5;
const FRAME_MS = 70;
/** How long the glyph drawing of the picture is held before the picture has fully replaced it. */
const REVEAL_MS = 1_900;
const TOP_LEVEL = ASCII_RAMP.length - 1;

/** Seconds since the call began, ticking while it runs. */
function useElapsedSeconds(startedAt: number | undefined, running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [running]);
  return Math.max(0, Math.floor((now - (startedAt ?? now)) / 1_000));
}

function elapsedText(seconds: number): string {
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface Grid { ctx: CanvasRenderingContext2D; cols: number; rows: number; cellWidth: number; cellHeight: number; muted: string; accent: string }

/** Size the canvas to its box and return a grid of glyph cells that fills it. */
function prepare(canvas: HTMLCanvasElement): Grid | null {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx || width < 16 || height < 16) return null;
  const scale = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
  }
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  const cols = Math.max(4, Math.floor(width / CELL_WIDTH)), rows = Math.max(4, Math.floor(height / CELL_HEIGHT));
  const style = getComputedStyle(canvas);
  ctx.font = `500 ${FONT_SIZE}px ${style.fontFamily}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  return { ctx, cols, rows, cellWidth: width / cols, cellHeight: height / rows,
    muted: style.getPropertyValue("--text-muted").trim() || "#a09dab", accent: style.getPropertyValue("--accent").trim() || "#b4a1f5" };
}

/**
 * One frame of the waiting field: rings spreading from the middle over slow
 * crossing waves, densest at the centre, with a line that sweeps down the tile
 * like a plotter. `gathered` rises from 0 towards 1 as time passes and never
 * reaches it, so the field fills in without ever looking finished.
 */
function drawField(grid: Grid, time: number, gathered: number): void {
  const { ctx, cols, rows, cellWidth, cellHeight } = grid;
  ctx.clearRect(0, 0, cols * cellWidth, rows * cellHeight);
  const sweep = (time * 0.22) % 1.4 - 0.2;
  for (let row = 0; row < rows; row++) {
    const y = (row + 0.5) / rows - 0.5;
    const line = Math.exp(-(((row + 0.5) / rows - sweep) ** 2) / 0.0035);
    for (let col = 0; col < cols; col++) {
      const x = (col + 0.5) / cols - 0.5;
      const distance = Math.hypot(x, y);
      const waves = Math.sin(col * 0.42 + time * 0.8) + Math.sin(row * 0.55 - time * 0.6) + Math.sin((col + row) * 0.27 + time * 0.45) + Math.sin(distance * 15 - time * 1.7);
      const body = Math.max(0, 1 - distance / 0.66);
      // The sweeping line only lights what is already gathered, so it reads as a pass over the drawing, not a bar.
      const value = ((waves + 4) / 8) * (0.16 + 0.84 * body) * (0.4 + 0.6 * gathered) + line * 0.42 * body * body;
      const level = Math.min(TOP_LEVEL, Math.floor(value * (TOP_LEVEL + 1) * 1.2));
      if (level <= 0) continue;
      // The densest glyphs take the accent; the rest stay as quiet as the backdrop.
      ctx.fillStyle = level >= TOP_LEVEL - 2 ? grid.accent : grid.muted;
      ctx.globalAlpha = 0.2 + 0.7 * (level / TOP_LEVEL);
      ctx.fillText(ASCII_RAMP[level]!, (col + 0.5) * cellWidth, (row + 0.5) * cellHeight);
    }
  }
  ctx.globalAlpha = 1;
}

/** The picture itself as glyphs: each cell takes the colour under it, and a brighter cell a denser glyph. */
function drawPictureAsGlyphs(grid: Grid, image: HTMLImageElement, inset: number, cover: boolean): void {
  const { ctx, cols, rows, cellWidth, cellHeight } = grid;
  const sample = document.createElement("canvas");
  sample.width = cols;
  sample.height = rows;
  const reader = sample.getContext("2d", { willReadFrequently: true });
  if (!reader) return;
  const width = cols * cellWidth, height = rows * cellHeight;
  // Lay the picture out as CSS will (contain with padding, or cover), then squeeze that layout into the cell grid.
  const boxWidth = width - inset * 2, boxHeight = height - inset * 2;
  const fit = (cover ? Math.max : Math.min)(boxWidth / image.naturalWidth, boxHeight / image.naturalHeight);
  const drawnWidth = image.naturalWidth * fit, drawnHeight = image.naturalHeight * fit;
  reader.drawImage(image, ((width - drawnWidth) / 2) / cellWidth, ((height - drawnHeight) / 2) / cellHeight, drawnWidth / cellWidth, drawnHeight / cellHeight);
  const pixels = reader.getImageData(0, 0, cols, rows).data;
  ctx.clearRect(0, 0, width, height);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const at = (row * cols + col) * 4;
      const alpha = pixels[at + 3]! / 255;
      if (alpha < 0.12) continue;
      const red = pixels[at]!, green = pixels[at + 1]!, blue = pixels[at + 2]!;
      const light = (0.2126 * red + 0.7152 * green + 0.0722 * blue) / 255;
      const level = Math.max(2, Math.min(TOP_LEVEL, Math.round(2 + light * (TOP_LEVEL - 2))));
      ctx.fillStyle = `rgb(${red}, ${green}, ${blue})`;
      ctx.globalAlpha = Math.min(1, 0.35 + alpha * 0.65);
      ctx.fillText(ASCII_RAMP[level]!, (col + 0.5) * cellWidth, (row + 0.5) * cellHeight);
    }
  }
  ctx.globalAlpha = 1;
}

/** Animate the waiting field on a canvas while `active`. With reduced motion it is one still frame. */
function useWaitingField(canvasRef: RefObject<HTMLCanvasElement | null>, active: boolean, startedAt: number | undefined): void {
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!active || !canvas) return;
    const began = startedAt ?? Date.now();
    const still = reducedMotion();
    let frame = 0;
    let last = 0;
    const draw = (now: number) => {
      frame = still ? 0 : requestAnimationFrame(draw);
      if (now - last < FRAME_MS) return;
      last = now;
      const grid = prepare(canvas);
      if (!grid) return;
      const seconds = Math.max(0, (Date.now() - began) / 1_000);
      drawField(grid, still ? 4 : seconds, 1 - Math.exp(-seconds / 14));
    };
    draw(performance.now() + FRAME_MS);
    return () => cancelAnimationFrame(frame);
  }, [active, startedAt]);
}

interface TileProps {
  threadId: string | null;
  media: ToolMediaRef | undefined;
  running: boolean;
  startedAt: number | undefined;
  isPicture: boolean;
  ratio: number;
  seconds: number;
  provider?: string;
  onOpen: (mediaId: string) => void;
}

/** One picture's tile: glyphs while it is made, then the picture resolving out of a glyph drawing of itself. */
function ImageTile({ threadId, media, running, startedAt, isPicture, ratio, seconds, provider, onOpen }: TileProps) {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  // "sketch": the picture drawn in glyphs while the real one fades in over it.
  const [phase, setPhase] = useState<"waiting" | "sketch" | "shown">("waiting");
  const canvasRef = useRef<HTMLCanvasElement>(null);
  // Only a picture this session watched being made is revealed; one from an older chat simply appears.
  const watched = useRef(false);
  if (running) watched.current = true;

  useEffect(() => {
    if (!threadId || !media) return;
    let live = true;
    setUrl(undefined);
    void loadMedia(threadId, media).then((loaded) => { if (live) setUrl(loaded); });
    return () => { live = false; };
  }, [threadId, media?.id]);

  useEffect(() => {
    if (!url) return;
    if (!watched.current || reducedMotion()) { setPhase("shown"); return; }
    let live = true;
    let timer = 0;
    const image = new Image();
    image.src = url;
    void image.decode().then(() => {
      const canvas = canvasRef.current;
      const grid = live && canvas ? prepare(canvas) : null;
      if (!live) return;
      if (grid) drawPictureAsGlyphs(grid, image, isPicture ? 0 : 18, isPicture);
      setPhase("sketch");
      timer = window.setTimeout(() => { if (live) setPhase("shown"); }, REVEAL_MS);
    }).catch(() => { if (live) setPhase("shown"); });
    return () => { live = false; window.clearTimeout(timer); };
  }, [url]);

  const waiting = running || (!!media && url === undefined) || (!!url && phase === "waiting");
  useWaitingField(canvasRef, waiting, startedAt);

  if (media && url === null) return <div className="image-gen-note">This picture is no longer saved.</div>;
  if (!running && !media) return null;
  const fileName = media?.label?.trim() || "Generated image";
  const shape = { "--image-gen-ratio": ratio } as CSSProperties;
  return (
    <div className={`image-gen-tile is-${phase} ${isPicture ? "is-picture" : "is-icon"}`} style={shape}>
      {phase !== "shown" && <canvas ref={canvasRef} className="image-gen-canvas" role="status"
        aria-label={running ? `Generating an image, ${seconds} seconds so far` : "Showing the image"} />}
      {url && media && phase !== "waiting" && (
        <button type="button" className="image-gen-picture" aria-label={`Open ${fileName}${provider ? ` (${provider})` : ""} with this chat's other images`} title={provider ? `${fileName} - ${provider}` : fileName} onClick={() => onOpen(media.id)}>
          <img src={url} alt={fileName} width={media.width} height={media.height} draggable={false} />
        </button>
      )}
    </div>
  );
}

interface SetRow { name?: string; ok?: boolean; file?: string; reused?: boolean; error?: string; provider?: string }
const generatorName = (value: unknown) => value === "antigravity" ? "Nano Banana" : value === "chatgpt" ? "GPT Image" : undefined;

export function GeneratedImageView({ call }: { call: ToolCallState }) {
  const threadId = useContext(ChatThreadContext);
  const running = call.status === "running" || call.status === "ready";
  const failed = call.status === "failed";
  const media = toolMedia(call);
  const seconds = useElapsedSeconds(call.startedAt, running);
  const [openId, setOpenId] = useState<string | null>(null);
  const isPicture = call.params.kind === "picture";
  // Several pictures asked for in one call.
  const set = Array.isArray(call.params.images) ? call.params.images as Array<{ name?: unknown }> : null;
  const data = call.result?.ok ? call.result.data as { reused?: unknown; results?: unknown; provider?: unknown } | undefined : undefined;
  const rows: SetRow[] = Array.isArray(data?.results) ? data.results as SetRow[] : [];

  const fileName = media[0]?.label?.trim() || "Generated image";
  const noun = isPicture ? "picture" : "icon";
  const made = rows.filter((row) => row.ok);
  // A picture made earlier and handed back says so: nothing was generated this time.
  const label = set && rows.length
    ? made.length && made.every((row) => row.reused) ? `Reused ${made.length} ${noun}${made.length === 1 ? "" : "s"}`
      : made.length < rows.length ? `Generated ${made.length} of ${rows.length} ${noun}s` : inspectLabel(call.name, call.params, call.status)
    : data?.reused === true ? `Reused ${fileName}` : inspectLabel(call.name, call.params, call.status);
  // A full picture keeps its own shape; an icon always sits in a square.
  const ratio = isPicture && !set && media[0]?.width && media[0].height ? media[0].width / media[0].height
    : isPicture && call.params.shape === "wide" ? 1.5 : isPicture && call.params.shape === "tall" ? 2 / 3 : 1;
  const error = call.result?.ok === false ? call.result.error : null;
  const providers = [...new Set((set ? made.map((row) => generatorName(row.provider)) : [generatorName(data?.provider)]).filter(Boolean))].join(" + ");
  const size = !set && media[0]?.width && media[0].height ? `${media[0].width} × ${media[0].height}` : "";
  const detail = running ? elapsedText(seconds) : [providers, size].filter(Boolean).join(" · ") || undefined;
  // While a set is made every picture has a waiting tile; afterwards, one tile for each picture that came back.
  const tiles = set
    // Keyed by place in the set, so a waiting tile turns into its picture with the reveal instead of remounting.
    ? running ? set.map((_item, index) => ({ key: `item:${index}`, media: undefined as ToolMediaRef | undefined }))
      : rows.length ? rows.flatMap((row, index) => {
        const found = row.ok ? media.find((item) => item.label === row.file) : undefined;
        return found ? [{ key: `item:${index}`, media: found as ToolMediaRef | undefined }] : [];
      }) : media.map((item, index) => ({ key: `item:${index}`, media: item as ToolMediaRef | undefined }))
    : [{ key: "picture", media: media[0] }];
  const missing = rows.filter((row) => !row.ok);
  const tileProps = { threadId, running, startedAt: call.startedAt, isPicture, ratio, seconds, onOpen: setOpenId };

  return (
    <div className="image-gen min-w-0">
      <ActivityRow glyph="image" label={label} detail={detail} active={running} failed={failed} />
      {set ? (
        tiles.length > 0 && <div className="image-gen-set">{tiles.map((tile) => <ImageTile key={tile.key} {...tileProps} media={tile.media} provider={generatorName(made.find((row) => row.file === tile.media?.label)?.provider)} />)}</div>
      ) : <ImageTile {...tileProps} media={media[0]} provider={generatorName(data?.provider)} />}
      {missing.length > 0 && (
        <div className="image-gen-note">{missing.map((row) => `${row.name ?? "A picture"}.png was not made: ${row.error ?? "unknown reason"}`).join(" ")}</div>
      )}
      {error && !running && (set || !media[0]) && <div className="image-gen-error"><ToolErrorNotice error={error} /></div>}
      {openId && threadId && <ChatImageViewer threadId={threadId} mediaId={openId} onClose={() => setOpenId(null)} />}
    </div>
  );
}
