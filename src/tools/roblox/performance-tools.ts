import { createHash, randomUUID } from "node:crypto";
import type { Tool, ToolExecutionContext, ToolParameter, ToolParams, ToolResult } from "../../agent/types.js";
import type { CommandResult, ProfileKind, ProfileTarget } from "../../bridge/protocol.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import { commandMetadata, toToolResult } from "./helpers.js";
import { analyzeCapture, bounded, decodeProfile, decodeStatus, inspectCapture, type Capture, type ProfileQuery } from "./performanceAnalysis.js";
import { compareCaptures } from "./performanceCompare.js";

const sides = ["client", "server"] as const;
const views = ["stats", "memory", "scene", "heap", "inventory", "microprofiler"];
const memorySections = ["retained", "scripts", "instances"];
const sceneSections = ["triangles", "draws", "audio", "animations", "collision", "instances"];
const actions = ["start", "mark", "status", "stop", "cancel"];
const target: ToolParameter = { name: "target", type: "enum", enumValues: [...sides], required: true, description: "Play client (render/UI) or server (simulation). Never infer one from the other." };
const label: ToolParameter = { name: "label", type: "string", required: false, description: "Short scenario name or action marker, up to 96 characters." };
const match: ToolParameter = { name: "match", type: "string", required: false, description: "Literal, case-insensitive substring of the owner, class, asset, metric or path." };
const baseline: ToolParameter = { name: "baseline", type: "string", required: false, description: "Optionally compare this result to a previous capture ID of the same kind and side." };
const section: ToolParameter = { name: "section", type: "string", required: false, description: "One section name from the capture, e.g. retained, scriptSelf, timing, microCpu or memoryTags." };
const limit: ToolParameter = { name: "limit", type: "integer", required: false, description: "Rows for the requested section, 1 to 24." };

interface Active {
  id: string;
  playtest: string;
  epoch?: string;
  runId: string;
  label: string;
  filter: string;
  microprofiler: boolean;
}

const inRange = (value: unknown, min: number, max: number) =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max;
const failure = (error: string, code = "profile_unavailable"): ToolResult => ({ ok: false, code, error });
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const owner = (context?: ToolExecutionContext) => context ? `${context.sessionId}:${context.runId}` : "";
const errorText = (problem: unknown) => problem instanceof Error ? problem.message : String(problem);

function validate(p: ToolParams): string | null {
  for (const [key, max] of Object.entries({ label: 96, match: 120, root: 512, section: 64, baseline: 64, captureId: 64 })) {
    if (p[key] != null && (!text(p[key]) || text(p[key]).length > max || /[\r\n]/.test(text(p[key])))) return `${key} must be 1 to ${max} characters on one line.`;
  }
  if (p.limit != null && (!Number.isInteger(p.limit) || !inRange(p.limit, 1, 24) || !p.section)) return "Use limit 1 to 24 with one section.";
  if (p.atMs != null && (p.section !== "frames" || !inRange(p.atMs, 0, 180_000))) return "Use a nonnegative atMs with section frames.";
  return null;
}

function validateSnapshot(p: ToolParams): string | null {
  if (p.action != null) return "Use profile_performance for recorder actions.";
  if (!["edit", ...sides].includes(String(p.target)) || !views.includes(String(p.view))) return "Specify a target and snapshot view.";
  if (p.view === "inventory" && (p.target !== "edit" || !text(p.root))) return "Inventory requires target edit and a specific root.";
  if (p.view !== "inventory" && p.root != null) return "root only applies to inventory.";
  if (p.view === "heap" && p.target === "edit") return "Heap requires a playtest target.";
  if (p.section != null) {
    const supported = p.view === "memory" ? memorySections : p.view === "scene" ? sceneSections : [];
    if (!supported.includes(String(p.section))) return "Use a section of the selected memory or scene view.";
    if (p.target === "server" && (p.section === "triangles" || p.section === "draws")) return "Render passes require the client or edit target.";
  }
  if (p.frame != null && (p.view !== "microprofiler" || !Number.isSafeInteger(p.frame) || Number(p.frame) < 0)) return "Use an absolute frame ID with view microprofiler.";
  if (p.match != null && (p.view === "stats" || p.view === "inventory")) return "Use match in inspect_performance for this view.";
  return validate(p);
}

