import { createHash, randomUUID } from "node:crypto";
import type { AgentEvent } from "../agent/agent.js";
import type { CommandResult, RevertRecord, RevertRow, RevertStatus, RevertTarget } from "../bridge/protocol.js";
import type { PersistedThreadEvent, RewindAction, RewindItem, RewindPreview, RewindScope, RewindStudioState } from "./protocol.js";

export interface RewindStudio {
  dispatch(command: string, params: Record<string, unknown>, options?: { operationId?: string; timeoutMs?: number }): Promise<CommandResult>;
}

export interface Change {
  id: string;
  runId: string;
  toolCallId: string;
  tool: string;
  sequence: number;
  record?: RevertRecord;
  previousSource?: string;
  afterSource?: string;
  unsupportedReason?: string;
}

interface SourceEdit {
  change: Change;
  record: Extract<RevertRecord, { kind: "source" }>;
  previousSource: string;
  afterSource: string;
}

interface ScriptWrite { path: string; write: string; expected: string }
interface HeldScriptGroup { key: string; path: string; records: Array<Extract<RevertRecord, { kind: "source" }>>; edits: SourceEdit[] }

export interface RewindPlan {
  records: RevertRecord[];
  expected: RevertStatus[];
  scriptWrites: ScriptWrite[];
  heldScripts: HeldScriptGroup[];
  undoCount: number;
}

export function sameScriptText(a: string, b: string): boolean {
  return a.replace(/\r\n/g, "\n").replace(/\n+$/u, "") === b.replace(/\r\n/g, "\n").replace(/\n+$/u, "");
}

export function runOrder(events: readonly PersistedThreadEvent[]): string[] {
  const seen = new Set<string>();
  const order: string[] = [];
  const add = (runId: string | undefined): void => {
    if (!runId || seen.has(runId)) return;
    seen.add(runId);
    order.push(runId);
  };
  for (const event of events) {
    if (event.kind === "user" || event.kind === "studio") add(event.runId);
    else if (event.kind === "agent") add(event.event.runId);
  }
  return order;
}

