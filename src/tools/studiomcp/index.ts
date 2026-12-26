/**
 * Roblox's own generators: meshes, materials and
 * animations made by the AI built into Roblox Studio, reached through
 * Studio's MCP server. They need no key and cost the user nothing beyond
 * their Roblox generation allowance.
 *
 * Wright's plugin takes no part in the generation itself. It says which place
 * Wright is working in, so a generation never lands in another Studio window,
 * and it lists what the generation added, so the agent knows the path.
 */
import { basename } from "node:path";
import type { ApprovalSummary, Tool, ToolExecutionContext, ToolParams, ToolResult } from "../../agent/types.js";
import type { UIState } from "../../agent/uiState.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import { studioTargetBlocked, type EditGuard } from "../roblox/helpers.js";
import { STUDIO_MCP_SETUP, StudioMcpError, type StudioInstance, type StudioMcpAnswer, type StudioMcpTool } from "./client.js";

/** The part of the client the tools use; tests supply their own. */
export interface GeneratorClient {
  studios(signal?: AbortSignal): Promise<StudioInstance[]>;
  call(name: StudioMcpTool, args: Record<string, unknown>, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<StudioMcpAnswer>;
}

export interface PlaceChild { path: string; className: string }
export interface ConnectedPlace { placeId: number; placeName: string }

export interface GeneratorToolOptions {
  client: GeneratorClient;
  /** The place Wright's plugin is connected to, or null when it is not connected. */
  place: () => ConnectedPlace | null;
  /** An instance's children by canonical path, read through Wright's plugin. Null when it cannot be read. */
  children: (path: string, signal?: AbortSignal) => Promise<PlaceChild[] | null>;
  /** Refuses while the place cannot be edited (a playtest, no connection). */
  guard: EditGuard;
  uiState?: UIState;
}

/** Generations one run may start: each takes up to a minute and draws on a daily allowance Roblox does not state. */
export const MAX_GENERATIONS_PER_RUN = 12;
const MAX_PROMPT_CHARS = 1_000;
const MAX_ANSWER_CHARS = 1_500;
const MESH_TIMEOUT_MS = 10 * 60_000;
const SHORT_TIMEOUT_MS = 5 * 60_000;
const MATERIAL_NAME = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,49}$/;
/** Where Studio kept a generated clip when this was probed on 2026-11-22. */
const ANIMATION_FOLDER = "ServerStorage.RBX_ASSISTANT_ANIMGEN";

export const BASE_MATERIALS = [
  "Plastic", "SmoothPlastic", "Wood", "WoodPlanks", "Marble", "Basalt", "Slate", "CrackedLava", "Concrete", "Limestone",
  "Granite", "Pavement", "Brick", "Pebble", "Cobblestone", "Rock", "Sandstone", "CorrodedMetal", "DiamondPlate", "Foil",
  "Metal", "Grass", "LeafyGrass", "Sand", "Fabric", "Snow", "Mud", "Ground", "Asphalt", "Salt",
  "Ice", "Glacier", "Cardboard", "Carpet", "CeramicTiles", "ClayRoofTiles", "RoofShingles", "Leather", "Plaster", "Rubber",
] as const;

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const clip = (value: string, length: number) => value.length > length ? `${value.slice(0, length - 1)}…` : value;
const listed = (children: PlaceChild[]) => children.map((child) => `${child.path} (${child.className})`).join(", ");
const answerNote = (answer: string) => answer ? `\nRoblox's answer: ${clip(answer, MAX_ANSWER_CHARS)}` : "";
type Failure = Extract<ToolResult, { ok: false }>;
const fail = (code: string, error: string, extra: Partial<Failure> = {}): Failure => ({ ok: false, code, error, ...extra });

/**
 * The Studio window that has Wright's place open. A generation is refused
 * rather than sent to a window that might be another place.
 */
