import type { Tool, ToolExecutionContext, ToolResult } from "../../agent/types.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import type { EditGuard } from "./helpers.js";

/**
 * Z-fighting: two visible faces that lie in the same plane, face the same way
 * and overlap, so Studio draws them in turn and they flicker. Models write
 * builds as min/max boxes and reuse the same numbers for touching parts (a floor
 * whose top equals the foundation cap's top, two caps of one thickness that
 * overlap by 0.15), so guidance alone does not stop it. Wright measures it.
 *
 * A fixed, read-only Luau snippet (sent as `run_luau`, so the plugin needs no new
 * command) lists the block parts under a path and the blocks outside it that
 * touch its bounds; the geometry is done here, where it can be tested.
 */

export type Vec = [number, number, number];

export interface Box {
  /** Index into the node table, for the part's path. */
  node: number;
  /** Under the checked path; parts outside it only matter beside one that is. */
  inRoot: boolean;
  center: Vec;
  /** The part's right, up and back vectors (CFrame.XVector, YVector, ZVector). */
  axes: [Vec, Vec, Vec];
  size: Vec;
  /** Colour as 0xRRGGBB and the Enum.Material value: two faces that look the same barely show their flicker. */
  colour?: number;
  material?: number;
}

export interface FaceContact {
  normal: Vec;
  /** Distance of the plane from the origin along `normal`. */
  plane: number;
  area: number;
}

export interface ZFinding {
  a: number;
  b: number;
  faces: FaceContact[];
  area: number;
  /** The same box twice. */
  duplicate: boolean;
  /** Every face involved faces down, so it shows only from below. */
  fromBelow: boolean;
  /** Same colour and material: the flicker is faint or does not show. */
  sameLook: boolean;
  /** The part to move, and where to, when a small move fixes it. */
  fix?: { box: number; from: Vec; to: Vec } | { box: number; trim: true };
}

/** Faces closer than this along their normal are drawn as one plane. Keep detail at least 0.01 studs off. */
export const COPLANAR = 0.01 - 1e-6;
/** Overlaps smaller than this (in square studs) are slivers nobody sees. */
const MIN_AREA = 0.01;
const MIN_WIDTH = 0.005;
/** How far a fix moves a part off the shared plane. */
export const FIX_OFFSET = 0.02;
/** Block parts read under the path, and again around it. */
const MAX_PARTS = 6000;

const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (a: Vec, b: Vec, scale = 1): Vec => [a[0] + b[0] * scale, a[1] + b[1] * scale, a[2] + b[2] * scale];
const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

interface Face { box: number; axis: number; normal: Vec; plane: number; center: Vec; u: Vec; hu: number; v: Vec; hv: number }

function facesOf(box: Box, index: number): Face[] {
  const faces: Face[] = [];
  for (let axis = 0; axis < 3; axis++) {
    for (const sign of [1, -1]) {
      const normal: Vec = [box.axes[axis]![0] * sign, box.axes[axis]![1] * sign, box.axes[axis]![2] * sign];
      const half = box.size[axis]! / 2;
      const center = add(box.center, normal, half);
      const i = (axis + 1) % 3, j = (axis + 2) % 3;
      faces.push({ box: index, axis, normal, plane: dot(normal, center), center, u: box.axes[i]!, hu: box.size[i]! / 2, v: box.axes[j]!, hv: box.size[j]! / 2 });
    }
  }
  return faces;
}

/** Clip a convex polygon to the rectangle |x| <= hx, |y| <= hy. */
function clipToRect(polygon: Array<[number, number]>, hx: number, hy: number): Array<[number, number]> {
  const edges: Array<(p: [number, number]) => number> = [(p) => hx - p[0], (p) => p[0] + hx, (p) => hy - p[1], (p) => p[1] + hy];
  let out = polygon;
  for (const inside of edges) {
    const input = out;
    out = [];
    for (let index = 0; index < input.length; index++) {
      const current = input[index]!, previous = input[(index + input.length - 1) % input.length]!;
      const dc = inside(current), dp = inside(previous);
      if (dc >= 0) {
        if (dp < 0) out.push(lerp(previous, current, dp / (dp - dc)));
        out.push(current);
      } else if (dp >= 0) {
        out.push(lerp(previous, current, dp / (dp - dc)));
      }
    }
    if (!out.length) break;
  }
  return out;
}
const lerp = (a: [number, number], b: [number, number], t: number): [number, number] => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