function validateRecording(p: ToolParams): string | null {
  if ((p.target !== "client" && p.target !== "server") || !actions.includes(text(p.action))) return "Specify a playtest target and recorder action.";
  if (p.action !== "start" && ["seconds", "budgetMs", "scripts", "microprofiler", "spikeMs", "match"].some((k) => p[k] != null)) return "Only start accepts recording options.";
  if (["scripts", "microprofiler"].some((k) => p[k] != null && typeof p[k] !== "boolean")) return "scripts and microprofiler must be booleans.";
  if (p.action === "mark" && !text(p.label)) return "Give the action marker a short label.";
  if (p.baseline != null && p.action !== "stop") return "Pass baseline when stopping the recorder.";
  if (p.seconds != null && !inRange(p.seconds, 1, 120)) return "seconds must be 1 to 120.";
  if (p.budgetMs != null && !inRange(p.budgetMs, 1, 100)) return "budgetMs must be 1 to 100.";
  if (p.spikeMs != null && (p.microprofiler !== true || !inRange(p.spikeMs, 10, 5000))) return "Use spikeMs 10 to 5000 with microprofiler true.";
  return validate(p);
}

function query(p: ToolParams): ProfileQuery {
  return { section: text(p.section), match: text(p.match), limit: p.limit as number | undefined, atMs: p.atMs as number | undefined };
}

/** One store for the tool set, shared with start/stop_playtest. Captures
 * survive a play/edit handoff, not an agent or project switch. */
export class PerformanceTools {
  private readonly active = new Map<ProfileTarget, Active>();
  private readonly captures = new Map<string, { capture: Capture; bytes: number }>();
  private readonly starting = new Map<ProfileTarget, { microprofiler: boolean }>();
  private scans = 0;
  private sequence = 0;
  private bytes = 0;

  constructor(private readonly bridge: StudioTarget) {}

  private remember(capture: Capture): void {
    const bytes = Buffer.byteLength(JSON.stringify(capture.report));
    if (bytes > 5 * 1024 * 1024) throw new Error("Profile exceeds the capture budget. Use a shorter recording or a narrower filter.");
    this.captures.set(capture.id, { capture, bytes });
    this.bytes += bytes;
    while (this.captures.size > 24 || this.bytes > 16 * 1024 * 1024) {
      const oldest = this.captures.values().next().value!;
      this.captures.delete(oldest.capture.id);
      this.bytes -= oldest.bytes;
    }
  }

  private visible(c: Capture, context?: ToolExecutionContext): boolean {
    return this.bridge.targetVerified && c.agent === (context?.sessionId ?? "") && c.project === this.bridge.pluginInfo?.projectId;
  }

  private lookup(id: string, context?: ToolExecutionContext): Capture {
    const c = this.captures.get(id)?.capture;
    if (!c || !this.visible(c, context)) throw new Error(`Unknown or expired capture ${id} for this project and agent session. Call inspect_performance to list available IDs.`);
    return c;
  }

