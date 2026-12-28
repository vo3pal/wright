import type { Tool, ToolExecutionContext, ToolResult } from "../../agent/types.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import type { UIState } from "../../agent/uiState.js";
import { commandMetadata, toToolResult, type EditGuard } from "./helpers.js";
import { checkLuau } from "./luauCheck.js";

const TERRAIN_VOXEL_CALL =
  /:\s*(WriteVoxels|WriteVoxelChannels|ReadVoxels|ReadVoxelChannels|PasteRegion|FillRegion|FillBlock|FillBall|FillCylinder|FillWedge)\s*\(/;
const LUAU_LOOP = /\b(?:for|while|repeat)\b/;
const LUAU_YIELD = /\btask\.wait\s*\(|\bwait\s*\(|:\s*Wait\s*\(|\bcoroutine\.yield\s*\(/;

/** Strip Luau comments and quoted/long-bracket strings so static heuristics ignore literal text. */
function stripLuauStringsAndComments(source: string): string {
  let out = "";
  let i = 0;
  const n = source.length;
  const matchLongBracket = (pos: number): number => {
    if (source[pos] !== "[") return -1;
    let j = pos + 1;
    while (j < n && source[j] === "=") j++;
    return source[j] === "[" ? j - pos - 1 : -1;
  };
  const skipLongBracket = (pos: number, eqs: number): number => {
    const close = `]${"=".repeat(eqs)}]`;
    const end = source.indexOf(close, pos + eqs + 2);
    return end === -1 ? n : end + close.length;
  };
  while (i < n) {
    if (source[i] === "-" && source[i + 1] === "-") {
      const eqs = matchLongBracket(i + 2);
      if (eqs >= 0) {
        i = skipLongBracket(i + 2, eqs);
      } else {
        const nl = source.indexOf("\n", i + 2);
        i = nl === -1 ? n : nl;
      }
      out += " ";
      continue;
    }
    const eqs = matchLongBracket(i);
    if (eqs >= 0) {
      i = skipLongBracket(i, eqs);
      out += " ";
      continue;
    }
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      i++;
      while (i < n && source[i] !== ch && source[i] !== "\n") {
        if (source[i] === "\\") i++;
        i++;
      }
      if (i < n && source[i] === ch) i++;
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Catch edit-mode snippets that loop over heavy Terrain voxel/fill APIs without
 * yielding cooperatively. Running those synchronously inside the plugin blocks
 * Studio's main thread, triggering "user_Wright.rbxmx is not responding" and
 * dropping the WebSocket heartbeat.
 */
export function findUnyieldedTerrainLoop(code: string): string | null {
  const stripped = stripLuauStringsAndComments(code);
  const terrainMatch = TERRAIN_VOXEL_CALL.exec(stripped);
  if (!terrainMatch) return null;
  if (!LUAU_LOOP.test(stripped)) return null;
  if (LUAU_YIELD.test(stripped)) return null;
  return (
    `This edit-mode snippet loops over Terrain:${terrainMatch[1]}() without yielding, which can freeze Roblox Studio and trigger "plugin is not responding". ` +
    "Process terrain in modest chunks (e.g. 64×64×64 to 128×128×128 voxels) and yield cooperatively inside the loop with `task.wait()` " +
    "(after every chunk or whenever `os.clock() - lastYield >= 0.016`), then retry."
  );
}

/**
 * run_luau, insert_asset and get_selection.
 * run_luau is powerful, so the host can withhold it (WRIGHT_RUN_LUAU=0 today;
 * the composer's Ask mode will withhold every mutating tool).
 */
export function createLuauTools(
  bridge: StudioTarget,
  uiState: UIState | undefined,
  guardEditMode: EditGuard,
): Tool[] {
  const dispatch = (command: string, params: Record<string, unknown>, context?: ToolExecutionContext, timeoutMs?: number) =>
    bridge.dispatch(command, params, {
      signal: context?.signal,
      operationId: context ? `${context.sessionId}:${context.runId}:${context.toolCallId}` : undefined,
      timeoutMs,
    });

  const runLuau: Tool = {
    name: "run_luau",
    description:
      "Run a Luau snippet in the Studio edit DataModel with plugin permissions, as one undo step. " +
      "Use it for large or detailed UI, bulk builds (many parts, terrain), tags/attributes across many instances, and ad-hoc queries " +
      "that would otherwise take many tool calls. print/warn output and returned values come back. " +
      "If the snippet errors, every change it made is undone. It must finish within 55 seconds; split huge worlds across multiple run_luau calls. " +
      "In edit mode, any heavy loop (terrain generation with WriteVoxels/Fill*, procedural geometry, bulk part builds, or calling a generator ModuleScript in a loop) " +
      "MUST work in modest chunks (at most ~64^3–128^3 voxels per WriteVoxels call) and yield cooperatively with task.wait() at least every ~16 ms " +
      "(e.g. after each chunk or `if os.clock() - lastYield >= 0.016 then task.wait(); lastYield = os.clock() end`, including inside required ModuleScripts), " +
      "or Studio will freeze, show 'plugin is not responding', and drop the connection. " +
      "During a playtest, use the wait tool instead of sleeping with task.wait(n) to let game time pass. " +
      "For editing scripts, use the script tools instead so changes are verified and diffed. " +
      "During a playtest, set target to \"server\" or \"client\" to run the snippet inside the running game instead: " +
      "it sees the game's live state, including the same module tables its scripts required, so you can read a player's stats, " +
      "check a value after an action, or call a function to set up a test. Nothing it does there is saved to the place.",
    parameters: [
      { name: "code", description: "Luau source. Use game:GetService, return a short summary value.", required: true, type: "string" },
      { name: "label", description: "Short description shown in the UI, e.g. \"Place 100 trees\".", required: false, type: "string" },
      { name: "target", description: "\"edit\" (default) changes the place. \"server\" or \"client\" runs inside the current playtest; \"client\" needs play mode.", required: false, type: "string" },
    ],
    example: '{ "code": "local folder = Instance.new(\\"Folder\\")\\nfolder.Name = \\"Trees\\"\\nfolder.Parent = workspace\\nreturn #workspace:GetChildren()", "label": "Make a Trees folder" }',
    validate: (p) => {
      if (typeof p.code !== "string" || !p.code.trim()) return "code must be a non-empty Luau string.";
      return p.target === undefined || p.target === "edit" || p.target === "server" || p.target === "client"
        ? null : 'target must be "edit", "server" or "client".';
    },
    execute: async (p, context): Promise<ToolResult> => {
      const target = p.target === "server" || p.target === "client" ? p.target : "edit";
      if (target === "edit") {
        const guard = await guardEditMode(context?.signal);
        if (guard) return guard;
      } else {
        const mode = bridge.studioMode;
        if (!bridge.connected || (mode !== "play" && mode !== "run")) {
          return { ok: false, code: "no_playtest", error: `target "${target}" runs inside a playtest, and none is running. Call start_playtest first, or omit target to run in the place itself.` };
        }
        // Whether the playtest has a client is Studio's to say: the play
        // server and Run mode look alike from here, and the plugin refuses
        // client work when no player exists.
      }
      const code = String(p.code);
      const syntax = (await checkLuau(code)).filter((issue) => issue.kind === "syntax");
      if (syntax.length) {
        return { ok: false, code: "luau_syntax", error: `The snippet has syntax errors; nothing ran.\n${syntax.map((issue) => `Line ${issue.line}: ${issue.message}`).join("\n")}` };
      }
      if (target === "edit") {
        const terrainLoopWarning = findUnyieldedTerrainLoop(code);
        if (terrainLoopWarning) {
          return { ok: false, code: "unyielded_terrain_loop", error: terrainLoopWarning };
        }
      }
      const r = target === "edit"
        ? await dispatch("run_luau", { code }, context, 60_000)
        : await dispatch("runtime_eval", { target, code }, context, 70_000);
      const data = r.data as { output?: string[]; returned?: string[]; truncated?: boolean; blockedSeconds?: number } | undefined;
      const output = data?.output?.length ? `\nOutput:\n${data.output.join("\n")}` : "";
      const returned = data?.returned?.length ? `\nReturned: ${data.returned.join(", ")}` : "";
      const note = data?.truncated ? "\n(output truncated)" : "";
      const stallWarning = target === "edit" && typeof data?.blockedSeconds === "number" && data.blockedSeconds > 0
        ? `\nWarning: this snippet blocked Studio's main thread for ${data.blockedSeconds.toFixed(1)}s without yielding, risking Studio's "plugin is not responding" dialog. Add task.wait() yields (every chunk or ~16ms) inside heavy loops and required ModuleScripts before running larger batches.`
        : "";
      if (!r.success) {
        return { ok: false, code: r.code ?? "luau_error", error: `${r.error ?? "run_luau failed"}${output}${stallWarning}`, data: r.data, operation: commandMetadata(r) };
      }
      const where = target === "edit" ? "" : ` on the playtest ${target}`;
      return { ok: true, display: `Ran ${p.label ? String(p.label) : "Luau snippet"}${where}.${returned}${output}${note}${stallWarning}`, data: target === "edit" ? r.data : { ...data, target }, operation: commandMetadata(r) };
    },
  };

  const insertAsset: Tool = {
    name: "insert_asset",
    // Inserting someone else's code is the one thing here undo does not make safe: it can run on the next playtest.
    risk: (params) => params.keepScripts === true ? "irreversible" : "edit",
    describeApproval: (params) => params.keepScripts === true
      ? { title: `Insert asset ${String(params.assetId ?? "")} with its scripts`, detail: "The asset's own code is kept and will run in your game. Only approve this for an asset you trust." }
      : { title: `Insert asset ${String(params.assetId ?? "")}`, detail: `Into ${String(params.parentPath ?? "Workspace")}. Its scripts and package links are removed first.` },
    description: "Insert a Roblox asset (a model from the Creator Store, or one the user owns) by its asset ID, as one undo step. For safety every script and package link inside it is removed before it enters the place, and the result says what was removed. Every script in the asset is also checked for what backdoors do (loading code by asset id, loadstring, getfenv, HttpService, hard-to-read code), and the result warns you when one matches. Pass keepScripts only when the user wants the asset's own code (a module or kit they chose); that needs their approval.",
    parameters: [
      { name: "assetId", description: "Numeric asset ID from the Creator Store URL.", required: true, type: "integer" },
      { name: "parentPath", description: "Where to put it. Default Workspace.", required: false, type: "string" },
      { name: "keepScripts", description: "Keep the asset's scripts instead of removing them. Default false. Package links are always removed.", required: false, type: "boolean" },
    ],
    example: '{ "assetId": 123456789, "parentPath": "Workspace" }',
    execute: async (p, context): Promise<ToolResult> => {
      const guard = await guardEditMode(context?.signal);
      if (guard) return guard;
      const r = await dispatch("insert_asset", { assetId: p.assetId, parentPath: p.parentPath ?? "Workspace", keepScripts: p.keepScripts === true }, context, 60_000);
      if (!r.success && /third.?party|not authorized|permission|HTTP 403|private/i.test(r.error ?? "")) {
        r.error = `${r.error} If this is another creator's asset, the place may block it: the user can allow it in Game Settings, Security, "Allow Loading Third Party Assets", or pick an asset they own.`;
      }
      if (r.success) {
        for (const item of (r.data as { inserted?: Array<{ path: string; className: string }> })?.inserted ?? []) {
          uiState?.addCreation(item.path, item.className);
        }
      }
      return toToolResult(r, (d) => {
        const inserted = (d as { inserted?: Array<{ path: string; className: string }> })?.inserted ?? [];
        const data = d as { removed?: { scripts?: number; packageLinks?: number; scriptNames?: string[] }; keptScripts?: number;
          suspicious?: { count?: number; scripts?: Array<{ name?: string; className?: string; reasons?: string[] }> } };
        const flagged = data?.suspicious?.count ?? 0;
        const flaggedList = (data?.suspicious?.scripts ?? []).map((item) => `${item.name ?? "script"} (${item.className ?? "Script"}): ${(item.reasons ?? []).join("; ")}`).join("\n- ");
        const more = flagged > (data?.suspicious?.scripts?.length ?? 0) ? "\n- and more" : "";
        const warning = !flagged ? "" : data?.keptScripts
          ? `\n\nSAFETY CHECK: ${flagged} of the kept scripts ${flagged === 1 ? "does" : "do"} things backdoors in free models do:\n- ${flaggedList}${more}\n` +
            "These scripts are now in the place and will run on the next playtest. Before starting one, read each of them with read_script. " +
            "Delete any you cannot explain, and tell the user what you found and what you removed."
          : `\n\nSAFETY CHECK: ${flagged} of the removed scripts did things backdoors in free models do:\n- ${flaggedList}${more}\n` +
            "They were removed, so none of that code is in the place. Tell the user this asset carried it, and do not insert it again with keepScripts unless they ask after hearing that.";
        const scripts = data?.removed?.scripts ?? 0;
        const links = data?.removed?.packageLinks ?? 0;
        const removed = [
          scripts ? `${scripts} script${scripts === 1 ? "" : "s"} (${(data.removed?.scriptNames ?? []).join(", ")}${scripts > (data.removed?.scriptNames?.length ?? 0) ? ", …" : ""})` : "",
          links ? `${links} package link${links === 1 ? "" : "s"}` : "",
        ].filter(Boolean).join(" and ");
        const kept = data?.keptScripts ? ` Kept ${data.keptScripts} script${data.keptScripts === 1 ? "" : "s"} from the asset: read them before relying on them.` : "";
        return `Inserted asset ${String(p.assetId)}: ${inserted.map((item) => `${item.path} (${item.className})`).join(", ")}.` +
          (removed ? ` Removed for safety before inserting: ${removed}. If the asset needed that code to work, say so and let the user decide.` : "") + kept + warning;
      });
    },
  };

  const getSelection: Tool = {
    name: "get_selection",
    readOnly: true,
    description: "List the instances currently selected in Studio's Explorer. Use when the user says \"this\", \"the selected part\" and gave no @ reference.",
    parameters: [],
    execute: async (_p, context): Promise<ToolResult> => {
      const r = await dispatch("get_selection", {}, context);
      return toToolResult(r, (d) => {
        const data = d as { items?: Array<{ path: string; className: string }>; count?: number };
        const items = data?.items ?? [];
        return items.length
          ? `Selected in Studio (${data.count ?? items.length}):\n${items.map((item) => `- ${item.path} (${item.className})`).join("\n")}`
          : "Nothing is selected in Studio.";
      });
    },
  };

  return [
    ...(process.env.WRIGHT_RUN_LUAU === "0" ? [] : [runLuau]),
    insertAsset,
    getSelection,
  ];
}