function polygonArea(polygon: Array<[number, number]>): { area: number; centroid: [number, number] } {
  let twice = 0, cx = 0, cy = 0;
  for (let index = 0; index < polygon.length; index++) {
    const [x0, y0] = polygon[index]!, [x1, y1] = polygon[(index + 1) % polygon.length]!;
    const cross = x0 * y1 - x1 * y0;
    twice += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  }
  if (Math.abs(twice) < 1e-12) return { area: 0, centroid: polygon[0] ?? [0, 0] };
  return { area: Math.abs(twice) / 2, centroid: [cx / (3 * twice), cy / (3 * twice)] };
}

function contains(box: Box, point: Vec, margin = 1e-4): boolean {
  const local = sub(point, box.center);
  for (let axis = 0; axis < 3; axis++) {
    if (Math.abs(dot(local, box.axes[axis]!)) > box.size[axis]! / 2 + margin) return false;
  }
  return true;
}

function worldExtent(box: Box): Vec {
  const half = box.size.map((value) => value / 2) as Vec;
  return [0, 1, 2].map((k) => Math.abs(box.axes[0][k]!) * half[0] + Math.abs(box.axes[1][k]!) * half[1] + Math.abs(box.axes[2][k]!) * half[2]) as Vec;
}

/** Where face B overlaps face A on A's plane, with points just in front of it for the visibility test. */
function overlap(a: Face, b: Face): { area: number; samples: Vec[] } | null {
  const corners: Array<[number, number]> = [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([su, sv]) => {
    const point = add(add(b.center, b.u, su! * b.hu), b.v, sv! * b.hv);
    const local = sub(point, a.center);
    return [dot(local, a.u), dot(local, a.v)] as [number, number];
  });
  // Keep the corners counter-clockwise in A's frame, whichever way B's axes run.
  if (polygonArea(corners).area > 0 && signedTwice(corners) < 0) corners.reverse();
  const clipped = clipToRect(corners, a.hu, a.hv);
  if (clipped.length < 3) return null;
  const { area, centroid } = polygonArea(clipped);
  // A strip thinner than this is float rounding along a long edge, not an overlap.
  let span = 0;
  for (const [x0, y0] of clipped) for (const [x1, y1] of clipped) span = Math.max(span, Math.hypot(x1 - x0, y1 - y0));
  if (area < MIN_AREA || area / Math.max(span, 1e-9) < MIN_WIDTH) return null;
  const toWorld = ([x, y]: [number, number]): Vec => add(add(add(a.center, a.u, x), a.v, y), a.normal, 0.05);
  const samples = [centroid, ...clipped.map(([x, y]) => [x + (centroid[0] - x) * 0.25, y + (centroid[1] - y) * 0.25] as [number, number])].map(toWorld);
  return { area, samples };
}
const signedTwice = (polygon: Array<[number, number]>) =>
  polygon.reduce((sum, [x0, y0], index) => { const [x1, y1] = polygon[(index + 1) % polygon.length]!; return sum + x0 * y1 - x1 * y0; }, 0);