  private async request(p: ToolParams, context?: ToolExecutionContext): Promise<ToolResult> {
    const side = p.target as ProfileTarget;
    const action = text(p.action);
    const kind = (action ? "recording" : p.view) as ProfileKind;
    const recording = kind === "recording";
    const hello = this.bridge.pluginInfo;
    if (!hello || !this.bridge.targetVerified) return failure("Connect the intended Studio place and wait for a verified target.", "target_not_verified");
    const playtest = this.bridge.playtestSessionId;
    if (side === "edit" ? !this.bridge.editTargetReady : !hello.playtestActive || !playtest) {
      return failure(side === "edit" ? "Use edit snapshots outside playtests." : "Start a Wright playtest first. Use play mode for the client.", "wrong_data_model");
    }
    const runId = owner(context);
    const identity = (target: ProfileTarget) => target === "client" ? this.bridge.playClientInfo : this.bridge.pluginInfo;
    for (const [target, state] of this.active) {
      // A launch request can precede the runtime's first connection. Once
      // bound, any disconnect discards that plugin's local recording.
      if (state.playtest !== playtest || (state.epoch && identity(target)?.connectionEpoch !== state.epoch)) this.active.delete(target);
    }
    const active = this.active.get(side);
    if (recording && action !== "start" && (!active || active.runId !== runId)) {
      return failure(`No ${side} recording owned by this run in the current playtest. Start one first.`, "profile_expired");
    }
    if (side === "client" && !this.bridge.hasPeer("client")) {
      try { await this.bridge.waitForPeer("client", 8_000, context?.signal); }
      catch (error) {
        if (context?.signal.aborted) throw error;
        return failure("No play client connected. Use a Wright-started playtest in play mode, not Run.", "no_client");
      }
    }
    const model = identity(side);
    if (!model || this.bridge.pluginInfo?.connectionEpoch !== hello.connectionEpoch || this.bridge.playtestSessionId !== playtest) {
      return failure("Studio changed while preparing the profile. Check the current playtest.", "target_mismatch");
    }
    if (active) active.epoch ??= model.connectionEpoch;
    const start = action === "start";
    const scan = !recording && kind !== "stats";
    if (start && (this.scans || this.starting.has(side))) {
      return failure("A snapshot or recording start is still in progress. Wait for it to finish.", "profile_busy");
    }
    if (start && p.microprofiler && [...this.starting.values(), ...this.active.values()].some((a) => a.microprofiler)) {
      return failure("Studio's MicroProfiler is shared. Finish the active MicroProfiler recording first.", "profile_busy");
    }
    if (scan && (this.active.size || this.starting.size)) {
      return failure("Stop the active recordings first. A scene scan, heap walk or profiler read can skew timing on both sides.", "profile_busy");
    }
    const operationId = context ? `${runId}:${context.toolCallId}:profile-${side}` : randomUUID();
    const id = action === "start" ? createHash("sha256").update(operationId).digest("hex") : active?.id;
    const params = recording ? {
      target: side, action, id, sessionId: playtest, label: text(p.label),
      ...(action === "start" ? { match: text(p.match), seconds: p.seconds ?? 90, budgetMs: p.budgetMs ?? 1000 / 60, spikeMs: p.spikeMs,
        scripts: p.scripts === true, microprofiler: p.microprofiler === true } : {}),
    } : { target: side, action: kind === "heap" ? "heap" : "snapshot", sessionId: playtest,
      view: kind, root: text(p.root), match: text(p.match), frame: p.frame, section: p.section };
    const editCursor = this.bridge.editTrail.cursor;
    // The two sockets share one Studio process. Reserve before awaiting either
    // side so a concurrent heap walk can't run inside a timing window.
    if (start) this.starting.set(side, { microprofiler: p.microprofiler === true });
    if (scan) this.scans++;
    let result: CommandResult;
    try {
      result = await this.bridge.dispatch("performance", params, { operationId, signal: context?.signal, timeoutMs: 45_000 });
    } finally {
      if (start) this.starting.delete(side);
      if (scan) this.scans--;
    }
    if (result.code === "profile_expired" || (result.success && (action === "stop" || action === "cancel"))) {
      if (this.active.get(side) === active) this.active.delete(side);
    }
    if (!result.success) return toToolResult(result, () => "");
    if (identity(side)?.connectionEpoch !== model.connectionEpoch || this.bridge.pluginInfo?.connectionEpoch !== hello.connectionEpoch ||
        this.bridge.playtestSessionId !== playtest) {
      return failure("Studio changed during capture. The result was discarded.", "target_mismatch");
    }
    if (recording && action !== "stop") {
      const status = decodeStatus(result.data, id!, side, action);
      if (action === "start") this.active.set(side, { id: id!, playtest: playtest!, runId, epoch: model.connectionEpoch,
        label: text(p.label), filter: text(p.match).toLowerCase(), microprofiler: !!status.microprofiler });
      const display = [`${side} recorder: ${status.state}${status.reason ? ` (${status.reason})` : ""}.`];
      if (action !== "cancel") {
        display.push(`${status.frames} intervals, ${status.elapsedMs} ms. Script CPU ${status.scripts ? status.state === "ready" ? "finished" : "on" : "off"}, MicroProfiler ${status.microFrozen ? "frozen" : status.microprofiler ? "armed" : "off"}.`);
        if (action === "mark") display.push(`Marked "${text(p.label)}".`);
        display.push("Use profile_performance action stop on this side to collect the report.", ...status.notes ?? []);
      }
      return { ok: true, display: display.join("\n"), data: status, operation: commandMetadata(result) };
    }
    const capture: Capture = {
      id: `cap-${randomUUID().slice(0, 12)}`, sequence: ++this.sequence, project: hello.projectId,
      agent: context?.sessionId ?? "", dataModel: model.dataModelId, playtest, editCursor,
      label: text(p.label) || (recording ? active?.label ?? "" : ""), filter: recording ? active?.filter ?? "" : text(p.match).toLowerCase(),
      component: text(p.section) || undefined,
      report: decodeProfile(result.data, side, kind),
    };
    if (editCursor !== this.bridge.editTrail.cursor) capture.report.notes.push("Studio edits overlapped this snapshot; repeat in a stable scene.");
    analyzeCapture(capture);
    return this.publish(capture, result, text(p.baseline), context);
  }