export function pickStudio(place: ConnectedPlace, studios: StudioInstance[]): { ok: true; studio: StudioInstance } | { ok: false; code: string; error: string } {
  if (!studios.length) return { ok: false, code: "studio_mcp_off", error: `Studio's MCP server sees no open Studio, so nothing was generated. ${STUDIO_MCP_SETUP} Tell the user; do not retry until they have.` };
  const seen = studios.map((studio) => studio.name ?? studio.id).join(", ");
  const isPlay = (studio: StudioInstance) => /play|run/i.test(studio.mode ?? "");
  let matches = place.placeId > 0 ? studios.filter((studio) => studio.placeId === place.placeId) : studios.filter((studio) => !studio.placeId);
  // One window can be listed twice while it playtests; the editable one is the target.
  if (matches.length > 1 && matches.some((studio) => !isPlay(studio))) matches = matches.filter((studio) => !isPlay(studio));
  if (matches.length > 1) {
    const name = place.placeName.toLowerCase();
    const named = name ? matches.filter((studio) => (studio.name ?? "").toLowerCase().includes(name) || (studio.file ? basename(studio.file).toLowerCase().startsWith(name) : false)) : [];
    if (named.length) matches = named;
  }
  if (!matches.length) return { ok: false, code: "studio_mcp_other_place", error: `Studio's MCP server can reach ${seen}, but not "${place.placeName}", the place Wright is working in. ${STUDIO_MCP_SETUP}` };
  if (matches.length > 1) return { ok: false, code: "studio_mcp_ambiguous", error: `More than one open Studio window could be "${place.placeName}" (${matches.map((studio) => studio.name ?? studio.id).join(", ")}), so nothing was generated. Ask the user to close the others.` };
  const studio = matches[0]!;
  if (isPlay(studio)) return { ok: false, code: "playtest_active", error: "Studio is running a playtest. Call stop_playtest, then generate." };
  return { ok: true, studio };
}

export type StudioMcpState =
  /** The server reaches the place Wright is working in: the generators will run. */
  | "connected"
  /** The server runs but sees no Studio: its switch in Studio is off, or no place is open. */
  | "off"
  /** Studio has never written its launcher on this computer. */
  | "not_set_up"
  /** The server reaches a Studio window, but not one Wright can tell is its own place. */
  | "other_place"
  /** The server reaches Studio, and Wright's plugin is not connected to say which place is its own. */
  | "no_place"
  /** Not Windows, or a run without the real Studio. */
  | "unavailable"
  | "error";

/** What Settings shows about Studio's MCP server. Mirrored in app/src/protocol/messages.ts. */
export interface StudioMcpStatus {
  state: StudioMcpState;
  /** One sentence saying what that means here. */
  detail: string;
  /** The Studio windows the server reaches, by name. */
  studios: string[];
}

/** Ask the server which Studio windows it reaches and say whether a generation would run. Read-only and free. */
export async function studioMcpStatus(client: Pick<GeneratorClient, "studios"> | null, place: ConnectedPlace | null, signal?: AbortSignal): Promise<StudioMcpStatus> {
  if (!client) return { state: "unavailable", detail: "Roblox's generators need the Wright desktop app on Windows.", studios: [] };
  let found: StudioInstance[];
  try {
    found = await client.studios(signal);
  } catch (error) {
    if ((error as { name?: string })?.name === "AbortError" || signal?.aborted) throw error;
    if (error instanceof StudioMcpError && error.code === "not_set_up") return { state: "not_set_up", detail: "Studio has not set up its MCP server on this computer yet.", studios: [] };
    return { state: "error", detail: error instanceof Error ? error.message : String(error), studios: [] };
  }
  const studios = found.map((studio) => studio.name ?? studio.id);
  if (!found.length) return { state: "off", detail: "Studio's MCP server is switched off, or no place is open in Studio.", studios };
  if (!place) return { state: "no_place", detail: `Studio's MCP server is on and reaches ${studios.join(", ")}. Wright's plugin is not connected, so it cannot tell whether that is the place you are working in.`, studios };
  const picked = pickStudio(place, found);
  if (picked.ok) return { state: "connected", detail: `Meshes, materials and animations can be generated in ${place.placeName}.`, studios };
  if (picked.code === "playtest_active") return { state: "connected", detail: `Connected to ${place.placeName}. Generating waits until the playtest stops.`, studios };
  return {
    state: "other_place", studios,
    detail: picked.code === "studio_mcp_ambiguous"
      ? `More than one open Studio window could be ${place.placeName}. Close the others so a generation cannot land in the wrong one.`
      : `Studio's MCP server reaches ${studios.join(", ")}, but not ${place.placeName}, the place Wright is working in.`,
  };
}