/** Every pair of parts with visible faces that share a plane, face the same way and overlap. */
export function findZFighting(boxes: Box[]): ZFinding[] {
  const faces = boxes.flatMap((box, index) => facesOf(box, index));
  const extents = boxes.map(worldExtent);
  const pairs = new Map<string, ZFinding>();
  const hidden = (samples: Vec[], a: number, b: number) => samples.every((point) => boxes.some((box, index) => {
    if (index === a || index === b) return false;
    const extent = extents[index]!;
    if (Math.abs(point[0] - box.center[0]) > extent[0] || Math.abs(point[1] - box.center[1]) > extent[1] || Math.abs(point[2] - box.center[2]) > extent[2]) return false;
    return contains(box, point);
  }));
  const radius = (face: Face) => Math.hypot(face.hu, face.hv);
  const test = (first: Face, second: Face) => {
    const [face, other] = first.box < second.box ? [first, second] : [second, first];
    if (face.box === other.box || (!boxes[face.box]!.inRoot && !boxes[other.box]!.inRoot)) return;
    if (dot(face.normal, other.normal) < 0.9999 || Math.abs(face.plane - other.plane) > COPLANAR) return;
    const reach = radius(face) + radius(other);
    const gap = sub(face.center, other.center);
    if (dot(gap, gap) > reach * reach) return;
    const found = overlap(face, other);
    if (!found || hidden(found.samples, face.box, other.box)) return;
    const key = `${face.box}:${other.box}`;
    const finding = pairs.get(key) ?? { a: face.box, b: other.box, faces: [], area: 0, duplicate: false, fromBelow: true, sameLook: false };
    finding.faces.push({ normal: face.normal, plane: face.plane, area: found.area });
    finding.area += found.area;
    finding.fromBelow &&= face.normal[1] < -0.7;
    pairs.set(key, finding);
  };
  // Faces that face the same way, grouped into runs of planes no further apart than COPLANAR; within a run,
  // a sweep along one in-plane world axis compares only faces whose extents along it meet.
  const groups = new Map<string, Face[]>();
  for (const face of faces) {
    const key = face.normal.map((value) => Math.round(value * 50)).join(",");
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(face);
  }
  const sweep = (run: Face[]) => {
    if (run.length < 2) return;
    const normal = run[0]!.normal;
    const axis = [0, 1, 2].reduce((best, k) => Math.abs(normal[k]!) < Math.abs(normal[best]!) ? k : best, 0);
    const spans = run.map((face) => ({ face, low: face.center[axis]! - radius(face), high: face.center[axis]! + radius(face) })).sort((x, y) => x.low - y.low);
    let active: typeof spans = [];
    for (const span of spans) {
      active = active.filter((open) => open.high >= span.low);
      for (const open of active) test(open.face, span.face);
      active.push(span);
    }
  };
  for (const group of groups.values()) {
    group.sort((x, y) => x.plane - y.plane);
    let from = 0;
    for (let index = 1; index <= group.length; index++) {
      if (index === group.length || group[index]!.plane - group[index - 1]!.plane > COPLANAR) {
        sweep(group.slice(from, index));
        from = index;
      }
    }
  }
  const findings = [...pairs.values()];
  for (const finding of findings) {
    const a = boxes[finding.a]!, b = boxes[finding.b]!;
    const sameExtent = extents[finding.a]!.every((value, k) => Math.abs(value - extents[finding.b]![k]!) < 0.01);
    finding.duplicate = sameExtent && Math.hypot(...sub(a.center, b.center)) < 0.01 && finding.faces.length >= 4;
    finding.sameLook = a.colour !== undefined && a.colour === b.colour && a.material === b.material;
    if (!finding.duplicate) finding.fix = fixFor(finding, boxes);
  }
  const rank = (finding: ZFinding) => (finding.fromBelow ? 2 : 0) + (finding.sameLook ? 1 : 0);
  return findings.sort((x, y) => rank(x) - rank(y) || y.area - x.area);
}

/**
 * The smaller face is the detail laid on the larger one, so it moves off the
 * plane, outward, by FIX_OFFSET; a part outside the checked path never moves.
 * When the faces point opposite ways (two slabs of one thickness overlapping),
 * no move separates them and the fix is to trim the overlap.
 */
function fixFor(finding: ZFinding, boxes: Box[]): ZFinding["fix"] {
  const a = boxes[finding.a]!, b = boxes[finding.b]!;
  const faceArea = (box: Box, normal: Vec) => {
    const axis = [0, 1, 2].reduce((best, k) => Math.abs(dot(box.axes[k]!, normal)) > Math.abs(dot(box.axes[best]!, normal)) ? k : best, 0);
    const others = [0, 1, 2].filter((k) => k !== axis);
    return { area: box.size[others[0]!]! * box.size[others[1]!]!, depth: box.size[axis]! };
  };
  const normal = finding.faces[0]!.normal;
  let mover = finding.b;
  if (!a.inRoot) mover = finding.b;
  else if (!b.inRoot) mover = finding.a;
  else {
    const fa = faceArea(a, normal), fb = faceArea(b, normal);
    mover = fa.area < fb.area * 0.99 ? finding.a : fb.area < fa.area * 0.99 ? finding.b : fa.depth < fb.depth ? finding.a : finding.b;
  }
  const directions: Vec[] = [];
  for (const face of finding.faces) if (!directions.some((known) => dot(known, face.normal) > 0.9999)) directions.push(face.normal);
  if (directions.some((one) => directions.some((other) => dot(one, other) < -0.9999))) return { box: mover, trim: true };
  const shift = directions.reduce<Vec>((sum, normal) => add(sum, normal, FIX_OFFSET), [0, 0, 0]);
  const from = boxes[mover]!.center;
  return { box: mover, from, to: add(from, shift) };
}

