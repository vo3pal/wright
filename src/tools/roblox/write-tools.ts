import type { Tool, ToolExecutionContext, ToolResult } from "../../agent/types.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import { dropHeldRewrite, hasCompleteScriptRead, heldRewrite, holdRewrite, observeScriptRead, observeScriptWrite, observedRevision, unreadChangedRanges } from "./scriptObservations.js";
import { describeRules, planPatches, replaceLines, sameSource } from "./scriptPatch.js";
import type { UIState } from "../../agent/uiState.js";
import { toToolResult, commandMetadata, formatMutationVerification, formatOperationDetails, parseJsonParam, parseValueParam, extractPath, type EditGuard } from "./helpers.js";
import { normalizePropertyValue, normalizeUiPropertyValues } from "./propertyValues.js";

const SCRIPT_SOURCE_GUIDANCE =
  "Write readable multiline Luau and follow the existing script's style. " +
  "Source is saved exactly as supplied; this tool does not auto-format it.";

/** The source Studio saved, from the write result or a readback. */
async function savedSource(
  bridge: StudioTarget, path: string, data: unknown, context?: ToolExecutionContext,
): Promise<string | undefined> {
  const after = (data as { afterSource?: unknown } | undefined)?.afterSource;
  return typeof after === "string" ? after : captureSource(bridge, path, context, "after");
}

/** A readback that differs from what was sent is reported, not treated as an
 * unknown outcome: the write did happen. */
function readbackNote(path: string, expected: string, saved: string | undefined): string {
  if (saved === undefined) return `\nNote: Studio did not return the saved source of ${path}; re-read it before further edits.`;
  if (sameSource(saved, expected)) return "";
  return `\nNote: the source Studio saved for ${path} differs from what was sent (another edit or Studio normalization). Re-read it before further edits.`;
}

/**
 * Best-effort read of a script's current source before a write lands. The
 * desktop UI renders real before/after diffs from this snapshot;
 * it never reaches the model beyond the normal result display.
 */
async function captureSource(
  bridge: StudioTarget,
  path: string,
  context?: ToolExecutionContext,
  phase: "before" | "after" = "before",
): Promise<string | undefined> {
  try {
    const r = await bridge.dispatch("read_script", { path }, {
      signal: context?.signal,
      operationId: context
        ? `${context.sessionId}:${context.runId}:${context.toolCallId}:${phase}`
        : undefined,
    });
    if (!r.success) return undefined;
    const data = r.data as { source?: unknown } | undefined;
    return typeof data?.source === "string" ? data.source : undefined;
  } catch {
    return undefined;
  }
}

/** A script mutation must target a script that Studio can read right now.
 * A failed preview read is evidence of a stale path, not permission to write. */
async function inspectScriptBeforeMutation(
  bridge: StudioTarget,
  path: string,
  context?: ToolExecutionContext,
): Promise<{ ok: true; source: string; revision?: string } | { ok: false; error: string }> {
  try {
    const result = await bridge.dispatch("read_script", { path }, {
      signal: context?.signal,
      operationId: context
        ? `${context.sessionId}:${context.runId}:${context.toolCallId}:preflight`
        : undefined,
    });
    if (result.success) {
      const source = (result.data as { source?: unknown } | undefined)?.source;
      return typeof source === "string"
        ? { ok: true, source, revision: (result.data as {sourceRevision?: string}).sourceRevision }
        : { ok: false, error: `Studio did not return source for ${path}; the edit was not sent.` };
    }
    let suggestion = "";
    if (/instance not found/i.test(result.error ?? "")) {
      const name = path.split(/[./]/).filter(Boolean).at(-1);
      if (name) {
        try {
          const search = await bridge.dispatch("search_instances", { query: name, limit: 12 }, {
            signal: context?.signal,
          });
          const items = (search.data as { items?: unknown } | undefined)?.items;
          const paths = Array.isArray(items)
            ? items.filter((item): item is { path: string; className: string } =>
                !!item && typeof item === "object" &&
                typeof (item as { path?: unknown }).path === "string" &&
                ["Script", "LocalScript", "ModuleScript"].includes(String((item as { className?: unknown }).className)))
                .map((item) => item.path).slice(0, 5)
            : [];
          if (paths.length) suggestion = ` Possible scripts: ${paths.join(", ")}. Verify the intended path before editing.`;
        } catch { /* The original Studio error remains authoritative. */ }
      }
    }
    return {
      ok: false,
      error: `Cannot edit ${path}: ${result.error ?? "Studio could not read the target"}. The edit was not sent.${suggestion}`,
    };
  } catch (error) {
    return {
      ok: false,
      error: `Cannot verify ${path} before editing: ${error instanceof Error ? error.message : String(error)}. The edit was not sent.`,
    };
  }
}