  private publish(capture: Capture, result: CommandResult, baselineId: string, context?: ToolExecutionContext): ToolResult {
    const summary = inspectCapture(capture);
    let comparison, display = summary.display;
    if (baselineId) {
      try {
        comparison = compareCaptures([this.lookup(baselineId, context), capture], {}, this.bridge.editTrail);
        display = `${comparison.display}\n${summary.display}`;
      } catch (error) {
        display = `${capture.id} saved. Cannot compare: ${errorText(error)}\n${summary.display}`;
      }
    }
    // Comparing against the oldest visible ID is valid even if saving this
    // replay will evict that baseline from the bounded store.
    this.remember(capture);
    return { ok: true, display: bounded(display), data: { ...summary.data, comparison: comparison?.data }, operation: commandMetadata(result) };
  }

  /** StudioTestService passes this session's ID and side to the new DataModels. */
  arm(playtest: string, selection: string, context?: ToolExecutionContext): void {
    for (const side of sides) if (selection === side || selection === "both") {
      this.active.set(side, { playtest, id: playtest, runId: owner(context), label: "launch", filter: "", microprofiler: false });
    }
  }

  /** Fetch while the DataModels still exist. Missing profiler data must not
   * strand a playtest or prevent StudioTestService:EndTest. */
  async collect(playtest: string | undefined, context?: ToolExecutionContext) {
    const pending = sides.filter((side) => {
      const active = this.active.get(side);
      return active && active.playtest === playtest && active.runId === owner(context);
    });
    return Promise.all(pending.map(async (side) => {
      const result = await this.safe(() => this.request({ target: side, action: "stop" }, context), context);
      if (!result.ok) return { target: side, error: result.error };
      const { captureId, timing } = result.data as { captureId: string; timing: Capture["timing"] };
      return { target: side, captureId, frames: timing?.n, p95: timing?.ms.interval?.p95 };
    }));
  }

  private async safe(fn: () => ToolResult | Promise<ToolResult>, context?: ToolExecutionContext): Promise<ToolResult> {
    try { return await fn(); }
    catch (error) {
      if (context?.signal.aborted) throw error;
      return failure(errorText(error), (error as { code?: string })?.code);
    }
  }