// ── The snippet and its answer ──

interface PathTarget { root: string; segments: Array<[string, number]> }

/** A Wright path (dotted, or canonical "/Service/1:Name") as a service and named children. */
export function parseInstancePath(path: string): PathTarget | null {
  const text = path.trim();
  if (!text) return null;
  if (text.startsWith("/")) {
    const raw = text.slice(1).split("/");
    try {
      const root = decodeURIComponent(raw[0]!);
      const segments = raw.slice(1).map((segment) => {
        const match = /^(\d+):(.*)$/.exec(segment);
        if (!match || Number(match[1]) < 1) throw new Error("bad segment");
        return [decodeURIComponent(match[2]!), Number(match[1])] as [string, number];
      });
      return root ? { root, segments } : null;
    } catch {
      return null;
    }
  }
  const parts: string[] = [];
  let current = "", escaped = false;
  for (const char of text) {
    if (escaped) { current += char; escaped = false; }
    else if (char === "\\") escaped = true;
    else if (char === ".") { parts.push(current); current = ""; }
    else current += char;
  }
  parts.push(escaped ? `${current}\\` : current);
  if (parts.some((part) => !part)) return null;
  return { root: parts[0]!, segments: parts.slice(1).map((name) => [name, 1] as [string, number]) };
}

/** The read-only snippet that lists block parts under the target and the blocks that touch its bounds. */
export function zFightingSnippet(target: PathTarget): string {
  const json = JSON.stringify(target);
  let level = 1;
  while (json.includes(`]${"=".repeat(level)}]`)) level++;
  const eq = "=".repeat(level);
  return `-- Wright z-fighting check: reads only.
local HttpService = game:GetService("HttpService")
local target = HttpService:JSONDecode([${eq}[${json}]${eq}])
local MAX = ${MAX_PARTS}
local function service(name)
	if name == "Workspace" or name == "workspace" then return workspace end
	if name == "game" then return game end
	local found, item = pcall(function() return game:GetService(name) end)
	return if found then item else nil
end
local root = service(target.root)
for _, segment in target.segments do
	if not root then break end
	local seen, found = 0, nil
	for _, child in root:GetChildren() do
		if child.Name == segment[1] then
			seen += 1
			if seen == segment[2] then found = child break end
		end
	end
	root = found
end
if not root then return HttpService:JSONEncode({ missing = true }) end
local nodes, nodeIndex, ordinalCache = {}, {}, {}
local function ordinalOf(inst)
	local parent = inst.Parent
	if not parent then return 1, 1 end
	local cached = ordinalCache[parent]
	if not cached then
		cached = { ordinals = {}, counts = {} }
		for _, child in parent:GetChildren() do
			cached.counts[child.Name] = (cached.counts[child.Name] or 0) + 1
			cached.ordinals[child] = cached.counts[child.Name]
		end
		ordinalCache[parent] = cached
	end
	return cached.ordinals[inst] or 1, cached.counts[inst.Name] or 1
end
local function node(inst)
	if inst == nil or inst == game then return 0 end
	local known = nodeIndex[inst]
	if known then return known end
	local parentIndex = node(inst.Parent)
	local ordinal, count = ordinalOf(inst)
	table.insert(nodes, { inst.Name, parentIndex, ordinal, count })
	nodeIndex[inst] = #nodes
	return #nodes
end
local function round(value) return math.round(value * 10000) / 10000 end
local function isBlock(item)
	return item:IsA("Part") and item.Shape == Enum.PartType.Block and item.Transparency < 1
end
local parts = {}
local function add(part, inside)
	local size = part.Size
	local colour = part.Color
	local look = math.round(colour.R * 255) * 65536 + math.round(colour.G * 255) * 256 + math.round(colour.B * 255)
	local row = { node(part), if inside then 1 else 0, look, part.Material.Value, round(size.X), round(size.Y), round(size.Z) }
	for _, value in { part.CFrame:GetComponents() } do table.insert(row, round(value)) end
	table.insert(parts, row)
end
local function extent(part)
	local cf, half = part.CFrame, part.Size / 2
	return Vector3.new(
		math.abs(cf.XVector.X) * half.X + math.abs(cf.YVector.X) * half.Y + math.abs(cf.ZVector.X) * half.Z,
		math.abs(cf.XVector.Y) * half.X + math.abs(cf.YVector.Y) * half.Y + math.abs(cf.ZVector.Y) * half.Z,
		math.abs(cf.XVector.Z) * half.X + math.abs(cf.YVector.Z) * half.Y + math.abs(cf.ZVector.Z) * half.Z)
end
local candidates = root:GetDescendants()
if root:IsA("BasePart") then table.insert(candidates, 1, root) end
local count, truncated = 0, false
local low, high = Vector3.new(math.huge, math.huge, math.huge), Vector3.new(-math.huge, -math.huge, -math.huge)
for _, item in candidates do
	if isBlock(item) then
		if count >= MAX then truncated = true break end
		count += 1
		add(item, true)
		local e = extent(item)
		low = low:Min(item.Position - e)
		high = high:Max(item.Position + e)
	end
end
local nearby = 0
if count > 0 and root ~= workspace and root:IsDescendantOf(workspace) then
	low -= Vector3.new(0.1, 0.1, 0.1)
	high += Vector3.new(0.1, 0.1, 0.1)
	for _, item in workspace:GetDescendants() do
		if nearby >= MAX then truncated = true break end
		if isBlock(item) and item ~= root and not item:IsDescendantOf(root) then
			local e, p = extent(item), item.Position
			if p.X + e.X >= low.X and p.X - e.X <= high.X and p.Y + e.Y >= low.Y and p.Y - e.Y <= high.Y and p.Z + e.Z >= low.Z and p.Z - e.Z <= high.Z then
				nearby += 1
				add(item, false)
			end
		end
	end
end
return HttpService:JSONEncode({ root = node(root), nodes = nodes, parts = parts, count = count, nearby = nearby, truncated = truncated })`;
}