export function runsInScope(events: readonly PersistedThreadEvent[], runId: string, scope: RewindScope): string[] | null {
  const order = runOrder(events);
  const index = order.indexOf(runId);
  if (index < 0) return null;
  return scope === "turn" ? [runId] : order.slice(index);
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const dataOf = (result: unknown): Record<string, unknown> =>
  result && typeof result === "object" ? result as Record<string, unknown> : {};
const SCRIPT_CLASSES = new Set(["Script", "LocalScript", "ModuleScript"]);
const GENERATOR_TOOLS = new Set(["generate_mesh", "generate_material", "generate_animation"]);
const SCRIPT_EDIT_TOOLS = new Set(["write_script", "patch_script"]);

function sameScriptTarget(a: RevertTarget, b: RevertTarget): boolean {
  if (a.token && b.token) return a.token === b.token;
  return a.path === b.path;
}

function isScriptTarget(target: RevertTarget | undefined): boolean {
  return !!target?.className && SCRIPT_CLASSES.has(target.className);
}

function legacyRecord(name: string, params: Record<string, unknown>, data: Record<string, unknown>): RevertRecord | null {
  const path = typeof data.path === "string" ? data.path : undefined;
  const className = typeof data.className === "string" ? data.className : undefined;
  if (SCRIPT_EDIT_TOOLS.has(name) && typeof data.previousSource === "string" && typeof data.afterSource === "string" && path) {
    return { kind: "source", target: { path, ...(className ? { className } : {}) } };
  }
  if (name === "create_script" && typeof data.afterSource === "string" && path) {
    return { kind: "create", target: { path, ...(className ? { className } : {}) } };
  }
  if (name === "create_instance" && data.created === true && path) {
    return { kind: "create", target: { path, className: String(params.className ?? className ?? "") } };
  }
  return null;
}

export function collectChanges(events: readonly PersistedThreadEvent[], runIds: ReadonlySet<string>): Change[] {
  const changes: Change[] = [];
  let sequence = 0;
  for (const event of events) {
    if (event.kind !== "agent" || event.event.type !== "tool_end" || !runIds.has(event.event.runId)) continue;
    sequence += 1;
    const agentEvent = event.event as Extract<AgentEvent, { type: "tool_end" }>;
    const name = agentEvent.name;
    const params = agentEvent.params ?? {};
    const result = agentEvent.result;
    const data = dataOf(result.data);
    const base = {
      runId: agentEvent.runId,
      toolCallId: agentEvent.toolCallId,
      tool: name,
      sequence,
      ...(typeof data.previousSource === "string" ? { previousSource: data.previousSource } : {}),
      ...(typeof data.afterSource === "string" ? { afterSource: data.afterSource } : {}),
    };
    if (result.ok && Array.isArray(data.revert)) {
      (data.revert as RevertRecord[]).forEach((raw, index) => {
        const record = clone(raw);
        const change: Change = { ...base, id: `${agentEvent.runId}:${agentEvent.toolCallId}:${index}`, record };
        if (record.kind === "source" && typeof data.previousSource !== "string") {
          change.unsupportedReason = "Wright has no copy of the earlier text";
        }
        changes.push(change);
      });
      continue;
    }
    if (result.ok) {
      const synthesized = legacyRecord(name, params, data);
      if (synthesized) {
        changes.push({ ...base, id: `${agentEvent.runId}:${agentEvent.toolCallId}:0`, record: synthesized });
        continue;
      }
    }
    const undo = result.operation?.undo;
    const committed = !!undo && typeof undo === "object" && (undo as { outcome?: unknown }).outcome === "committed";
    if (result.ok && (committed || GENERATOR_TOOLS.has(name))) {
      changes.push({ ...base, id: `${agentEvent.runId}:${agentEvent.toolCallId}:0`, unsupportedReason: "Wright has no record of what this changed" });
    } else if (!result.ok && result.indeterminate === true) {
      changes.push({ ...base, id: `${agentEvent.runId}:${agentEvent.toolCallId}:0`, unsupportedReason: "It may not have finished, so Wright cannot tell what it changed" });
    }
  }

  for (const change of changes) {
    if (change.record?.kind !== "create" || !isScriptTarget(change.record.target)) continue;
    let source: string | undefined;
    for (const candidate of changes) {
      if (!candidate.afterSource || !candidate.record) continue;
      if (sameScriptTarget(candidate.record.target, change.record.target)) source = candidate.afterSource;
    }
    if (source !== undefined) change.record = { ...change.record, source };
  }
  return changes;
}

function targetKey(target: RevertTarget | undefined, livePath?: string): string {
  return target?.token ? `token:${target.token}` : `path:${livePath ?? target?.path ?? ""}`;
}

function actionOf(record: RevertRecord): RewindAction {
  if (record.kind === "create") return "created";
  if (record.kind === "delete") return "deleted";
  if (record.kind === "move") {
    const sameParent = record.fromParent.token && record.toParent.token
      ? record.fromParent.token === record.toParent.token
      : record.fromParent.path === record.toParent.path;
    return sameParent && record.fromName !== record.toName ? "renamed" : "moved";
  }
  if (record.kind === "source") return "edited";
  return "changed";
}

function stateOf(row: RevertRow): { state: RewindItem["state"]; reason?: string } {
  if (row.status === "ok" || row.status === "held") return { state: "undo" };
  if (row.status === "done") return { state: "done" };
  if (row.status === "changed") return { state: "changed", reason: row.reason ?? "It was changed since" };
  return { state: "gone", reason: row.reason ?? "It no longer exists" };
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

function propertyChainState(
  records: Array<Extract<RevertRecord, { kind: "property" }>>,
  rows: RevertRow[],
): { state: RewindItem["state"]; reason?: string } {
  let overlayKnown = false;
  let overlay: unknown;
  let liveKnown = false;
  let live: unknown;
  let transformed = false;
  let consistent = true;
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index]!;
    const status = rows[index]?.status;
    if (status === "ok" || status === "done") {
      const required = status === "ok" ? record.after : record.before;
      if (!overlayKnown) {
        overlayKnown = true;
        overlay = required;
        if (!transformed) {
          liveKnown = true;
          live = required;
        }
      } else if (!sameValue(overlay, required)) {
        consistent = false;
        break;
      }
      if (status === "ok") {
        overlay = record.before;
        transformed = true;
      }
    } else if (status !== "changed") {
      consistent = false;
      break;
    }
  }
  if (consistent && liveKnown) {
    if (sameValue(live, records[0]!.before)) return { state: "done" };
    for (let index = records.length - 1; index >= 0; index--) {
      if (sameValue(live, records[index]!.after)) return { state: "undo" };
    }
    return { state: "changed", reason: `${records[0]!.property} was changed since` };
  }
  if (rows.some((row) => row.status === "ok" || row.status === "held")) return { state: "undo" };
  if (rows.every((row) => row.status === "done")) return { state: "done" };
  const changed = rows.find((row) => row.status === "changed");
  if (changed) return { state: "changed", reason: changed.reason ?? `${records[0]!.property} was changed since` };
  return stateOf(rows[rows.length - 1]!);
}

