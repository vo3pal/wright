import type { Tool, ToolParams, ToolResult } from "../../agent/types.js";
import { formatSearch, pageText, renderEntry } from "./format.js";
import { SEARCH_KINDS, resolveName, searchDocs, type SearchKind } from "./search.js";
import { DocsError } from "./sources.js";
import type { RobloxDocsStore } from "./store.js";

export { RobloxDocsStore } from "./store.js";

function failure(error: unknown, signal?: AbortSignal): ToolResult {
  if (signal?.aborted) return { ok: false, error: "Docs lookup cancelled.", code: "cancelled" };
  const code = error instanceof DocsError ? error.code : "docs_unavailable";
  return { ok: false, code, error: `Roblox docs unavailable: ${(error as Error)?.message ?? error}. Use your own knowledge carefully, or search_devforum if available.` };
}

const int = (value: unknown, fallback: number, min: number, max: number): number => {
  const n = typeof value === "number" ? Math.trunc(value) : Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

export function createRobloxDocsTools(store: RobloxDocsStore, outputBudget = 8000): Tool[] {
  const budget = Math.max(2000, Math.min(outputBudget, 12_000));
  return [
    {
      name: "search_roblox_docs",
      readOnly: true,
      description: "Search the official Roblox engine API reference (every class, property, method, event, enum, data type, Luau library and global) plus the creator-docs how-to guides. Auto-synced with the latest Roblox client. Accepts exact names (\"TweenService:Create\", \"Enum.KeyCode\", \"CFrame.lookAt\", \"workspace:Raycast\") or plain intents (\"detect when player touches part\", \"save player data\"). Returns ranked one-line signatures with summaries; then read_roblox_docs for full details. Fast and local after the first sync — use it freely whenever you are unsure of an API name, signature, parameter order, return type, enum value or whether something is deprecated.",
      example: 'search_roblox_docs({"query":"tween part color"})',
      parameters: [
        { name: "query", type: "string", required: true, description: "API name or what you want to do, 1–200 characters. Examples: \"TweenInfo.new\", \"Humanoid died\", \"raycast ignore character\", \"Enum.EasingStyle\", \"get mouse position on screen\"." },
        { name: "kind", type: "enum", required: false, enumValues: [...SEARCH_KINDS], description: "Narrow results: class, member (any property/method/event/function), property, method, event, enum, datatype, library, guide (how-to articles with full example code). Default any." },
        { name: "limit", type: "integer", required: false, description: "Results per page, 1–20, default 8." },
        { name: "page", type: "integer", required: false, description: "Next page of the same results, 1–10." },
        { name: "includeDeprecated", type: "boolean", required: false, description: "Include deprecated APIs (hidden by default so you write current code)." },
      ],
      validate: (params: ToolParams) => {
        const query = typeof params.query === "string" ? params.query.trim() : "";
        if (!query || query.length > 200) return "query must be 1–200 characters, e.g. \"TweenService:Create\" or \"detect touch on part\".";
        if (params.kind !== undefined && !SEARCH_KINDS.includes(params.kind as SearchKind)) return `kind must be one of ${SEARCH_KINDS.join(", ")}.`;
        return null;
      },
      execute: async (params, context) => {
        try {
          const index = await store.ready(context?.signal);
          const query = String(params.query).trim();
          const limit = int(params.limit, 8, 1, 20);
          const page = int(params.page, 1, 1, 10);
          const hits = searchDocs(index, query, (params.kind as SearchKind | undefined) ?? "any", params.includeDeprecated === true);
          const display = formatSearch(index, query, hits, limit, (page - 1) * limit, store.status().downloadedAt);
          return { ok: true, display, data: { version: index.version, total: hits.length, results: hits.slice((page - 1) * limit, page * limit).map(hit => ({ id: hit.entry.id, kind: hit.entry.kind, summary: hit.entry.summary })) } };
        } catch (error) { return failure(error, context?.signal); }
      },
    },
    {
      name: "read_roblox_docs",
      readOnly: true,
      description: "Read the full official Roblox documentation for one API or guide: description and caveats, exact typed signature (every overload), parameters with defaults, return types, tags (Yields, ReadOnly, Deprecated, security), thread safety, code sample, and for classes/enums/data types the complete member or item list with inherited members. Guides (guide:… ids) return the article text with example code; long output prints an exact continuation call.",
      example: 'read_roblox_docs({"name":"TweenService:Create"})',
      parameters: [
        { name: "name", type: "string", required: true, description: "Exact id from search_roblox_docs, or a known name: \"Workspace:Raycast\", \"BasePart.Touched\", \"Part.Anchored\" (inherited members resolve), \"Enum.EasingStyle\", \"CFrame.new\", \"task.wait\", \"Players\", \"guide:workspace/raycasting\", or a create.roblox.com/docs link." },
        { name: "offset", type: "integer", required: false, description: "Character offset to continue a long page, as printed by the previous read." },
        { name: "includeDeprecated", type: "boolean", required: false, description: "Also list deprecated members/items." },
      ],
      validate: (params: ToolParams) => {
        const name = typeof params.name === "string" ? params.name.trim() : "";
        return name && name.length <= 300 ? null : "name is required, e.g. \"TweenService:Create\" or an id from search_roblox_docs.";
      },
      execute: async (params, context) => {
        try {
          const index = await store.ready(context?.signal);
          const name = String(params.name).trim();
          const { entry, suggestions } = resolveName(index, name);
          if (!entry) {
            return { ok: false, code: "docs_not_found", error: `No Roblox API or guide named "${name}".${suggestions.length ? ` Closest: ${suggestions.map(s => s.id).join(", ")}.` : ""} Use search_roblox_docs to find the exact id.` };
          }
          const text = await renderEntry({ index, includeDeprecated: params.includeDeprecated === true, page: path => store.page(path, context?.signal) }, entry);
          const alsoNote = suggestions.length ? `\n\n(Also matches: ${suggestions.slice(0, 5).map(s => s.id).join(", ")})` : "";
          const display = pageText(text + alsoNote, entry.id, int(params.offset, 0, 0, 10_000_000), budget);
          return { ok: true, display, data: { id: entry.id, kind: entry.kind, version: index.version } };
        } catch (error) { return failure(error, context?.signal); }
      },
    },
  ];
}
