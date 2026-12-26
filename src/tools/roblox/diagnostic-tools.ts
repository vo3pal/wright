import type { Tool, ToolExecutionContext, ToolResult } from "../../agent/types.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import { toToolResult } from "./helpers.js";

export interface ScanIssue {
  kind?: string;
  line?: number;
  message?: string;
}

export interface ScriptScan {
  complete?: boolean;
  truncated?: boolean;
  scriptPath: string;
  className?: string;
  issues: ScanIssue[];
  error?: string;
}

/**
 * Run a single-script diagnostic scan and return the STRUCTURED result.
 * The desktop UI renders warning markers from this data; the model-facing
 * formatting (autoScanScript) is built on top of it so the two never drift.
 */
export async function scanScriptData(
  bridge: StudioTarget,
  scriptPath: string,
  context?: ToolExecutionContext,
): Promise<ScriptScan> {
  try {
    const diagResult = await bridge.dispatch("scan_script", {
      path: scriptPath,
      includeDeprecations: true,
      includeSuggestions: false,
    }, {
      signal: context?.signal,
      operationId: context ? `${context.sessionId}:${context.runId}:${context.toolCallId}:scan` : undefined,
    });
    if (!diagResult.success) {
      return {
        scriptPath,
        issues: [],
        error: diagResult.error ?? "unknown error",
      };
    }
    const diag = diagResult.data as {
      complete?: boolean; truncated?: boolean;
      scriptPath?: string;
      className?: string;
      issues?: ScanIssue[];
    };
    return {
      scriptPath: diag?.scriptPath ?? scriptPath,
      className: diag?.className,
      issues: Array.isArray(diag?.issues) ? diag.issues : [],
      complete: diag?.complete, truncated: diag?.truncated,
    };
  } catch (err) {
    if (context?.signal.aborted) throw err;
    return {
      scriptPath,
      issues: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Run a single-script diagnostic scan and return a formatted summary string. */
export async function autoScanScript(
  bridge: StudioTarget,
  scriptPath: string,
  context?: ToolExecutionContext,
): Promise<string> {
  const scan = await scanScriptData(bridge, scriptPath, context);
  if (scan.error) {
    return `\n\nAutomatic Diagnostics: (Unable to complete scan: ${scan.error})`;
  }
  if (scan.issues.length === 0) {
    return `\n\nAutomatic Diagnostics: ${scan.scriptPath} — no issues found by syntax and heuristic checks. This is not a typecheck or runtime test.`;
  }
  const lines = [
    `\n\nAutomatic Diagnostics:`,
    `${scan.scriptPath}${scan.className ? ` (${scan.className})` : ""} — ${scan.issues.length} issue(s)${scan.truncated ? " (incomplete; issue cap reached)" : ""}. Syntax and heuristic checks only:`,
  ];
  for (const issue of scan.issues) {
    lines.push(`  [${issue.kind}] Line ${issue.line}: ${issue.message}`);
  }
  return lines.join("\n");
}

export function createDiagnosticTools(bridge: StudioTarget): Tool[] {
  const dispatch = (
    command: string,
    params: Record<string, unknown>,
    context?: ToolExecutionContext,
  ) => bridge.dispatch(command, params, {
    signal: context?.signal,
    operationId: context ? `${context.sessionId}:${context.runId}:${context.toolCallId}` : undefined,
  });

  const scanScripts: Tool = {
    name: "scan_scripts",
    risk: "read",
    description:
      "Scan every Script, LocalScript, and ModuleScript in the place (or a " +
      "subtree) for syntax errors, deprecated API usage, runtime risks, and " +
      "common mistakes. Returns a structured JSON report. Use this AFTER " +
      "writing or modifying scripts to verify there are no errors before " +
      "starting a playtest. This uses the real Luau compiler (loadstring in " +
      "plugin context) for syntax checking, plus heuristic pattern analysis " +
      "for deprecated wait()/spawn()/delay(), LocalPlayer in server scripts, " +
      "missing pcall around DataStore calls, and more.",
    parameters: [
      {
        name: "pathFilter",
        description:
          'Optional: only scan scripts under this dot path (e.g. "ServerScriptService"). ' +
          "Omit to scan the entire game.",
        required: false,
        type: "string",
      },
      {
        name: "includeDeprecations",
        description:
          "Whether to include deprecated API warnings. Default: true.",
        required: false,
        type: "boolean",
      },
      {
        name: "includeSuggestions",
        description:
          "Whether to include style suggestions. Default: false.",
        required: false,
        type: "boolean",
      },
      {
        name: "maxResults",
        description: "Max number of scripts with issues to return (default 50). Use pathFilter to scope instead of raising this.",
        required: false,
        type: "integer",
      },
    ],
    example: '{ "pathFilter": "ServerScriptService" }',
    execute: async (p, context): Promise<ToolResult> => {
      const params: Record<string, unknown> = {};
      if (p.pathFilter != null) params.pathFilter = p.pathFilter;
      if (p.includeDeprecations != null)
        params.includeDeprecations = p.includeDeprecations;
      if (p.includeSuggestions != null)
        params.includeSuggestions = p.includeSuggestions;
      if (p.maxResults != null)
        params.maxResults = p.maxResults;
      const r = await dispatch("scan_scripts", params, context);
      return toToolResult(r, (d) => {
        const scan = d as {
          checked?: number;
          withIssues?: number;
          totalIssues?: number;
          truncated?: boolean; complete?: boolean;
          results?: Array<{
            scriptPath?: string;
            className?: string;
            issues?: Array<{
              kind?: string;
              line?: number;
              message?: string;
            }>;
          }>;
        };
        const coverage = scan?.truncated || scan?.complete === false ? "Incomplete scan: result cap reached. Narrow the scope to continue. " : "";
        const kind = "Syntax and heuristic checks only; no typecheck or runtime test. ";
        if (!scan || scan.totalIssues === 0) {
          return `${coverage}${kind}Scanned ${scan?.checked ?? 0} scripts — ${scan?.checked ? "no issues found in checked scripts" : "no script coverage"}.`;
        }
        const lines: string[] = [
          `${coverage}${kind}Scanned ${scan.checked} scripts — found ${scan.totalIssues} issue(s) in ${scan.withIssues} script(s):`,
          "",
        ];
        for (const result of scan.results ?? []) {
          lines.push(`── ${result.scriptPath} (${result.className}) ──`);
          for (const issue of result.issues ?? []) {
            lines.push(`  [${issue.kind}] Line ${issue.line}: ${issue.message}`);
          }
          lines.push("");
        }
        return lines.join("\n");
      });
    },
  };

  const scanScript: Tool = {
    name: "scan_script",
    risk: "read",
    description:
      "Run diagnostic checks (compile + heuristic) on a single script. " +
      "Returns syntax errors, deprecated API usage, and runtime risks " +
      "for just the specified script.",
    parameters: [
      {
        name: "path",
        description: "Dot path of the script to scan.",
        required: true,
        type: "string",
      },
      {
        name: "includeDeprecations",
        description: "Whether to include deprecated API warnings. Default: true.",
        required: false,
        type: "boolean",
      },
      {
        name: "includeSuggestions",
        description: "Whether to include style suggestions (Info-level). Default: false.",
        required: false,
        type: "boolean",
      },
    ],
    example: '{ "path": "ServerScriptService.Main" }',
    execute: async (p, context): Promise<ToolResult> => {
      const params: Record<string, unknown> = { path: p.path };
      if (p.includeDeprecations != null) params.includeDeprecations = p.includeDeprecations;
      if (p.includeSuggestions != null) params.includeSuggestions = p.includeSuggestions;
      const r = await dispatch("scan_script", params, context);
      return toToolResult(r, (d) => {
        const diag = d as {
          complete?: boolean; truncated?: boolean;
          scriptPath?: string;
          className?: string;
          issues?: Array<{
            kind?: string;
            line?: number;
            message?: string;
          }>;
        };
        if (!diag?.issues || diag.issues.length === 0) {
          return `${diag?.scriptPath ?? String(p.path)} — no issues found by syntax and heuristic checks. This is not a typecheck or runtime test.`;
        }
        const lines = [
          `${diag.scriptPath} (${diag.className}) — ${diag.issues.length} issue(s)${diag.truncated ? " (incomplete; issue cap reached)" : ""}. Syntax and heuristic checks only:`,
        ];
        for (const issue of diag.issues) {
          lines.push(`  [${issue.kind}] Line ${issue.line}: ${issue.message}`);
        }
        return lines.join("\n");
      });
    },
  };

  return [scanScripts, scanScript];
}