/** Attach confirmed source snapshots for the UI diff. Raw tool parameters stay
 * redacted in public events; these snapshots are read back from Studio after
 * the mutation succeeds. */
function withScriptSources(
  data: unknown,
  previousSource: string | undefined,
  afterSource: string | undefined,
): unknown {
  if (previousSource === undefined && afterSource === undefined) return data;
  const base = data && typeof data === "object" ? data as Record<string, unknown> : {};
  return {
    ...base,
    ...(previousSource === undefined ? {} : { previousSource }),
    ...(afterSource === undefined ? {} : { afterSource }),
  };
}

function patchContext(source: string, old: string): string {
  const anchor = old.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length >= 8);
  if (!anchor) return "";
  const lines = source.split("\n");
  const matches = lines.flatMap((line, index) => line.trim() === anchor ? [index] : []);
  if (matches.length !== 1) return "";
  const start = Math.max(0, matches[0]! - 2);
  const end = Math.min(lines.length, matches[0]! + Math.max(5, old.split("\n").length + 2));
  return ` Current nearby lines:\n${lines.slice(start, end).map((line, index) => `${start + index + 1}: ${line}`).join("\n")}`;
}

/** A held rewrite shows the current lines it changes in whole lines, within a
 * budget that keeps the result under the 8,000-character tool-result cap. */
const HELD_LINES_CHARS = 6_000;

const describeRanges = (ranges: number[][]) =>
  ranges.map(([start, end]) => start === end ? `${start}` : `${start}-${end}`).join(", ");

function heldLines(source: string, ranges: number[][]): { text: string; shown: number[][]; omitted: number[][]; count: number } {
  const lines = source.split("\n");
  const shown: number[][] = [], omitted: number[][] = [], out: string[] = [];
  const add = (list: number[][], line: number) => {
    const last = list[list.length - 1];
    if (last && last[1] === line - 1) last[1] = line; else list.push([line, line]);
  };
  let used = 0, count = 0, full = false;
  for (const [start, end] of ranges) {
    for (let line = start!; line <= end!; line++) {
      count++;
      const text = `${line}: ${(lines[line - 1] ?? "").replace(/\r$/, "")}`;
      if (!full && used + text.length + 1 <= HELD_LINES_CHARS) { out.push(text); used += text.length + 1; add(shown, line); }
      else { full = true; add(omitted, line); }
    }
  }
  return { text: out.join("\n"), shown, omitted, count };
}

function withScanIssues(
  data: unknown,
  issues: { kind?: string; line?: number; message?: string }[],
): unknown {
  if (issues.length === 0) return data;
  const base = data && typeof data === "object" ? data as Record<string, unknown> : {};
  return { ...base, diagnostics: { issueCount: issues.length, issues } };
}

/** Structured scan + its model-facing formatting, from one bridge round-trip. */
type ScriptScanner = (
  scriptPath: string,
  context?: ToolExecutionContext,
  source?: string,
) => Promise<{ display: string; issues: { kind?: string; line?: number; message?: string }[] }>;

