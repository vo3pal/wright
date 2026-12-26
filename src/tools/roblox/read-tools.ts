import type { Tool, ToolExecutionContext, ToolParams, ToolResult } from "../../agent/types.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import { observeScriptRead } from "./scriptObservations.js";
import {
  toToolResult,
  formatData,
  formatGrep,
  formatTree,
  formatPropsTree,
  type TreeNode,
} from "./helpers.js";

export function createReadTools(
  bridge: StudioTarget,
): Tool[] {
  // Studio reads in 300-line chunks; one tool call returns up to 600 lines
  // (bounded further by characters). Larger requests return the first page.
  const MAX_READ_SCRIPT_LINES = 300;
  const MAX_READ_SCRIPT_RETURN_LINES = 600;
  const dispatch = (
    command: string,
    params: Record<string, unknown>,
    context?: ToolExecutionContext,
    operationSuffix?: string,
  ) => bridge.dispatch(command, params, {
    signal: context?.signal,
    operationId: context
      ? `${context.sessionId}:${context.runId}:${context.toolCallId}${operationSuffix ? `:${operationSuffix}` : ""}`
      : undefined,
  });

  const getTree: Tool = {
    name: "get_tree",
    description:
      "Return a compact indented snapshot of an instance subtree (name, class, children). " +
      "depth=1 lists direct children only. depth=2-3 for broader exploration. " +
      "Use get_properties_tree instead when you also need property values.",
    parameters: [
      {
        name: "path",
        description: "Exact Studio dot path of the root, e.g. Workspace. For an @ pill, use its resolved path without @. Defaults to Workspace.",
        required: false,
        type: "string",
      },
      {
        name: "depth",
        description: "How many levels deep to traverse (default 3). Use 1-2 for large services.",
        required: false,
        type: "integer",
      },
      {
        name: "maxNodes",
        description: "Max total nodes to return (default 300). Lower this to reduce output size.",
        required: false,
        type: "integer",
      },
    ],
    example:
      '{ "path": "ServerScriptService", "depth": 2, "maxNodes": 100 }',
    execute: async (p: ToolParams, context): Promise<ToolResult> => {
      const params: Record<string, unknown> = {};
      if (p.path != null) params.path = p.path;
      if (p.depth != null) params.depth = p.depth;
      if (p.maxNodes != null) params.maxNodes = p.maxNodes;
      const r = await dispatch("get_tree", params, context);
      return toToolResult(r, (d) => `Instance tree:\n${formatTree(d as TreeNode)}`);
    },
  };

  const getChildren: Tool = {
    name: "get_children",
    description:
      "List a bounded page of direct children of an instance. Returns each child's " +
      "name, Roblox class, and canonical path without traversing descendants. " +
      "Use this for exact, stable one-level inventory checks.",
    parameters: [
      {name: "cursor", type: "string", required: false, description: "nextCursor from a previous page of this same parent."},
      {name: "limit", type: "integer", required: false, description: "Children per page, at most 50."},
      {
        name: "path",
        description: "Exact Studio path of the parent. For an @ pill, use its resolved path without @. Defaults to Workspace.",
        required: false,
        type: "string",
      },
    ],
    example: '{ "path": "Workspace" }',
    execute: async (p, context): Promise<ToolResult> => {
      const path = p.path == null ? "Workspace" : String(p.path);
      const r = await dispatch("get_children", { path, cursor: p.cursor, limit: p.limit }, context);
      return toToolResult(r, (d) => {
        const page = d as {items?: Array<Record<string, unknown>>; total?: number; nextCursor?: string};
        const children = Array.isArray(d) ? d as Array<Record<string, unknown>> : page.items ?? [];
        if (children.length === 0) return `${path} has no direct children.`;
        return [
          `${path} direct children (${children.length}):`,
          ...children.map((child) =>
            `- ${String(child.name ?? "?")} (${String(child.class ?? "?")}) — ${String(child.path ?? "?")}`
          ),
          ...(page.nextCursor ? [`More children: call get_children with cursor=${page.nextCursor}. Total: ${page.total}.`] : []),
        ].join("\n");
      });
    },
  };

  const getProperties: Tool = {
    name: "get_properties",
    description:
      "Read a curated set of properties for an instance. Script Source is " +
      "read with the bounded read_script tool. Property snapshots omit source.",
    parameters: [
      { name: "path", description: "Exact Studio dot path, e.g. StarterGui.HealthBar. For an @ pill, use its resolved path without @.", required: true, type: "string" },
      { name: "properties", type: "array", required: false, schema: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 32 }, description: "Return only these property names to save tokens. Use __transform for position, orientation and facing vectors. Omit for the curated snapshot." },
      {
        name: "includeSource",
        description: "Deprecated. Keep false; use read_script for bounded script source.",
        required: false,
        type: "boolean",
      },
    ],
    execute: async (p, context): Promise<ToolResult> => {
      if (p.includeSource === true) return {ok: false, error: "Use read_script with bounded startLine/endLine and sourceRevision for script source; get_properties does not return unbounded source."};
      const params: Record<string, unknown> = { path: p.path };
      if (p.includeSource != null) params.includeSource = p.includeSource;
      if (p.properties != null) params.properties = p.properties;
      const r = await dispatch("get_properties", params, context);
      return toToolResult(
        r,
        (d) => `Properties of ${String(p.path)}:\n${formatData(d)}`,
      );
    },
  };

  const readScript: Tool = {
    name: "read_script",
    description:
      "Read source code from a Script, LocalScript, or ModuleScript. Use this " +
      "only when the target's class is one of those three. For a non-script " +
      "instance such as a Model or Part, use get_properties or get_tree instead. " +
      "If the path is not found, do not retry the same guess; verify the path first. " +
      `startLine and endLine (1-indexed, inclusive) are optional: by default it returns the first ${MAX_READ_SCRIPT_RETURN_LINES} lines. ` +
      "Longer scripts and requests return one page with the line to continue from.",
    parameters: [
      { name: "path", description: "Exact Studio dot path of the script. For an @ pill, use its resolved path without @.", required: true, type: "string" },
      { name: "startChar", description: "For a long single line only: 1-indexed byte offset returned as nextChar by the previous read. Read fragments are explicitly incomplete.", required: false, type: "integer" },
      { name: "expectedRevision", description: "sourceRevision from a previous page. Rejects pages from a changed script.", required: false, type: "string" },
      {
        name: "startLine",
        description: "First line to return (1-indexed). Default 1.",
        required: false,
        type: "integer",
      },
      {
        name: "endLine",
        description: `Last line to return (inclusive). Default startLine + ${MAX_READ_SCRIPT_RETURN_LINES - 1}; up to ${MAX_READ_SCRIPT_RETURN_LINES} lines are returned per call.`,
        required: false,
        type: "integer",
      },
    ],
    example:
      '{ "path": "ServerScriptService.Main", "startLine": 100, "endLine": 150 }',
    execute: async (p, context): Promise<ToolResult> => {
      // Clamp instead of rejecting: missing, reversed or fractional
      // bounds still return the most likely page.
      const rawStart = p.startLine == null ? 1 : Math.floor(Number(p.startLine));
      const startLine = Number.isFinite(rawStart) && rawStart >= 1 ? rawStart : 1;
      const rawEnd = p.endLine == null ? NaN : Math.floor(Number(p.endLine));
      const endLine = Number.isFinite(rawEnd) && rawEnd >= startLine ? rawEnd : startLine + MAX_READ_SCRIPT_RETURN_LINES - 1;
      const returnedEnd = Math.min(endLine, startLine + MAX_READ_SCRIPT_RETURN_LINES - 1);
      const chunks: string[] = [];
      const observations: Array<Parameters<typeof observeScriptRead>[3] & {path?: string}> = [];
      let combined: (Parameters<typeof observeScriptRead>[3] & {path?: string}) | null = null;
      let lastResult: Awaited<ReturnType<typeof dispatch>> | null = null;
      let totalLines: number | undefined;
      let revision = typeof p.expectedRevision === "string" ? p.expectedRevision : undefined;
      let returnedCharacters = 0;
      for (let chunkStart = startLine, index = 0;
        chunkStart <= returnedEnd;
        index++) {
        const chunkEnd = Math.min(returnedEnd, chunkStart + MAX_READ_SCRIPT_LINES - 1);
        const r = await dispatch("read_script", { path: p.path, startLine: chunkStart, endLine: chunkEnd,
          maxCharacters: 16_000 - returnedCharacters, expectedRevision: revision, ...(p.startChar ? {startChar: p.startChar} : {}) }, context, `part-${index}`);
        if (!r.success) return toToolResult(r, () => "");
        const data = r.data as { source?: unknown; startLine?: number; endLine?: number; totalLines?: number; path?: string; sourceRevision?: string; partialLine?: boolean; nextChar?: number } | undefined;
        if (!data || typeof data.source !== "string") {
          return { ok: false, code: "invalid_script_read", error: `Studio did not return source for ${String(p.path)}.` };
        }
        if (totalLines !== undefined && data.totalLines !== totalLines || revision && data.sourceRevision !== revision) {
          return { ok: false, code: "script_changed_during_read", error: `The script changed while reading ${String(p.path)}. Read it again before editing.` };
        }
        totalLines = data.totalLines;
        revision = data.sourceRevision;
        // Older plugins may ignore the character bound. Return complete lines
        // within it; never pass an unbounded no-truncate result to the model.
        if (data.source.length > 16_000 - returnedCharacters) {
          const lines = data.source.split("\n");
          const selected: string[] = [];
          let length = 0;
          for (const line of lines) { if (length + line.length + 1 > 16_000 - returnedCharacters) break; selected.push(line); length += line.length + 1; }
          if (!selected.length) return {ok: false, code: "script_line_too_large", error: "This script line exceeds the bounded read size. Update the Studio plugin and use startChar to read the line in fragments."};
          data.source = selected.join("\n"); data.endLine = chunkStart + selected.length - 1;
        }
        const chunkSource = String(data.source);
        observations.push({...data});
        returnedCharacters += chunkSource.length + 1;
        chunks.push(chunkSource);
        combined = { ...data, source: chunks.join("\n"), startLine, endLine: data.endLine };
        lastResult = r;
        if (data.partialLine || returnedCharacters >= 15_000 || typeof data.endLine !== "number" || data.endLine < chunkEnd) break;
        chunkStart = data.endLine + 1;
      }
      if (!lastResult || !combined) return { ok: false, error: "Studio returned no script lines." };
      const actualEnd = Number(combined.endLine ?? returnedEnd);
      const clipped = actualEnd < endLine && (totalLines === undefined || actualEnd < totalLines) || combined.partialLine === true;
      const result = { ...lastResult, data: { ...combined, requestedEndLine: endLine, clipped } };
      // A later chunk can be a long-line fragment. Track each chunk's coverage
      // independently instead of treating preceding complete lines as bytes of
      // that final fragment. Record only reads whose complete result is returned.
      for (const observation of observations) {
        observeScriptRead(bridge, context, String(p.path), observation, Number(p.startChar) || 1);
        if (observation.path && observation.path !== p.path) observeScriptRead(bridge, context, observation.path, observation, Number(p.startChar) || 1);
      }
      return toToolResult(result, (d) => {
        const data = d as { source?: unknown; startLine?: number; endLine?: number; totalLines?: number; path?: string };
        const source = String(data?.source ?? "");
        const scriptPath = String(p.path);
        let header: string;
        if (data?.startLine != null && data?.endLine != null) {
          header = `Source of ${scriptPath} (lines ${data.startLine}-${data.endLine} of ${data.totalLines ?? "?"}):\n`;
        } else {
          const lineCount = source.length === 0 ? 0 : source.split("\n").length;
          header = `Source of ${scriptPath} (${lineCount} line(s)):\n`;
        }
        const continuation = combined?.partialLine ? `\n[INCOMPLETE LINE FRAGMENT. ${combined.nextChar ? `Continue line ${actualEnd} at startChar=${combined.nextChar}.` : `End of this line; continue at line ${actualEnd + 1}.`} Do not use this as a complete source snapshot.]`
          : clipped ? `\n[Requested through line ${endLine}; continue at line ${actualEnd + 1} if needed.]` : "";
        return "__noTruncate__" + header + `sourceRevision: ${revision ?? "unavailable (update plugin)"}\n` + source + continuation;
      });
    },
  };

  const grep: Tool = {
    name: "grep",
    description:
      "Search the source of every script in the place for a plain-text " +
      "substring and return matching locations (path, line number, line text). " +
      "Use this to find where a symbol is defined or used across the whole game " +
      "instead of reading scripts one by one. Case-insensitive by default.",
    parameters: [
      {name: "cursor", type: "string", required: false, description: "nextCursor from the same grep query to retrieve the next page."},
      {
        name: "query",
        description: "Text to search for (plain substring, not a pattern).",
        required: true,
        type: "string",
      },
      {
        name: "path",
        description:
          "Optional dot path to limit the search to a subtree (default: entire game).",
        required: false,
        type: "string",
      },
      {
        name: "caseSensitive",
        description: "Match case exactly. Default false.",
        required: false,
        type: "boolean",
      },
      {
        name: "wholeWord",
        description:
          "Match whole identifiers only (so 'print' does not match 'sprint'). Default false.",
        required: false,
        type: "boolean",
      },
      {
        name: "maxResults",
        description: "Max matches to return (default 200). Lower this if output is too large.",
        required: false,
        type: "integer",
      },
    ],
    example: '{ "query": "WalkSpeed" }',
    execute: async (p, context): Promise<ToolResult> => {
      const params: Record<string, unknown> = { query: p.query };
      if (p.path != null) params.path = p.path;
      if (p.caseSensitive != null) params.caseSensitive = p.caseSensitive;
      if (p.wholeWord != null) params.wholeWord = p.wholeWord;
      if (p.maxResults != null) params.maxResults = p.maxResults;
      if (p.cursor != null) params.cursor = p.cursor;
      const r = await dispatch("grep", params, context);
      return toToolResult(r, (d) => formatGrep(String(p.query), d));
    },
  };

  const getPropertiesTree: Tool = {
    name: "get_properties_tree",
    description:
      "Return a subtree snapshot where EVERY node includes its full property " +
      "values (Size, Position, Color3, etc.). Use this instead of calling " +
      "get_properties repeatedly on each sibling — one call replaces many. " +
      "Ideal when the user references existing UI or a folder of parts and you " +
      "need to know the layout/values of the whole group at once. " +
      "Default maxNodes=100 keeps output manageable — scope to a specific subtree.",
    parameters: [
      { name: "properties", type: "array", required: false, schema: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 32 }, description: "Return only these properties on each node; e.g. Size, Color, __transform. Omit for all curated properties." },
      {
        name: "path",
        description: "Exact Studio dot path of the root, e.g. StarterGui.StaminaBar. For an @ pill, use its resolved path without @.",
        required: true,
        type: "string",
      },
      {
        name: "depth",
        description: "How many levels deep to traverse (default 3).",
        required: false,
        type: "integer",
      },
      {
        name: "maxNodes",
        description: "Max nodes to return (default 100). Scope to a subtree instead of raising this.",
        required: false,
        type: "integer",
      },
    ],
    example:
      '{ "path": "StarterGui.StaminaBar", "depth": 3 }',
    execute: async (p: ToolParams, context): Promise<ToolResult> => {
      const params: Record<string, unknown> = { path: p.path };
      if (p.depth != null) params.depth = p.depth;
      if (p.maxNodes != null) params.maxNodes = p.maxNodes;
      if (p.properties != null) params.properties = p.properties;
      const r = await dispatch("get_properties_tree", params, context);
      return toToolResult(r, (d) => `Properties tree of ${String(p.path)}:\n${formatPropsTree(d as TreeNode)}`);
    },
  };

  const listScripts: Tool = {name: "list_scripts", description: "Return a bounded inventory page of scripts under a root with exact paths, classes, line counts and source revisions. Follow nextCursor for large projects without reading every script's source into context.",
    parameters: [{name: "path", type: "string", required: false, description: "Root, default game."}, {name: "cursor", type: "string", required: false, description: "nextCursor from the same inventory."}, {name: "limit", type: "integer", required: false, description: "At most 50 entries per page."}],
    execute: async (params, context) => {
      const result = await dispatch("list_scripts", params, context);
      return toToolResult(result, (data) => JSON.stringify(data));
    }};
  return [getTree, getChildren, getProperties, getPropertiesTree, readScript, grep, listScripts].map((tool) => ({...tool, readOnly: true}));
}