  tools(): Tool[] {
    const run = (check: (p: ToolParams) => string | null) => (p: ToolParams, context?: ToolExecutionContext) => {
      const problem = check(p);
      return problem ? failure(problem, "invalid_tool_arguments") : this.safe(() => this.request(p, context), context);
    };
    return [
      {
        name: "performance_snapshot", risk: "read",
        description: "Measure Stats, memory by script and retained class, scene costs by pass/asset, a Luau heap with masked pinning paths, or a scoped edit inventory. " +
          "microprofiler passively reads an existing Studio-wide window. Heap forces GC; take it outside recordings, on your own test. Returns an ID for inspect_performance and compare_performance.",
        parameters: [
          { ...target, enumValues: ["edit", ...sides], description: "edit outside a playtest, otherwise client or server." },
          { name: "view", type: "enum", enumValues: views, required: true, description: "stats is cheap. memory includes unparented owners. scene includes audio, animation, collision, rendering and instance counts." },
          { name: "section", type: "enum", enumValues: [...new Set([...memorySections, ...sceneSections])], required: false, description: "Request one analysis only: memory (retained, scripts, instances) or scene (triangles/draws, audio, animations, collision, instances). Otherwise returns the overview." },
          { name: "root", type: "string", required: false, description: "Inventory only: required edit root, e.g. Workspace.Lobby. Up to 2,000 instances." },
          { name: "frame", type: "integer", required: false, description: "MicroProfiler absolute frame in the latest 32, default slowest complete CPU interval." },
          label, { ...match, description: `${match.description} Filters in Studio before ranking, not whole totals.` }, baseline,
        ],
        example: '{"target":"client","view":"memory","label":"after 5 cycles"}',
        validate: validateSnapshot, execute: run(validateSnapshot),
      },
      {
        name: "profile_performance",
        risk: (p) => p.action === "start" && (p.microprofiler === true || p.scripts === true) ? "edit" : "read",
        describeApproval: () => ({ title: "Start Studio profilers", detail: "Temporarily enables the requested profiler in Wright's playtest. This can slow Studio. No game changes or uploads." }),
        description: "Record intervals, render, physics, memory, traffic and instance churn in the background during your Wright playtest. " +
          "Start before reproducing lag, mark actions, use the player tools, then stop to collect percentiles, spikes and a capture ID. One recording per side. Optional CPU sampling and real LibMP scopes add overhead.",
        parameters: [
          target, { name: "action", type: "enum", enumValues: actions, required: true, description: "start returns immediately; mark needs label. status checks progress, stop returns data, cancel discards it." },
          label, baseline,
          { ...match, description: "Start: limit ranked script, scope and instance rows to this substring before the top-list cut. Does not filter timing samples." },
          { name: "seconds", type: "number", required: false, description: "Start: auto-stop after 1-120s (default 90), or 12,000 samples. Collect within 120s of stopping." },
          { name: "budgetMs", type: "number", required: false, description: "Start: frame or tick budget, 1-100 ms; default 1000/60." },
          { name: "scripts", type: "boolean", required: false, description: "Start: sample Script Profiler CPU at 1 kHz by function, line and call path." },
          { name: "microprofiler", type: "boolean", required: false, description: "Start: enable Studio-wide MicroProfiler for a targeted replay. Leave existing user captures alone." },
          { name: "spikeMs", type: "number", required: false, description: "Start: freeze the MicroProfiler window five samples after the first interval at least this long (10-5000 ms), else at stop." },
        ],
        example: '{"action":"start","target":"client","scripts":true,"label":"inventory open"}',
        validate: validateRecording, execute: run(validateRecording),
      },
      {
        name: "inspect_performance", readOnly: true, risk: "read",
        description: "Inspect a saved local profile after stopping, without measuring again. Omit captureId to list recent IDs for this project and agent session (up to 24, in memory).",
        parameters: [
          { name: "captureId", type: "string", required: false, description: "ID from a snapshot, recorder stop or playtest stop." },
          section, match, limit, { name: "atMs", type: "number", required: false, description: "With section frames, center on this time in ms since recording start; default worst interval. Use samples for periodic Stats." },
        ],
        validate: (p) => !p.captureId && Object.keys(p).length ? "Provide a captureId or omit all parameters to list IDs." : validate(p),
        execute: (p, context) => this.safe(() => {
          if (p.captureId) return { ok: true, ...inspectCapture(this.lookup(text(p.captureId), context), query(p)) };
          const list = [...this.captures.values()].filter(({ capture: c }) => this.visible(c, context))
            .map(({ capture: c }) => ({ captureId: c.id, target: c.report.target, kind: c.report.kind, label: c.label, capturedAt: c.report.capturedAt }));
          return { ok: true, display: bounded(list.map((item) => JSON.stringify(item)).join("\n")) || "No captures in this session and project.", data: { captures: list } };
        }, context),
      },
      {
        name: "compare_performance", readOnly: true, risk: "read",
        description: "Compare a baseline and replay, including intervening Wright edits. For retention candidates give 3+ memory checkpoints after identical cleanup cycles in one test. Missing rows are not zero.",
        parameters: [
          { name: "captures", type: "array", schema: { type: "array", items: { type: "string" } }, required: true, description: "2-8 capture IDs in chronological order, same view, target and filter. Use two inventories of the same edit root for exact change tracking." },
          section, match, limit,
        ],
        validate: (p) => !Array.isArray(p.captures) || p.captures.length < 2 || p.captures.length > 8 || !p.captures.every((id) => text(id) && text(id).length <= 64)
          ? "captures must be 2-8 capture IDs, baseline first." : validate(p),
        execute: (p, context) => this.safe(() => {
          const ids = p.captures as string[];
          const captures = ids.map((id) => this.lookup(id, context));
          return { ok: true, ...compareCaptures(captures, query(p), this.bridge.editTrail) };
        }, context),
      },
    ];
  }
}