function sourceKey(record: Extract<RevertRecord, { kind: "source" }>, livePath?: string): string {
  return livePath ?? record.target.path;
}

function scriptDecision(edits: SourceEdit[], current: string): { state: "undo" | "done" | "changed"; write?: string; expected?: string; reason?: string } {
  for (let index = edits.length - 1; index >= 0; index--) {
    if (sameScriptText(current, edits[index]!.afterSource)) {
      return { state: "undo", write: edits[0]!.previousSource, expected: current };
    }
  }
  if (sameScriptText(current, edits[0]!.previousSource)) return { state: "done" };
  return { state: "changed", reason: "Its text was edited since" };
}

interface ItemSeed {
  id: string;
  state: RewindItem["state"];
  action: RewindAction;
  path?: string;
  className?: string;
  detail?: string;
  count: number;
  reason?: string;
  newest: number;
  propertyCount: number;
  propertyName?: string;
}

function itemFromSeed(seed: ItemSeed): RewindItem {
  return {
    id: seed.id,
    state: seed.state,
    action: seed.action,
    ...(seed.path ? { path: seed.path } : {}),
    ...(seed.className ? { className: seed.className } : {}),
    ...(seed.detail ? { detail: seed.detail } : {}),
    ...(seed.count > 1 ? { count: seed.count } : {}),
    ...(seed.reason ? { reason: seed.reason } : {}),
  };
}

function recordTargetKey(record: RevertRecord, livePath?: string): string {
  const target = record.target;
  return target.token ? `token:${target.token}` : `path:${livePath ?? target.path}`;
}

function recordPath(record: RevertRecord, row?: RevertRow, checked = true): string | undefined {
  return (checked ? row?.path : undefined) ?? record.target.path;
}

function recordClass(record: RevertRecord): string | undefined {
  return record.target.className;
}