export function createWriteTools(
  bridge: StudioTarget,
  uiState: UIState | undefined,
  guardEditMode: EditGuard,
  scanScript: ScriptScanner,
): Tool[] {
  const dispatch = (
    command: string,
    params: Record<string, unknown>,
    context?: ToolExecutionContext,
  ) => bridge.dispatch(command, params, {
    signal: context?.signal,
    operationId: context ? `${context.sessionId}:${context.runId}:${context.toolCallId}` : undefined,
  });

  /** After a script write: a held rewrite of it is obsolete, and what the run
   * itself saved counts as read when the model knew the whole source. */
  const recordWrite = (
    context: ToolExecutionContext | undefined, paths: Array<string | undefined>,
    data: unknown, sent: string, saved: string | undefined, knownInFull: boolean,
  ) => {
    dropHeldRewrite(bridge, context, paths);
    if (knownInFull && saved !== undefined && sameSource(saved, sent)) {
      observeScriptWrite(bridge, context, paths, (data as { sourceRevision?: unknown } | undefined)?.sourceRevision, saved);
    }
  };

  const writeScript: Tool = {
    name: "write_script",
    description:
      "Replace the entire source of an existing script. " + SCRIPT_SOURCE_GUIDANCE,
    parameters: [
      { name: "path", description: "Exact Studio dot path of the script. For an @ pill, use its resolved path without @.", required: true, type: "string" },
      { name: "source", description: "Full new Luau source, including indentation, line breaks, and blank lines between sections. Omit it only with useHeldSource.", required: false, type: "string", allowEmpty: true },
      { name: "useHeldSource", description: "true to save the rewrite Wright held back from your last write_script to this path; send path only.", required: false, type: "boolean" },
      { name: "expectedRevision", description: "Optional sourceRevision from read_script. Filled in automatically from your last read of this script in this run.", required: false, type: "string" },
    ],
    example:
      '{ "path": "ServerScriptService.Main", "source": "print(\"hello\")\n" }',
    validate: (p) => p.useHeldSource === true
      ? p.source !== undefined ? "Send source or useHeldSource, not both. useHeldSource takes the path only." : null
      : typeof p.source === "string" ? null : "source is required: the full new Luau source (or useHeldSource: true to save a held rewrite).",
    execute: async (p, context): Promise<ToolResult> => {
      const guard = await guardEditMode(context?.signal);
      if (guard) return guard;

      const path = String(p.path);
      const held = p.useHeldSource === true && context ? heldRewrite(bridge, context, path) : undefined;
      if (p.useHeldSource === true && !held) {
        return { ok: false, code: "no_held_source", error: `No rewrite of ${path} is held in this run. Send the full source with write_script.` };
      }
      const source = held ? held.source : String(p.source);
      const inspected = await inspectScriptBeforeMutation(bridge, path, context);
      if (!inspected.ok) return { ok: false, code: "script_target_unverified", error: inspected.error };
      // Fill in the revision from this run's last read.
      const revision = held ? held.revision : typeof p.expectedRevision === "string" && p.expectedRevision
        ? p.expectedRevision : context ? observedRevision(bridge, context, path) : undefined;
      const empty = inspected.source.trim().length === 0;
      if (!empty && context && inspected.revision) {
        // Every line the rewrite changes must have been seen. When some were
        // not, the rewrite is held rather than refused: the model sees those
        // lines here and saves it with one short call, never resending it.
        const unseen = hasCompleteScriptRead(bridge, context, path, inspected.revision)
          ? [] : unreadChangedRanges(bridge, context, path, inspected.revision, inspected.source, source);
        if (unseen.length > 0) {
          const lines = heldLines(inspected.source, unseen);
          holdRewrite(bridge, context, path, inspected.revision, source);
          const totalLines = inspected.source.split("\n").length;
          for (const [startLine, endLine] of lines.shown) {
            observeScriptRead(bridge, context, path, { sourceRevision: inspected.revision, totalLines, startLine, endLine });
          }
          const count = `${lines.count} line${lines.count === 1 ? "" : "s"}`;
          return {
            ok: false,
            code: "rewrite_held",
            error: `Held, not saved yet: this rewrite changes ${count} of ${path} that had not been read. Nothing is lost.\n\n` +
              (revision && revision !== inspected.revision ? `${path} changed in Studio after your last read, so the lines below are its current version. ` : "") +
              `To save the rewrite exactly as you sent it, call write_script with {"path": ${JSON.stringify(path)}, "useHeldSource": true} and no source. ` +
              "If a line below must stay, send a new source instead, or save the held one and put those lines back with patch_script." +
              (lines.omitted.length ? ` Lines ${describeRanges(lines.omitted)} are not shown here (too long for one result): read them with read_script first, then save.` : "") +
              (lines.text ? `\n\nCurrent lines this rewrite changes or removes:\n${lines.text}` : ""),
            data: { path, previousSource: inspected.source },
          };
        }
      } else if (!empty) {
        if (!revision) return {ok: false, code: "unread_script", error: `Read ${path} with read_script before replacing it, so its current content is not lost. For a small change, patch_script is simpler.`};
        if (revision !== inspected.revision) return {ok: false, code: "stale_script_revision", error: `${path} changed since you read it (someone or something edited it). Read it again, keep those changes, and retry.`};
      }
      const previousSource = inspected.source;
      context?.reportScriptBeforeSource?.(previousSource);
      const r = await dispatch("write_script", { path: p.path, source, expectedSource: previousSource }, context);
      if (!r.success) {
        return toToolResult(r, () => "");
      }
      const studioSource = await savedSource(bridge, path, r.data, context);
      recordWrite(context, [path, (r.data as { path?: string } | undefined)?.path], r.data, source, studioSource, true);
      uiState?.addScript(path, "written");
      const scan = await scanScript(path, context, studioSource ?? source);
      return {
        ok: true,
        display: `Wrote source to ${path}.${readbackNote(path, source, studioSource)}${scan.display}${formatOperationDetails(r)}`,
        data: withScanIssues(withScriptSources(r.data, previousSource, studioSource), scan.issues),
        operation: commandMetadata(r),
      };
    },
  };

  const createScript: Tool = {
    name: "create_script",
    description:
      "Create a new Script, LocalScript, or ModuleScript under a parent and " +
      "set its source. " + SCRIPT_SOURCE_GUIDANCE,
    parameters: [
      { name: "parentPath", description: "Exact Studio dot path of the parent. For an @ pill, use its resolved path without @.", required: true, type: "string" },
      { name: "name", description: "Name for the new script.", required: true, type: "string" },
      {
        name: "scriptType",
        description: "Which script class to create.",
        required: true,
        type: "enum",
        enumValues: ["Script", "LocalScript", "ModuleScript"],
      },
      { name: "source", description: "Initial Luau source, including indentation, line breaks, and blank lines between sections.", required: false, type: "string", allowEmpty: true },
    ],
    execute: async (p, context): Promise<ToolResult> => {
      const guard = await guardEditMode(context?.signal);
      if (guard) return guard;

      const r = await dispatch("create_script", {
        parentPath: p.parentPath,
        name: p.name,
        scriptType: p.scriptType,
        source: p.source ?? "",
      }, context);
      if (!r.success) {
        return toToolResult(r, (d) => `Created script at ${extractPath(d)}.`);
      }
      const createdPath = extractPath(r.data);
      const studioSource = await savedSource(bridge, createdPath, r.data, context);
      recordWrite(context, [createdPath], r.data, String(p.source ?? ""), studioSource, true);
      uiState?.addScript(createdPath, "created");
      const scan = await scanScript(createdPath, context, studioSource ?? String(p.source ?? ""));
      return {
        ok: true,
        display: `Created script at ${createdPath}.${readbackNote(createdPath, String(p.source ?? ""), studioSource)}${scan.display}${formatOperationDetails(r)}`,
        data: withScanIssues(withScriptSources(r.data, undefined, studioSource), scan.issues),
        operation: commandMetadata(r),
      };
    },
  };

  const patchScript: Tool = {
    name: "patch_script",
    description:
      "Change part of an existing script. Either send old=\"current text\" and new=\"replacement\" " +
      '(or patches=[{"old","new"}] for several edits), or replace a line range with startLine, endLine and new. ' +
      "old is matched exactly first, then ignoring trailing whitespace, then ignoring indentation; it must match " +
      "one place only. If any pair fails, nothing is saved. " + SCRIPT_SOURCE_GUIDANCE,
    parameters: [
      { name: "path", description: "Exact Studio dot path of the script. For an @ pill, use its resolved path without @.", required: true, type: "string" },
      { name: "old", description: "For one edit: exact current text copied from read_script.", required: false, type: "string" },
      { name: "new", description: "For one edit: readable replacement text. Include indentation and blank lines; expand block/callback bodies over multiple lines. Only old must match existing formatting exactly.", required: false, type: "string", allowEmpty: true },
      {
        name: "patches",
        description: 'For several edits only: native JSON array of {"old","new"} pairs. old is exact current text; new is readable multiline Luau with indentation and section spacing. Do not stringify.',
        required: false,
        type: "array",
      },
      { name: "startLine", description: "For a line-range edit: first line to replace (1-indexed). Use with endLine and new; best for large files.", required: false, type: "integer" },
      { name: "endLine", description: "For a line-range edit: last line to replace (inclusive). endLine = startLine - 1 inserts before startLine.", required: false, type: "integer" },
      { name: "expectedRevision", description: "Optional sourceRevision from read_script; filled in from your last read. A line-range edit is refused if the script changed since.", required: false, type: "string" },
    ],
    execute: async (p, context): Promise<ToolResult> => {
      const guard = await guardEditMode(context?.signal);
      if (guard) return guard;

      const path = String(p.path);
      // Line-range edit: replace startLine..endLine with new.
      if (p.startLine != null || p.endLine != null) {
        if (typeof p.new !== "string" || p.old != null || p.patches != null) {
          return { ok: false, error: "A line-range edit takes startLine, endLine and new only." };
        }
        const inspected = await inspectScriptBeforeMutation(bridge, path, context);
        if (!inspected.ok) return { ok: false, code: "script_target_unverified", error: inspected.error };
        const revision = typeof p.expectedRevision === "string" && p.expectedRevision
          ? p.expectedRevision : context ? observedRevision(bridge, context, path) : undefined;
        if (!revision) return { ok: false, code: "unread_script", error: `Read the lines you are replacing in ${path} with read_script first, so the line numbers are current.` };
        if (revision !== inspected.revision) return { ok: false, code: "stale_script_revision", error: `${path} changed since you read it, so the line numbers may have moved. Read it again and retry.` };
        const startLine = Number(p.startLine);
        const endLine = p.endLine == null ? startLine : Number(p.endLine);
        const replaced = replaceLines(inspected.source, startLine, endLine, String(p.new));
        if (!replaced.ok) return { ok: false, code: "invalid_line_range", error: replaced.error };
        context?.reportScriptBeforeSource?.(inspected.source);
        const knownInFull = !!context && hasCompleteScriptRead(bridge, context, path, revision);
        const r = await dispatch("write_script", { path: p.path, source: replaced.source, expectedSource: inspected.source }, context);
        if (!r.success) return toToolResult(r, () => "");
        const studioSource = await savedSource(bridge, path, r.data, context);
        recordWrite(context, [path, (r.data as { path?: string } | undefined)?.path], r.data, replaced.source, studioSource, knownInFull);
        uiState?.addScript(path, "patched");
        const scan = await scanScript(path, context, studioSource ?? replaced.source);
        return {
          ok: true,
          display: `Replaced lines ${startLine}-${endLine} of ${path}.${readbackNote(path, replaced.source, studioSource)}${scan.display}${formatOperationDetails(r)}`,
          data: withScanIssues(withScriptSources(r.data, inspected.source, studioSource), scan.issues),
          operation: commandMetadata(r),
        };
      }
      const single = typeof p.old === "string" || typeof p.new === "string";
      if (single && (typeof p.old !== "string" || typeof p.new !== "string" || p.patches != null)) {
        return { ok: false, error: "Use both old and new for one edit, or patches for a batch; do not mix them." };
      }
      const parsed = single
        ? { ok: true as const, value: [{ old: p.old, new: p.new }] }
        : parseJsonParam(p.patches, "patches");
      if (!parsed.ok) return { ok: false, error: parsed.error };
      const patches =
        Array.isArray(parsed.value) &&
        parsed.value.length > 0 &&
        parsed.value.every(
          (patch): patch is { old: string; new: string } =>
            typeof patch === "object" &&
            patch !== null &&
            typeof (patch as { old?: unknown }).old === "string" &&
            typeof (patch as { new?: unknown }).new === "string",
        )
          ? parsed.value
          : undefined;
      if (!patches) return { ok: false, error: "Provide old and new strings for one edit, or a nonempty patches array of {old,new} pairs." };
      const inspected = await inspectScriptBeforeMutation(bridge, String(p.path), context);
      if (!inspected.ok) return { ok: false, code: "script_target_unverified", error: inspected.error };
      const previousSource = inspected.source;
      context?.reportScriptBeforeSource?.(previousSource);
      const planned = planPatches(previousSource, patches);
      if (!planned.ok) {
        const why = planned.reason === "ambiguous"
          ? "matches more than one place; include a few more surrounding lines so it is unique"
          : planned.reason === "empty" ? "has an empty old text" : "was not found, even ignoring whitespace and indentation";
        return {
          ok: false,
          code: "patch_text_mismatch",
          error: `Patch ${planned.failedIndex + 1}/${patches.length} for ${path} ${why}. No edit was sent. Read the current lines and resend the complete patch list, or use startLine/endLine.${patchContext(planned.source, patches[planned.failedIndex]!.old)}`,
          data: { path: p.path, previousSource },
        };
      }
      // The host has already located every patch, so send the planned source
      // as one conflict-checked write.
      const knownInFull = !!context && !!inspected.revision && hasCompleteScriptRead(bridge, context, path, inspected.revision);
      const r = await dispatch("write_script", { path: p.path, source: planned.source, expectedSource: previousSource }, context);
      if (!r.success) {
        return toToolResult(r, () => "");
      }
      const studioSource = await savedSource(bridge, path, r.data, context);
      recordWrite(context, [path, (r.data as { path?: string } | undefined)?.path], r.data, planned.source, studioSource, knownInFull);
      uiState?.addScript(path, "patched");
      const scan = await scanScript(path, context, studioSource ?? planned.source);
      return {
        ok: true,
        display: `Patched ${path}.${describeRules(planned.rules)}${readbackNote(path, planned.source, studioSource)}${scan.display}${formatOperationDetails(r)}`,
        data: withScanIssues(withScriptSources(r.data, previousSource, studioSource), scan.issues),
        operation: commandMetadata(r),
      };
    },
  };

  const createInstance: Tool = {
    name: "create_instance",
    description:
      "Create a new instance of `className` under a parent. `properties` is an " +
      "optional JSON object and `attributes` sets Roblox attributes in the same " +
      "undo recording. It always creates a new instance (Roblox allows duplicate names); " +
      "use existingBehavior='skip' to reuse a same-name child that already matches, or " +
      "'error' to require a unique name. " +
      "Roblox datatypes use the tagged form, e.g. " +
      '{"Size":{"__type":"Vector3","x":4,"y":1,"z":2}}. ' +
      'Shorthand arrays also work: {"Size":[4,1,2]}, {"Color":[255,0,0]}, ' +
      '{"Position":[0,0,0.1,0]} for UDim2. UI must use Scale only, with zero offsets. String enum values like ' +
      '"GothamBold" for Font are also resolved automatically. BasePart Position and Orientation accept [x,y,z] (studs/degrees); CFrame accepts {"__type":"CFrame","position":[x,y,z],"rotation":[rx,ry,rz]}.',
    parameters: [
      { name: "className", description: "Roblox class, e.g. Part, Folder, Model.", required: true, type: "string" },
      { name: "parentPath", description: "Verified parent path returned by Studio (dot or canonical slash path).", required: true, type: "string" },
      { name: "properties", description: "Optional native JSON object of properties.", required: false, type: "object" },
      { name: "attributes", description: "Optional native JSON object of Roblox attributes.", required: false, type: "object" },
      {
        name: "existingBehavior",
        description: "create (default): always create; skip: reuse one child matching name, class, requested properties and attributes; error: reject any same-name child.",
        required: false,
        type: "enum",
        enumValues: ["skip", "error", "create"],
      },
    ],
    example:
      '{ "className": "Part", "parentPath": "Workspace", "properties": { "Name": "Platform", "Anchored": true, "Size": [4,1,2], "Color": [255,0,0] } }',
    validate: (p) => {
      const parsed = parseJsonParam(p.properties, "properties");
      if (!parsed.ok) return parsed.error;
      if (parsed.value && typeof parsed.value === "object" && "Source" in parsed.value)
        return "properties.Source is not allowed. Use create_script for script source.";
      if (parsed.value && typeof parsed.value === "object" && !Array.isArray(parsed.value))
        return normalizeUiPropertyValues(parsed.value as Record<string, unknown>, String(p.className)).error ?? null;
      return null;
    },
    execute: async (p, context): Promise<ToolResult> => {
      const guard = await guardEditMode(context?.signal);
      if (guard) return guard;

      const parsed = parseJsonParam(p.properties, "properties");
      if (!parsed.ok) return { ok: false, error: parsed.error };
      const parsedAttributes = parseJsonParam(p.attributes, "attributes");
      if (!parsedAttributes.ok) return { ok: false, error: parsedAttributes.error };
      const normalized = normalizeUiPropertyValues((parsed.value ?? {}) as Record<string, unknown>, String(p.className));
      if (normalized.error) return {ok:false,code:"invalid_property",error:normalized.error};
      const props = normalized.props;
      const attributes = (parsedAttributes.value ?? {}) as Record<string, unknown>;
      const r = await dispatch("create_instance", {
        className: p.className,
        parentPath: p.parentPath,
        properties: props,
        attributes,
        existingBehavior: p.existingBehavior ?? "create",
      }, context);
      if (!r.success) {
        return toToolResult(r, (d) => `Created ${String(p.className)} at ${extractPath(d)}.`);
      }
      const creationData = r.data as { created?: boolean; skipped?: boolean };
      if (creationData?.created !== false) {
        uiState?.addCreation(extractPath(r.data), String(p.className));
      }
      const propsSummary = Object.entries(props)
        .filter(([k]) => k !== "Parent")
        .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
        .join(", ");
      const propDisplay = propsSummary ? `\n  Properties: ${propsSummary}` : "";
      const attributeSummary = Object.entries(attributes)
        .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
        .join(", ");
      const attributeDisplay = attributeSummary ? `\n  Attributes: ${attributeSummary}` : "";
      const outcome = creationData?.skipped ? "Skipped existing" : "Created";
      return {
        ok: true,
        display: `${outcome} ${String(p.className)} at ${extractPath(r.data)}.${propDisplay}${attributeDisplay}${formatMutationVerification(r.data)}${formatOperationDetails(r)}`,
        data: r.data,
        operation: commandMetadata(r),
      };
    },
  };

  const setProperty: Tool = {
    name: "set_property",
    description:
      "Set one property on an instance. Pass value as native JSON: true for a " +
      "boolean, 5 for a number, or [1,0,0.1,0] for Size/Position (UDim2). " +
      "UI must use Scale only: [xScale,0,yScale,0] or [scale,0] for UDim. Never wrap it in {item:...}. For Color3, " +
      'use "#RRGGBB" or {rgb:[255,0,0]}. UIStroke uses property Color; text uses TextColor3; GUI backgrounds use BackgroundColor3. Color3 is a value type. String enum values like "GothamBold" for Font also work.',
    parameters: [
      { name: "path", description: "Exact Studio dot path of the instance. For an @ pill, use its resolved path without @.", required: true, type: "string" },
      { name: "property", description: "Property name, e.g. Anchored.", required: true, type: "string" },
      {
        name: "value",
        description: "Any native JSON value: string, number, boolean, array, or object. Do not stringify arrays or objects.",
        required: true,
        type: "json",
      },
    ],
    example:
      '{ "path": "Workspace.Platform", "property": "Anchored", "value": true }',
    validate: (p) => p.property === "Source"
      ? "set_property cannot edit Source. Use write_script or patch_script."
      : normalizePropertyValue(String(p.property), parseValueParam(p.value)).error ?? null,
    execute: async (p, context): Promise<ToolResult> => {
      const guard = await guardEditMode(context?.signal);
      if (guard) return guard;

      const r = await dispatch("set_property", {
        path: p.path,
        property: p.property,
        value: normalizePropertyValue(String(p.property), parseValueParam(p.value)).value,
      }, context);
      if (r.success && p.property === "Name") uiState?.movePath(String(p.path), extractPath(r.data));
      return toToolResult(r, (d) =>
        `Set ${String((d as {property?: string})?.property ?? p.property)} on ${String(p.path)}.${formatMutationVerification(d)}`,
      );
    },
  };

  const reparentInstance: Tool = {
    name: "reparent_instance",
    description:
      "Move an existing instance (and all its descendants) under a new parent, " +
      "optionally renaming it. Use this instead of delete+recreate " +
      "when restructuring hierarchies. Returns the instance's new path.",
    parameters: [
      { name: "path", description: "Dot path of the instance to move.", required: true, type: "string" },
      { name: "newParentPath", description: "Dot path of the new parent.", required: true, type: "string" },
      { name: "newName", description: "Optional new name for the moved instance.", required: false, type: "string" },
    ],
    example:
      '{ "path": "StarterGui.OldMenu.Header", "newParentPath": "StarterGui.MainMenu" }',
    execute: async (p, context): Promise<ToolResult> => {
      const guard = await guardEditMode(context?.signal);
      if (guard) return guard;

      const r = await dispatch("reparent_instance", {
        path: p.path,
        newParentPath: p.newParentPath,
        newName: p.newName,
      }, context);
      if (r.success) uiState?.movePath(String(p.path), extractPath(r.data));
      return toToolResult(
        r,
        (d) => `Moved ${String(p.path)} → ${extractPath(d)}.`,
      );
    },
  };

  const deleteInstance: Tool = {
    name: "delete_instance",
    description: "Delete an instance (and its descendants) by path.",
    parameters: [
      { name: "path", description: "Dot path of the instance to delete.", required: true, type: "string" },
    ],
    execute: async (p, context): Promise<ToolResult> => {
      const guard = await guardEditMode(context?.signal);
      if (guard) return guard;

      const r = await dispatch("delete_instance", { path: p.path }, context);
      if (r.success) uiState?.removePath(String(p.path));
      return toToolResult(r, () => `Deleted ${String(p.path)}.`);
    },
  };

  return [writeScript, createScript, patchScript, createInstance, setProperty, reparentInstance, deleteInstance];
}