interface SnippetAnswer { missing?: boolean; root?: number; nodes?: Array<[string, number, number, number]>; parts?: number[][]; count?: number; nearby?: number; truncated?: boolean }

export interface ZScan { root: string; boxes: Box[]; paths: string[]; count: number; nearby: number; truncated: boolean }

const SEGMENT_NEEDS_CANONICAL = /[./%\\]/;

/** Paths in the form the plugin resolves: dotted when that is unambiguous, canonical otherwise. */
function pathsOf(nodes: Array<[string, number, number, number]>): string[] {
  const chain = (index: number): Array<[string, number, number, number]> => {
    const out: Array<[string, number, number, number]> = [];
    for (let at = index; at > 0; at = nodes[at - 1]![1]) out.unshift(nodes[at - 1]!);
    return out;
  };
  return nodes.map((_, offset) => {
    const items = chain(offset + 1);
    const canonical = items.some(([name, , , count]) => count > 1 || SEGMENT_NEEDS_CANONICAL.test(name));
    return canonical
      ? `/${encodeURIComponent(items[0]![0])}${items.slice(1).map(([name, , ordinal]) => `/${ordinal}:${encodeURIComponent(name)}`).join("")}`
      : items.map(([name]) => name).join(".");
  });
}

/** Read the snippet's answer into boxes and paths; a string when it is not one. */
export function readScan(returned: string | undefined): ZScan | string {
  let answer: SnippetAnswer;
  try { answer = JSON.parse(returned ?? "") as SnippetAnswer; } catch { return "Studio's answer to the check could not be read."; }
  if (answer.missing) return "missing";
  const nodes = answer.nodes ?? [];
  const paths = pathsOf(nodes);
  const boxes: Box[] = [];
  for (const row of answer.parts ?? []) {
    if (row.length < 19 || row.some((value) => typeof value !== "number" || !Number.isFinite(value))) continue;
    const [node, inside, colour, material, sx, sy, sz, x, y, z, r00, r01, r02, r10, r11, r12, r20, r21, r22] = row as [number, ...number[]];
    boxes.push({ node, inRoot: inside === 1, colour, material, size: [sx!, sy!, sz!], center: [x!, y!, z!], axes: [[r00!, r10!, r20!], [r01!, r11!, r21!], [r02!, r12!, r22!]] });
  }
  return { root: paths[(answer.root ?? 1) - 1] ?? "", boxes, paths, count: answer.count ?? 0, nearby: answer.nearby ?? 0, truncated: answer.truncated === true };
}