export async function buildPreview(input: {
  threadId: string;
  runId: string;
  scope: RewindScope;
  runIds: string[];
  changes: Change[];
  studio: RewindStudio | null;
  studioState: RewindStudioState;
  studioNote?: string;
}): Promise<{ preview: RewindPreview; plan: RewindPlan }> {
  const supported = input.changes.filter((change) => change.record && !change.unsupportedReason);
  const unsupported = input.changes.filter((change) => change.unsupportedReason);
  const records = supported.map((change) => clone(change.record!));
  const checked = input.studioState === "ready" && !!input.studio;
  let rows: RevertRow[] = [];
  let rowStatuses: RevertStatus[] = [];
  if (checked) {
    const result = await input.studio!.dispatch("revert_changes", { records, apply: false }, { operationId: `ui:rewind:${randomUUID()}`, timeoutMs: 15_000 });
    if (!result.success) throw new Error(result.error ?? "Studio refused the rewind check.");
    const responseRows = dataOf(result.data).rows;
    if (!Array.isArray(responseRows) || responseRows.length !== records.length) throw new Error("Studio did not answer every rewind record.");
    rows = responseRows as RevertRow[];
    rowStatuses = rows.map((row) => row.status);
  }

  const seeds: ItemSeed[] = [];
  const mergeChanged = new Map<string, number>();
  const scriptWrites: ScriptWrite[] = [];
  const heldScripts: HeldScriptGroup[] = [];
  const liveScripts = new Map<string, { path: string; edits: SourceEdit[]; newest: number; unknown: boolean }>();
  const held = new Map<string, HeldScriptGroup & { newest: number }>();
  const propertyChains = new Map<number, {
    firstIndex: number;
    count: number;
    newest: number;
    path?: string;
    className?: string;
    state: RewindItem["state"];
    reason?: string;
  }>();
  const chainGroups = new Map<string, number[]>();
  for (let index = 0; index < supported.length; index++) {
    const record = supported[index]!.record!;
    if (record.kind !== "property") continue;
    const key = `${recordTargetKey(record)}|${record.property}`;
    const group = chainGroups.get(key) ?? [];
    group.push(index);
    chainGroups.set(key, group);
  }
  for (const group of chainGroups.values()) {
    if (group.length < 2) continue;
    const chainRecords = group.map((index) => supported[index]!.record! as Extract<RevertRecord, { kind: "property" }>);
    const chainRows = group.map((index) => rows[index]!);
    const mapped = checked ? propertyChainState(chainRecords, chainRows) : { state: "unknown" as const, reason: "Not checked" };
    const newestIndex = group.reduce((newest, index) => supported[index]!.sequence > supported[newest]!.sequence ? index : newest, group[0]!);
    const representative = supported[newestIndex]!.record! as Extract<RevertRecord, { kind: "property" }>;
    const row = rows[newestIndex];
    const path = recordPath(representative, row, checked);
    const info = {
      firstIndex: group[0]!,
      count: group.length,
      newest: supported[newestIndex]!.sequence,
      ...(path ? { path } : {}),
      ...(representative.target.className ? { className: representative.target.className } : {}),
      state: mapped.state,
      ...(mapped.reason ? { reason: mapped.reason } : {}),
    };
    for (const index of group) propertyChains.set(index, info);
  }

  for (let index = 0; index < supported.length; index++) {
    const change = supported[index]!;
    const record = change.record!;
    const row = rows[index];
    const status = checked ? row?.status : undefined;
    if (checked && status === "covered") continue;
    const propertyChain = propertyChains.get(index);
    if (propertyChain) {
      if (index === propertyChain.firstIndex) {
        seeds.push({
          id: change.id,
          state: propertyChain.state,
          action: "changed",
          ...(propertyChain.path ? { path: propertyChain.path } : {}),
          ...(propertyChain.className ? { className: propertyChain.className } : {}),
          ...(propertyChain.reason ? { reason: propertyChain.reason } : {}),
          count: propertyChain.count,
          newest: propertyChain.newest,
          propertyCount: propertyChain.count,
        });
      }
      continue;
    }

    if (record.kind === "source" && checked) {
      const createIndex = supported.findIndex((candidate, candidateIndex) => candidateIndex !== index && candidate.record?.kind === "create" && sameScriptTarget(candidate.record.target, record.target));
      const createStatus = createIndex >= 0 ? rows[createIndex]?.status : undefined;
      if (createStatus === "done" || createStatus === "gone") continue;
    }

    if (record.kind === "source" && typeof change.previousSource === "string" && typeof change.afterSource === "string") {
      const edit: SourceEdit = { change, record, previousSource: change.previousSource, afterSource: change.afterSource };
      if (!checked) {
        const key = record.target.token ?? record.target.path;
        const group = liveScripts.get(key) ?? { path: record.target.path, edits: [], newest: 0, unknown: true };
        group.edits.push(edit);
        group.newest = Math.max(group.newest, change.sequence);
        liveScripts.set(key, group);
      } else if (status === "held") {
        const key = record.target.token ?? record.target.path;
        const group = held.get(key) ?? { key, path: record.target.path, records: [], edits: [], newest: 0 };
        group.records.push(record);
        group.edits.push(edit);
        group.newest = Math.max(group.newest, change.sequence);
        held.set(key, group);
      } else if (status === "ok") {
        const key = sourceKey(record, row?.path);
        const path = row?.path ?? record.target.path;
        const group = liveScripts.get(key) ?? { path, edits: [], newest: 0, unknown: false };
        group.edits.push(edit);
        group.newest = Math.max(group.newest, change.sequence);
        liveScripts.set(key, group);
      } else {
        const mapped = stateOf(row!);
        seeds.push({
          id: change.id,
          state: mapped.state,
          action: "edited",
          ...(row?.path || record.target.path ? { path: row?.path ?? record.target.path } : {}),
          ...(record.target.className ? { className: record.target.className } : {}),
          ...(mapped.reason ? { reason: mapped.reason } : {}),
          count: 1,
          newest: change.sequence,
          propertyCount: 0,
        });
      }
      continue;
    }

    const mapped = checked ? stateOf(row!) : { state: "unknown" as const, reason: "Not checked" };
    const path = recordPath(record, row, checked);
    const action = actionOf(record);
    const seed: ItemSeed = {
      id: change.id,
      state: mapped.state,
      action,
      ...(path ? { path } : {}),
      ...(recordClass(record) ? { className: recordClass(record) } : {}),
      ...(record.kind === "property" ? { detail: record.property } : {}),
      ...(mapped.reason ? { reason: mapped.reason } : {}),
      count: 1,
      newest: change.sequence,
      propertyCount: record.kind === "property" ? 1 : 0,
      ...(record.kind === "property" ? { propertyName: record.property } : {}),
    };
    if (action === "changed") {
      const key = [recordTargetKey(record, path), seed.state, seed.reason ?? ""].join("|");
      const existingIndex = mergeChanged.get(key);
      if (existingIndex !== undefined) {
        const existing = seeds[existingIndex]!;
        existing.count += 1;
        existing.newest = Math.max(existing.newest, seed.newest);
        existing.propertyCount += seed.propertyCount;
        if (existing.propertyName !== seed.propertyName) existing.propertyName = undefined;
        existing.detail = existing.propertyCount === 1 ? existing.propertyName : undefined;
        continue;
      }
      mergeChanged.set(key, seeds.length);
    }
    seeds.push(seed);
  }

  for (const group of liveScripts.values()) {
    group.edits.sort((a, b) => a.change.sequence - b.change.sequence);
    let state: RewindItem["state"] = "unknown";
    let reason: string | undefined = "Not checked";
    if (checked) {
      const read = await input.studio!.dispatch("read_script", { path: group.path }, { operationId: `ui:rewind:${randomUUID()}`, timeoutMs: 15_000 });
      const source = dataOf(read.data).source;
      if (!read.success || typeof source !== "string") {
        state = "gone";
        reason = "It could not be read";
      } else {
        const decision = scriptDecision(group.edits, source);
        state = decision.state;
        reason = decision.reason;
        if (decision.state === "undo" && decision.write !== undefined && decision.expected !== undefined) {
          scriptWrites.push({ path: group.path, write: decision.write, expected: decision.expected });
        }
      }
    }
    seeds.push({
      id: `script:${group.path}`,
      state,
      action: "edited",
      ...(group.path ? { path: group.path } : {}),
      ...(group.edits[0]?.record.target.className ? { className: group.edits[0].record.target.className } : {}),
      ...(reason ? { reason } : {}),
      count: group.edits.length,
      newest: group.newest,
      propertyCount: 0,
    });
  }

  for (const group of held.values()) {
    group.edits.sort((a, b) => a.change.sequence - b.change.sequence);
    heldScripts.push({ key: group.key, path: group.path, records: group.records, edits: group.edits });
    seeds.push({
      id: `script:${group.path}`,
      state: "undo",
      action: "edited",
      ...(group.path ? { path: group.path } : {}),
      ...(group.edits[0]?.record.target.className ? { className: group.edits[0].record.target.className } : {}),
      count: group.edits.length,
      newest: group.newest,
      propertyCount: 0,
    });
  }

  const unsupportedGroups = new Map<string, { tool: string; reason: string; count: number; newest: number }>();
  for (const change of unsupported) {
    const key = `${change.tool}|${change.unsupportedReason}`;
    const group = unsupportedGroups.get(key) ?? { tool: change.tool, reason: change.unsupportedReason!, count: 0, newest: 0 };
    group.count += 1;
    group.newest = Math.max(group.newest, change.sequence);
    unsupportedGroups.set(key, group);
  }
  let unsupportedIndex = 0;
  for (const group of unsupportedGroups.values()) {
    unsupportedIndex += 1;
    seeds.push({
      id: `other:${group.tool}:${unsupportedIndex}`,
      state: "unsupported",
      action: "other",
      detail: group.tool,
      reason: group.reason,
      count: group.count,
      newest: group.newest,
      propertyCount: 0,
    });
  }

  seeds.sort((a, b) => b.newest - a.newest);
  const items = seeds.map(itemFromSeed);
  const undoCount = items.filter((item) => item.state === "undo").length;
  const token = createHash("sha256").update(JSON.stringify([
    input.scope,
    input.runIds,
    input.studioState,
    items.map((item) => [item.id, item.state]),
    rowStatuses,
  ])).digest("hex");
  const preview: RewindPreview = {
    threadId: input.threadId,
    runId: input.runId,
    scope: input.scope,
    runIds: input.runIds,
    studio: input.studioState,
    ...(input.studioNote ? { studioNote: input.studioNote } : {}),
    items,
    token,
  };
  return { preview, plan: { records, expected: rowStatuses, scriptWrites, heldScripts, undoCount } };
}

