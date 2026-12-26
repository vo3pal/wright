import type { Tool, ToolExecutionContext } from "../../agent/types.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import type { UIState } from "../../agent/uiState.js";
import { createReadTools } from "./read-tools.js";
import { createWriteTools } from "./write-tools.js";
import { createBulkTools } from "./bulk-tools.js";
import { createDiagnosticTools, scanScriptData, autoScanScript } from "./diagnostic-tools.js";
import { createLuauTools } from "./luau-tools.js";
import { checkLuau } from "./luauCheck.js";
import { createPlaytestTools } from "./playtest-tools.js";
import { PerformanceTools } from "./performance-tools.js";
import { createTransformTools } from "./transform-tools.js";
import { createCaptureTools, type CaptureToolOptions, type ViewState } from "./capture-tools.js";
import { createInputTools } from "./input-tools.js";
import { createLayoutTools } from "./layout-tools.js";
import { createZFightingTools } from "./zFighting.js";
import { createWaitTool } from "./wait-tool.js";
import { createMultiTool } from "../../agent/multi.js";
import { createModuleTools, type ModuleToolOptions } from "../modules/index.js";
import type { Fetcher } from "../modules/github.js";
import type { CatalogModule } from "../modules/catalog.js";
import { studioTargetBlocked, type EditGuard } from "./helpers.js";

/**
 * Assembles all Roblox Studio tools from their category modules.
 *
 * Each tool dispatches a command over the StudioBridge and maps the plugin's
 * CommandResult onto a ToolResult. Complex parameters (properties, patches)
 * arrive as native JSON values and are parsed in each tool's execute handler.
 */
export function createRobloxTools(bridge: StudioTarget, uiState?: UIState, options: CaptureToolOptions & { fetchModules?: Fetcher; moduleCatalog?: readonly CatalogModule[]; savedModulesPath?: string; findResources?: ModuleToolOptions["findResources"] } = {}): Tool[] {
  const guardEditMode: EditGuard = async (signal) => {
    // Self-heal before refusing: a stale "transitioning" state (for example a
    // playtest launch Studio refused, or a Stop pressed in Studio) is settled
    // by asking the edit DataModel, and right after a stop the edit DataModel
    // gets a few seconds to take the bridge back. The agent never has to poll.
    if (!bridge.editTargetReady) await bridge.ensureEditTarget(10_000, signal);
    return bridge.editTargetReady ? null : studioTargetBlocked(bridge, "apply changes");
  };

  const scanScript = async (scriptPath: string, context?: ToolExecutionContext, source?: string) => {
    const scan = await scanScriptData(bridge, scriptPath, context);
    // Host-side luau-lsp analysis catches syntax errors the plugin cannot
    // check without loadstring.
    if (source !== undefined) {
      const hostIssues = await checkLuau(source);
      const seen = new Set(scan.issues.map((issue) => `${issue.line}:${issue.kind}`));
      for (const issue of hostIssues) {
        if (!seen.has(`${issue.line}:${issue.kind}`)) scan.issues.push(issue);
      }
      if (scan.error && hostIssues.length) scan.error = undefined;
    }
    // Keep the model-facing string identical to the standalone scanner's.
    void autoScanScript;
    const display = scan.error
      ? `\n\nAutomatic Diagnostics: (Unable to complete scan: ${scan.error})`
      : scan.issues.length === 0
        ? `\n\nAutomatic Diagnostics: ${scan.scriptPath} — no issues found.`
        : [
            `\n\nAutomatic Diagnostics:`,
            `${scan.scriptPath}${scan.className ? ` (${scan.className})` : ""} — ${scan.issues.length} issue(s):`,
            ...scan.issues.map(
              (issue) => `  [${issue.kind}] Line ${issue.line}: ${issue.message}`,
            ),
          ].join("\n");
    return { display, issues: scan.issues };
  };

  // The picture the model last saw; input and UI positions are in its pixels.
  const view: ViewState = {};
  const profiles = new PerformanceTools(bridge);
  const tools = [
    ...createReadTools(bridge),
    ...createWriteTools(bridge, uiState, guardEditMode, scanScript),
    ...createTransformTools(bridge, guardEditMode),
    ...createBulkTools(bridge, uiState, guardEditMode),
    ...createDiagnosticTools(bridge),
    ...createPlaytestTools(bridge, profiles),
    ...profiles.tools(),
    createWaitTool(bridge),
    ...createLuauTools(bridge, uiState, guardEditMode),
    ...createCaptureTools(bridge, view, options),
    ...createInputTools(bridge, view),
    ...createLayoutTools(bridge),
    ...createZFightingTools(bridge, guardEditMode),
  ];
  // Module installs fetch code from GitHub and stay outside multi.
  return [...tools, createMultiTool(tools), ...createModuleTools(bridge, { uiState, guardEditMode, fetcher: options.fetchModules, catalog: options.moduleCatalog, savedModulesPath: options.savedModulesPath, findResources: options.findResources })];
}