/** What the tools need from Wright's own connection to Studio. */
export function studioHooks(bridge: StudioTarget): Pick<GeneratorToolOptions, "place" | "children" | "guard"> {
  return {
    place: () => {
      const hello = bridge.connected ? bridge.pluginInfo : null;
      return hello ? { placeId: hello.placeId, placeName: hello.placeName } : null;
    },
    guard: async (signal) => {
      if (!bridge.editTargetReady) await bridge.ensureEditTarget(10_000, signal);
      return bridge.editTargetReady ? null : studioTargetBlocked(bridge, "generate");
    },
    children: async (path, signal) => {
      const found: PlaceChild[] = [];
      let cursor: string | undefined;
      // 50 a page; a Workspace with more than 2,000 direct children is not listed.
      for (let page = 0; page < 40; page++) {
        const result = await bridge.dispatch("get_children", { path, limit: 50, ...(cursor ? { cursor } : {}) }, { signal, timeoutMs: 15_000 }).catch(() => null);
        if (!result?.success) return null;
        const data = result.data as { items?: Array<Record<string, unknown>>; nextCursor?: string } | Array<Record<string, unknown>> | undefined;
        const items = Array.isArray(data) ? data : data?.items ?? [];
        for (const item of items) if (typeof item.path === "string") found.push({ path: item.path, className: typeof item.class === "string" ? item.class : "Instance" });
        cursor = Array.isArray(data) ? undefined : data?.nextCursor;
        if (!cursor) return found;
      }
      return null;
    },
  };
}

interface Watched { path: string; /** The container may not exist until the generation makes it. */ mayBeNew?: boolean }
interface Job { tool: StudioMcpTool; args: Record<string, unknown>; watch: Watched[]; timeoutMs: number; what: string }
type Outcome = { ok: true; answer: string; added: PlaceChild[] | null; seconds: number } | { ok: false; result: Failure };

function sizeOf(params: ToolParams): [number, number, number] | null {
  const size = params.size;
  return Array.isArray(size) && size.length === 3 && size.every((value) => typeof value === "number" && Number.isFinite(value)) ? size as [number, number, number] : null;
}

const partsOf = (params: ToolParams): string[] => Array.isArray(params.parts) ? params.parts.map((part) => text(part)) : [];

function promptProblem(params: ToolParams, what: string): string | null {
  const prompt = text(params.prompt);
  if (prompt.length < 3) return `prompt must say ${what}.`;
  return prompt.length > MAX_PROMPT_CHARS ? `prompt is ${prompt.length} characters; keep it under ${MAX_PROMPT_CHARS}.` : null;
}