async function restoreScripts(writes: ScriptWrite[], studio: RewindStudio): Promise<void> {
  for (let index = writes.length - 1; index >= 0; index--) {
    const restore = writes[index]!;
    try {
      await studio.dispatch("write_script", { path: restore.path, source: restore.expected, expectedSource: restore.write }, { operationId: `ui:rewind:${randomUUID()}`, timeoutMs: 15_000 });
    } catch { /* best effort: report the original failure */ }
  }
}

function rewindError(result: CommandResult): string {
  if (result.code === "recording_busy") return "Studio is busy with another change (its Assistant may be working). Try again in a moment.";
  if (result.code === "revert_conflict") return "Studio changed since this was shown.";
  return result.error ?? "Studio refused the rewind.";
}

export async function applyStudio(plan: RewindPlan, studio: RewindStudio): Promise<{ ok: true; undone: number } | { ok: false; error: string }> {
  const written: ScriptWrite[] = [];
  for (const write of plan.scriptWrites) {
    try {
      const result = await studio.dispatch("write_script", { path: write.path, source: write.write, expectedSource: write.expected }, { operationId: `ui:rewind:${randomUUID()}`, timeoutMs: 15_000 });
      if (!result.success) {
        await restoreScripts(written, studio);
        return { ok: false, error: `${write.path}: ${result.error ?? "Studio refused the write."}` };
      }
      written.push(write);
    } catch (error) {
      await restoreScripts(written, studio);
      return { ok: false, error: `${write.path}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  const hasInstanceWork = plan.expected.some((status) => status === "ok");
  if (hasInstanceWork) {
    try {
      const result = await studio.dispatch("revert_changes", { records: plan.records, apply: true, expected: plan.expected }, { operationId: `ui:rewind:${randomUUID()}`, timeoutMs: 30_000 });
      if (!result.success) {
        await restoreScripts(written, studio);
        return { ok: false, error: rewindError(result) };
      }
    } catch (error) {
      await restoreScripts(written, studio);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  for (const group of plan.heldScripts) {
    try {
      const check = await studio.dispatch("revert_changes", { records: group.records, apply: false }, { operationId: `ui:rewind:${randomUUID()}`, timeoutMs: 15_000 });
      const rows = Array.isArray(dataOf(check.data).rows) ? dataOf(check.data).rows as RevertRow[] : [];
      const path = rows.find((row) => row.status === "ok" && row.path)?.path;
      if (!check.success || !path) continue;
      const read = await studio.dispatch("read_script", { path }, { operationId: `ui:rewind:${randomUUID()}`, timeoutMs: 15_000 });
      const source = dataOf(read.data).source;
      if (!read.success || typeof source !== "string") return { ok: false, error: `${path}: ${read.error ?? "Studio did not return its source"}` };
      const decision = scriptDecision(group.edits, source);
      if (decision.state !== "undo" || decision.write === undefined || decision.expected === undefined) continue;
      const write = await studio.dispatch("write_script", { path, source: decision.write, expectedSource: decision.expected }, { operationId: `ui:rewind:${randomUUID()}`, timeoutMs: 15_000 });
      if (!write.success) return { ok: false, error: `${path}: ${write.error ?? "Studio refused the write."}` };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return { ok: true, undone: plan.undoCount };
}