// ── Words ──

const num = (value: number) => String(Number(value.toFixed(3)) || 0);
const vec = (value: Vec) => `[${value.map(num).join(", ")}]`;

function faceName(normal: Vec, plane: number): string {
  const axis = [0, 1, 2].find((k) => Math.abs(normal[k]!) > 0.9999);
  if (axis === undefined) return "tilted faces";
  const letter = "xyz"[axis]!;
  const sign = normal[axis]! > 0 ? "+" : "-";
  const what = axis === 1 ? (sign === "+" ? "top faces" : "bottom faces") : `${sign}${letter.toUpperCase()} faces`;
  return `${what} at ${letter} = ${num(plane * Math.sign(normal[axis]!))}`;
}

export function describeFinding(finding: ZFinding, scan: ZScan, number: number): string {
  const name = (box: number) => scan.paths[scan.boxes[box]!.node - 1] ?? "?";
  const outside = (box: number) => scan.boxes[box]!.inRoot ? "" : " (outside the checked path)";
  const head = `${number}. ${name(finding.a)}${outside(finding.a)} and ${name(finding.b)}${outside(finding.b)}`;
  if (finding.duplicate) return `${head}: the same box twice. Delete one.`;
  const faces = finding.faces.map((face) => `${faceName(face.normal, face.plane)} (${num(face.area)} sq studs)`).join("; ");
  const fix = finding.fix;
  const how = !fix ? ""
    : "trim" in fix ? `\n   Fix: they overlap with the same thickness, so no small move separates them. Shorten ${name(fix.box)} so the two meet at an edge instead of overlapping, or merge them into one part.`
      : `\n   Fix: move ${name(fix.box)} ${num(FIX_OFFSET)} studs off the plane: Position ${vec(fix.from)} -> ${vec(fix.to)}. If the other part should show instead, move it ${num(FIX_OFFSET)} the other way (inset).`;
  return `${head}: ${faces}.${how}`;
}

export function describeScan(scan: ZScan, findings: ZFinding[], limit: number): string {
  const scope = `${scan.count} block part${scan.count === 1 ? "" : "s"} under ${scan.root}${scan.nearby ? `, and ${scan.nearby} touching them from outside it` : ""}`;
  const capped = scan.truncated ? ` Only the first ${MAX_PARTS} parts were read; check smaller groups for the rest.` : "";
  if (!findings.length) return `No z-fighting in ${scope}.${capped}`;
  const shown = findings.slice(0, limit);
  const below = findings.filter((finding) => finding.fromBelow).length;
  const lines = shown.map((finding, index) => describeFinding(finding, scan, index + 1) +
    (finding.fromBelow ? "\n   (Faces down: seen only from below, as a ceiling is from inside a room. Skip it if the ground hides it.)"
      : finding.sameLook ? "\n   (Same colour and material: the flicker is faint, but fix it once the others are done.)" : ""));
  const more = findings.length > shown.length ? `\n...and ${findings.length - shown.length} more.` : "";
  return `Z-fighting in ${scope}: ${findings.length} pair${findings.length === 1 ? "" : "s"} of parts with visible faces that share a plane and overlap, so they flicker in Studio and in game${below ? ` (${below} only from below)` : ""}.${capped}\n` +
    `${lines.join("\n")}${more}\nMeshes, unions, wedges, cylinders and fully transparent parts are not checked.`;
}