export function createGeneratorTools(options: GeneratorToolOptions): Tool[] {
  const started = new Map<string, number>();

  const snapshot = async (watch: Watched[], signal?: AbortSignal) => Promise.all(watch.map((entry) => options.children(entry.path, signal).catch(() => null)));

  /** Children present after and not before, counted so that two with one path are told apart. */
  const added = (watch: Watched[], before: Array<PlaceChild[] | null>, after: Array<PlaceChild[] | null>): PlaceChild[] | null => {
    const found: PlaceChild[] = [];
    let seen = false;
    watch.forEach((entry, index) => {
      const now = after[index];
      const was = before[index] ?? (entry.mayBeNew ? [] : null);
      if (!now || !was) return;
      seen = true;
      const counts = new Map<string, number>();
      for (const child of was) counts.set(child.path, (counts.get(child.path) ?? 0) + 1);
      for (const child of now) {
        const left = counts.get(child.path) ?? 0;
        if (left > 0) counts.set(child.path, left - 1); else found.push(child);
      }
    });
    return seen ? found : null;
  };

  const generate = async (job: Job, context?: ToolExecutionContext): Promise<Outcome> => {
    const signal = context?.signal;
    const blocked = await options.guard(signal);
    if (blocked && !blocked.ok) return { ok: false, result: blocked };
    const place = options.place();
    if (!place) return { ok: false, result: fail("studio_not_connected", "Wright is not connected to Studio, so it cannot tell which place to generate into. Ask the user to open the place and turn the Wright plugin on.") };
    const runId = context?.runId ?? "";
    const count = started.get(runId) ?? 0;
    if (count >= MAX_GENERATIONS_PER_RUN) {
      return { ok: false, result: fail("generation_cap", `This run has already started ${MAX_GENERATIONS_PER_RUN} generations, the most one run may. Use what exists, or ask the user to continue in a new message.`) };
    }
    const failure = (error: unknown, during: boolean): Outcome => {
      if ((error as { name?: string })?.name === "AbortError" || signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      const code = error instanceof StudioMcpError ? error.code : "bad_answer";
      if (code === "not_set_up") return { ok: false, result: fail("studio_mcp_off", `${message} Tell the user; do not retry until they have.`) };
      // Roblox may still finish a generation whose answer never arrived.
      if (during && (code === "timeout" || code === "not_running")) {
        return { ok: false, result: fail("studio_generation_unconfirmed", `${message} The ${job.what} may still arrive in the place: look before generating again.`, { indeterminate: true }) };
      }
      return { ok: false, result: fail("studio_mcp", message) };
    };

    let studios: StudioInstance[];
    try { studios = await options.client.studios(signal); } catch (error) { return failure(error, false); }
    const picked = pickStudio(place, studios);
    if (!picked.ok) return { ok: false, result: fail(picked.code, picked.error) };

    const before = await snapshot(job.watch, signal);
    // Counted before the request: a generation that fails late has still used the allowance.
    started.set(runId, count + 1);
    if (started.size > 64) started.delete(started.keys().next().value!);
    const at = Date.now();
    let answer: StudioMcpAnswer;
    try {
      answer = await options.client.call(job.tool, { ...job.args, studio_id: picked.studio.id }, { signal, timeoutMs: job.timeoutMs });
    } catch (error) {
      return failure(error, true);
    }
    const seconds = Math.max(1, Math.round((Date.now() - at) / 1000));
    if (!answer.ok) return { ok: false, result: fail("studio_generation", `Roblox did not make the ${job.what}: ${clip(answer.text, MAX_ANSWER_CHARS) || "it gave no reason."}`) };
    const found = added(job.watch, before, await snapshot(job.watch, signal));
    for (const child of found ?? []) options.uiState?.addCreation(child.path, child.className);
    return { ok: true, answer: answer.text, added: found, seconds };
  };

  const approval = (title: string, detail: string, params: ToolParams): ApprovalSummary => ({ title, detail, preview: { language: "text", text: text(params.prompt) } });

  const generateMesh: Tool = {
    name: "generate_mesh",
    risk: "edit",
    describeApproval: (params) => approval("Generate a mesh with Roblox",
      "Roblox Studio's own generator makes the mesh and adds it to Workspace. It takes about a minute and uses your Roblox generation allowance.", params),
    description:
      "Generate a textured 3D mesh from a description with Roblox Studio's own generator: a prop, creature, vehicle, tool or piece of scenery that plain parts cannot make convincingly. " +
      "One object per call, not a scene. It takes about a minute and draws on the user's Roblox generation allowance, so generate what the task needs, not variations. " +
      "The mesh arrives in Workspace as a Model, placed by Studio; the result gives its path. Then read its size, move it with transform_instance and look at it with screenshot. " +
      "It needs Studio's MCP server switched on; the result says how when it is not.",
    parameters: [
      { name: "prompt", type: "string", required: true, description: "What to make and in what style, e.g. \"a small wooden treasure chest with gold trim, low-poly cartoon\". One object." },
      { name: "size", type: "array", required: false, schema: { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 },
        description: "The box the mesh should fit, in studs: [x, y, z]. A character is about 5 studs tall. Leave out to let Roblox choose." },
      { name: "maxTriangles", type: "integer", required: false, description: "Most triangles the mesh may have, 12 to 20000. A prop needs a few thousand. Leave out for Roblox's default." },
      { name: "parts", type: "array", required: false, schema: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 8 },
        description: "Up to 8 names of separate pieces to make it in, e.g. [\"body\", \"left wheel\", \"right wheel\"], when pieces must move or be recoloured on their own. Leave out for one piece." },
    ],
    example: '{ "prompt": "a small wooden treasure chest with gold trim, low-poly cartoon", "size": [4, 3, 3], "maxTriangles": 5000 }',
    validate: (params) => {
      const problem = promptProblem(params, "what to make");
      if (problem) return problem;
      if (params.size !== undefined) {
        const size = sizeOf(params);
        if (!size || size.some((value) => value <= 0 || value > 2048)) return "size must be three numbers of studs, [x, y, z], each above 0 and at most 2048.";
      }
      if (params.maxTriangles !== undefined) {
        const triangles = Number(params.maxTriangles);
        if (!Number.isInteger(triangles) || triangles < 12 || triangles > 20_000) return "maxTriangles must be a whole number from 12 to 20000.";
      }
      if (params.parts !== undefined) {
        const parts = partsOf(params);
        if (!Array.isArray(params.parts) || parts.length < 1 || parts.length > 8 || parts.some((part) => !part || part.length > 40 || part.includes(","))) {
          return "parts must be 1 to 8 short names without commas, e.g. [\"body\", \"left wheel\"].";
        }
      }
      return null;
    },
    execute: async (params, context): Promise<ToolResult> => {
      const size = sizeOf(params);
      const parts = partsOf(params);
      const outcome = await generate({
        tool: "generate_mesh", what: "mesh", timeoutMs: MESH_TIMEOUT_MS, watch: [{ path: "Workspace" }],
        args: {
          textPrompt: text(params.prompt),
          // Without names Studio would split the mesh by its own guess; one piece is the predictable default.
          segmentation: parts.length ? "explicit" : "none",
          ...(parts.length ? { partNames: parts.join(", ") } : {}),
          ...(size ? { size: { x: size[0], y: size[1], z: size[2] } } : {}),
          ...(params.maxTriangles !== undefined ? { maxTriangles: Number(params.maxTriangles) } : {}),
        },
      }, context);
      if (!outcome.ok) return outcome.result;
      const where = outcome.added === null ? "Wright could not list Workspace to see what was added; find it with get_children on Workspace."
        : outcome.added.length ? `It is at ${listed(outcome.added)}.`
        : "Nothing new appeared in Workspace; Roblox's answer below may say where it went.";
      return {
        ok: true,
        data: { ...(outcome.added?.[0] ? { path: outcome.added[0].path } : {}), added: outcome.added ?? [], seconds: outcome.seconds, response: clip(outcome.answer, MAX_ANSWER_CHARS) },
        display: `Generated a mesh in ${outcome.seconds} s. ${where}\n` +
          "Studio chose where to put it and how big it is: read both with get_properties ([\"__transform\", \"Size\"]), move it with transform_instance, and take a screenshot with lookAt before calling it done. delete_instance removes it." +
          answerNote(outcome.answer),
      };
    },
  };

  const generateMaterial: Tool = {
    name: "generate_material",
    risk: "edit",
    describeApproval: (params) => approval(`Generate the material ${text(params.name) || "variant"} with Roblox`,
      "Roblox Studio's own generator makes a material variant in MaterialService. It takes about 20 seconds and uses your Roblox generation allowance.", params),
    description:
      "Generate a surface material from a description with Roblox Studio's own generator: a MaterialVariant such as mossy brick, worn planks or alien rock, for when the built-in materials look generic. " +
      "It takes about 20 seconds and draws on the user's Roblox generation allowance. To use the result, set two properties on a part: Material to the base material and MaterialVariant to the name. " +
      "It needs Studio's MCP server switched on; the result says how when it is not.",
    parameters: [
      { name: "name", type: "string", required: true, description: "Name for the MaterialVariant, e.g. \"MossyBrick\": letters, digits, spaces, hyphens or underscores, at most 50." },
      { name: "prompt", type: "string", required: true, description: "What the surface looks like, e.g. \"old red brick wall with green moss in the gaps\"." },
      { name: "baseMaterial", type: "enum", enumValues: [...BASE_MATERIALS], required: true, description: "The built-in material it varies, which also sets how it sounds and behaves, e.g. Brick." },
      { name: "pattern", type: "enum", enumValues: ["Regular", "Organic"], required: false, description: "Regular (default) for made surfaces that repeat evenly, such as bricks, tiles and planks. Organic for natural ones, such as grass, rock and mud." },
    ],
    example: '{ "name": "MossyBrick", "prompt": "old red brick wall with green moss in the gaps", "baseMaterial": "Brick" }',
    validate: (params) => {
      if (!MATERIAL_NAME.test(text(params.name))) return "name must be 1 to 50 letters, digits, spaces, hyphens or underscores, starting with a letter or digit, e.g. \"MossyBrick\".";
      if (!(BASE_MATERIALS as readonly string[]).includes(text(params.baseMaterial))) return `baseMaterial must be one of: ${BASE_MATERIALS.join(", ")}.`;
      return promptProblem(params, "what the surface looks like");
    },
    execute: async (params, context): Promise<ToolResult> => {
      const requested = { name: text(params.name), base: text(params.baseMaterial) };
      const outcome = await generate({
        tool: "generate_material", what: "material", timeoutMs: SHORT_TIMEOUT_MS, watch: [{ path: "MaterialService" }],
        args: { materialPattern: text(params.pattern) === "Organic" ? "Organic" : "Regular", materialId: requested.name, baseMaterial: requested.base, materialDescription: text(params.prompt) },
      }, context);
      if (!outcome.ok) return outcome.result;
      // Roblox answers with the names to use, which can differ from the ones asked for.
      let reported: { BaseMaterial?: unknown; Name?: unknown } = {};
      try { reported = JSON.parse(outcome.answer) as typeof reported; } catch { /* the answer is shown as it came */ }
      const name = text(reported?.Name) || requested.name;
      const base = text(reported?.BaseMaterial) || requested.base;
      return {
        ok: true,
        data: { name, baseMaterial: base, ...(outcome.added?.[0] ? { path: outcome.added[0].path } : {}), seconds: outcome.seconds, response: clip(outcome.answer, MAX_ANSWER_CHARS) },
        display: `Generated the material variant "${name}" on ${base} in ${outcome.seconds} s${outcome.added?.length ? `: ${listed(outcome.added)}` : ""}.\n` +
          `To use it, set both properties on a part: Material "${base}" and MaterialVariant "${name}". Then take a screenshot of that part to judge it.` +
          answerNote(outcome.answer),
      };
    },
  };

  const generateAnimation: Tool = {
    name: "generate_animation",
    // Studio publishes the clip to the user's account, which no undo takes back.
    risk: "irreversible",
    describeApproval: (params) => approval("Generate an animation with Roblox",
      "Roblox Studio's own generator makes the animation and publishes it to your Roblox account as an animation asset. " +
      (text(params.rigPath) ? `It animates ${text(params.rigPath)}.` : "With no rig named, Studio uses the rig selected there, or adds a default rig to Workspace."), params),
    description:
      "Generate a character animation from a description with Roblox Studio's own generator: a wave, a dance, an attack swing, an idle. R15 rigs. " +
      "It takes about half a minute, and Studio publishes the clip to the user's Roblox account as an animation asset, so the user approves each one. " +
      "The result gives the animation id to put in an Animation's AnimationId. " +
      "It needs Studio's MCP server switched on; the result says how when it is not.",
    parameters: [
      { name: "prompt", type: "string", required: true, description: "The movement, e.g. \"wave hello with the right hand\"." },
      { name: "rigPath", type: "string", required: false, description: "Path of the rig Model to animate, e.g. \"Workspace.Rig\". Leave out and Studio uses the rig selected there, or adds a default rig to Workspace." },
      { name: "duration", type: "number", required: false, description: "Length in seconds, 1 to 30. Leave out to let Roblox choose." },
    ],
    example: '{ "prompt": "wave hello with the right hand", "duration": 2 }',
    validate: (params) => {
      if (params.duration !== undefined) {
        const duration = Number(params.duration);
        if (!Number.isFinite(duration) || duration < 1 || duration > 30) return "duration must be from 1 to 30 seconds.";
      }
      return promptProblem(params, "what the movement is");
    },
    execute: async (params, context): Promise<ToolResult> => {
      const rig = text(params.rigPath);
      const outcome = await generate({
        tool: "generate_animation", what: "animation", timeoutMs: SHORT_TIMEOUT_MS, watch: [{ path: "Workspace" }, { path: ANIMATION_FOLDER, mayBeNew: true }],
        args: { textPrompt: text(params.prompt), ...(rig ? { instance_path: rig } : {}), ...(params.duration !== undefined ? { duration: Number(params.duration) } : {}) },
      }, context);
      if (!outcome.ok) return outcome.result;
      const ids = [...new Set([...outcome.answer.matchAll(/rbxassetid:\/\/(\d+)/g)].map((match) => match[1]!))];
      const rigs = (outcome.added ?? []).filter((child) => child.className === "Model" && child.path.startsWith("Workspace."));
      return {
        ok: true,
        data: { ...(ids[0] ? { animationId: `rbxassetid://${ids[0]}` } : {}), added: outcome.added ?? [], seconds: outcome.seconds, response: clip(outcome.answer, MAX_ANSWER_CHARS) },
        display: `Generated an animation in ${outcome.seconds} s.` +
          (ids.length ? ` Animation id: ${ids.map((id) => `rbxassetid://${id}`).join(", ")}, published to the user's Roblox account.` : " Roblox's answer below says where it is.") +
          (outcome.added?.length ? `\nNew in the place: ${listed(outcome.added)}.` : "") +
          (!rig && rigs.length ? `\n${rigs.map((child) => child.path).join(", ")} is a rig Studio added to make the animation on; delete it if the game does not need it.` : "") +
          "\nTo play it: an Animation with that AnimationId, loaded with the character's Animator (Humanoid.Animator:LoadAnimation) and played. Check it in a playtest." +
          answerNote(outcome.answer),
      };
    },
  };

  return [generateMesh, generateMaterial, generateAnimation];
}