// ── Running it ──

export type ZCheck = { ok: true; scan: ZScan; findings: ZFinding[] } | { ok: false; code: string; error: string };

export async function checkZFighting(bridge: StudioTarget, path: string, signal?: AbortSignal): Promise<ZCheck> {
  const target = parseInstancePath(path);
  if (!target) return { ok: false, code: "bad_path", error: `"${path}" is not a path to an instance.` };
  // No operation id: this reads only, and must not join or end the run's undo step.
  const result = await bridge.dispatch("run_luau", { code: zFightingSnippet(target) }, { signal, timeoutMs: 45_000 });
  if (!result.success) return { ok: false, code: result.code ?? "check_failed", error: result.error ?? "Studio could not run the check." };
  const scan = readScan((result.data as { returned?: string[] } | undefined)?.returned?.[0]);
  if (scan === "missing") return { ok: false, code: "not_found", error: `Nothing at ${path}.` };
  if (typeof scan === "string") return { ok: false, code: "check_failed", error: scan };
  return { ok: true, scan, findings: findZFighting(scan.boxes) };
}

/** A short note for a framed screenshot; "" when the check could not run. */
export async function zFightingNote(bridge: StudioTarget, path: string, signal?: AbortSignal): Promise<string> {
  const checked = await checkZFighting(bridge, path, signal).catch(() => null);
  if (!checked?.ok || checked.scan.count === 0) return "";
  if (!checked.findings.length) return ` Z-fighting check: none in ${checked.scan.root}.`;
  return `\n\n${describeScan(checked.scan, checked.findings, 5)}${checked.findings.length > 5 ? "\nCall find_z_fighting for the full list." : ""}`;
}

export function createZFightingTools(bridge: StudioTarget, guardEditMode: EditGuard): Tool[] {
  const tool: Tool = {
    name: "find_z_fighting",
    readOnly: true,
    risk: "read",
    description:
      "Find z-fighting in a build: pairs of block parts whose visible faces lie in the same plane, face the same way and overlap, so they flicker. " +
      "Also checks the parts outside the path that touch it (a floor flush with the baseplate). Each pair comes with the faces, the overlap and a fix: " +
      "which part to move 0.02 studs off the plane and its new Position, or what to trim. Faces hidden inside another part are not reported. " +
      "Call it on the container after building or changing parts, fix what it lists, and call it again until it lists nothing. " +
      "A screenshot with lookAt runs a short version of this check too. Edit mode only; reads only.",
    parameters: [
      { name: "path", type: "string", required: false, description: "The model, folder or part to check. Default Workspace (slow on a large place: prefer the build's container)." },
      { name: "limit", type: "integer", required: false, description: "Pairs to list, at most 40. Default 15." },
    ],
    example: '{ "path": "Workspace.House" }',
    execute: async (params, context?: ToolExecutionContext): Promise<ToolResult> => {
      const guard = await guardEditMode(context?.signal);
      if (guard) return guard;
      const path = typeof params.path === "string" && params.path.trim() ? params.path.trim() : "Workspace";
      const checked = await checkZFighting(bridge, path, context?.signal);
      if (!checked.ok) return { ok: false, code: checked.code, error: checked.error };
      const limit = Math.max(1, Math.min(40, Math.floor(Number(params.limit) || 15)));
      const { scan, findings } = checked;
      const name = (box: number) => scan.paths[scan.boxes[box]!.node - 1] ?? "";
      return {
        ok: true,
        display: describeScan(scan, findings, limit),
        data: {
          path: scan.root, parts: scan.count, nearby: scan.nearby, truncated: scan.truncated, pairs: findings.length,
          findings: findings.slice(0, limit).map((finding) => ({
            a: name(finding.a), b: name(finding.b), area: Number(finding.area.toFixed(3)), duplicate: finding.duplicate, fromBelow: finding.fromBelow,
            ...(finding.fix && "to" in finding.fix ? { move: name(finding.fix.box), to: finding.fix.to.map((value) => Number(value.toFixed(4))) } : {}),
          })),
        },
      };
    },
  };
  return [tool];
}
