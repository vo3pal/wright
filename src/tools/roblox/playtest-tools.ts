import { randomUUID } from "node:crypto";
import type { Tool, ToolExecutionContext, ToolParams, ToolResult } from "../../agent/types.js";
import { PLAYTEST_LOAD_TIMEOUT_MS, type StudioTarget } from "../../bridge/studioBridge.js";
import type { LogEntry } from "../../bridge/protocol.js";
import { mergePlaytestLogs, playtestCounts, playtestSummary } from "../../bridge/playtestLogs.js";
import { studioTargetBlocked, toToolResult } from "./helpers.js";
import { PerformanceTools } from "./performance-tools.js";

export { mergePlaytestLogs, playtestCounts };

const countOf = (log: LogEntry) => log.count ?? 1;

/** One entry as the model reads it: `[3.1s][ERR ×862][client] message`, then the top of its stack. */
export function formatPlaytestLog(log: LogEntry): string[] {
  const prefix = log.messageType === "MessageError" ? "ERR" : log.messageType === "MessageWarning" ? "WRN" : "LOG";
  const repeats = countOf(log) > 1 ? ` ×${countOf(log)}, last ${(log.lastTimestamp ?? log.timestamp).toFixed(1)}s` : "";
  const lines = [`  [${log.timestamp.toFixed(1)}s][${prefix}${repeats}]${log.source === "client" ? "[client]" : ""} ${log.message}`];
  for (const frame of (log.trace ?? "").split("\n").filter(Boolean).slice(0, 2)) lines.push(`      ${frame.trim()}`);
  return lines;
}

/** The latest `limit` entries, errors and warnings kept ahead of prints when cutting. */
function newest(logs: readonly LogEntry[], limit: number): LogEntry[] {
  if (logs.length <= limit) return [...logs];
  const important = logs.filter((log) => log.messageType === "MessageError" || log.messageType === "MessageWarning");
  const keep = new Set(important.slice(-limit));
  for (let index = logs.length - 1; index >= 0 && keep.size < limit; index -= 1) keep.add(logs[index]!);
  return logs.filter((log) => keep.has(log));
}

function countsLine(logs: readonly LogEntry[], reported?: { errorCount?: number; warningCount?: number }): string[] {
  const counts = playtestCounts(logs);
  const errors = Math.max(counts.errors, reported?.errorCount ?? 0);
  const warnings = Math.max(counts.warnings, reported?.warningCount ?? 0);
  const distinct = (total: number, kinds: number) => total > kinds && kinds > 0 ? ` (${kinds} different)` : "";
  return [
    `  Errors:   ${errors}${distinct(errors, counts.distinctErrors)}`,
    `  Warnings: ${warnings}${distinct(warnings, counts.distinctWarnings)}`,
  ];
}

function validateLaunch(p: ToolParams): string | null {
  if (p.mode != null && p.mode !== "run" && p.mode !== "play") return "Use mode play or run.";
  if (p.profile == null || p.profile === "server") return null;
  if (p.profile !== "client" && p.profile !== "both") return "Use profile client, server or both.";
  return p.mode === "play" ? null : "Use mode play to profile the client or both sides.";
}

export function createPlaytestTools(bridge: StudioTarget, profiles = new PerformanceTools(bridge)): Tool[] {
  const dispatch = (
    command: string,
    params: Record<string, unknown>,
    context?: ToolExecutionContext,
  ) => bridge.dispatch(command, params, {
    signal: context?.signal,
    operationId: context ? `${context.sessionId}:${context.runId}:${context.toolCallId}` : undefined,
  });

  const getStudioMode: Tool = {
    name: "get_studio_mode",
    risk: "read",
    description:
      "Read the verified Studio connection identity and current mode: 'edit' " +
      "(stopped), 'play', 'run', or 'transitioning'. Returns place/project, " +
      "plugin/DataModel instance, protocol, connection, and target-verification details. " +
      "Always check this before a target-sensitive mutation or playtest transition.",
    parameters: [],
    execute: async (_p, context): Promise<ToolResult> => {
      // "transitioning" is a suspicion, not a Studio state. Settle it by asking
      // the edit DataModel once instead of reporting it until the agent gives up.
      if (bridge.connected && (bridge.studioMode === "transitioning" || bridge.playtestMayBeActive)) {
        await bridge.ensureEditTarget(5_000, context?.signal);
      }
      const r = await dispatch("get_studio_mode", {}, context);
      const hello = bridge.pluginInfo;
      const launcher = bridge.playtestLauncher;
      const loading = !hello?.playtestActive && launcher?.state === "running";
      const pluginData = r.data && typeof r.data === "object"
        ? r.data as Record<string, unknown>
        : {};
      const enriched = {
        ...r,
        data: {
          ...pluginData,
          mode: bridge.studioMode,
          connectionStatus: bridge.connected ? "connected" : "disconnected",
          targetVerified: bridge.targetVerified,
          projectId: hello?.projectId,
          projectIdentitySource: hello?.projectIdentitySource,
          placeId: hello?.placeId,
          universeId: hello?.universeId,
          placeName: hello?.placeName,
          pluginVersion: hello?.pluginVersion,
          pluginInstanceId: hello?.pluginInstanceId,
          dataModelId: hello?.dataModelId,
          connectionEpoch: hello?.connectionEpoch,
          protocolVersion: hello?.protocolVersion,
          studioVersion: hello?.studioVersion,
          playtestSessionId: bridge.playtestSessionId,
          playtestRunning: bridge.studioMode === "play" || bridge.studioMode === "run",
          playtestLoading: loading,
        },
      };
      return toToolResult(enriched, (d) => {
        const mode =
          d && typeof d === "object" && "mode" in d
            ? String((d as { mode: unknown }).mode)
            : "unknown";
        const identity = d as Record<string, unknown>;
        return [
          `Studio target: ${identity.targetVerified ? "verified" : "not verified"}`,
          `Connection: ${identity.connectionStatus ?? "unknown"}; mode: ${mode}`,
          `Place: ${identity.placeName ?? "unknown"} (placeId=${identity.placeId ?? "unknown"}, universeId=${identity.universeId ?? "unknown"})`,
          `Project: ${identity.projectId ?? "unknown"} (${identity.projectIdentitySource ?? "unknown"})`,
          `Plugin: v${identity.pluginVersion ?? "unknown"}, instance=${identity.pluginInstanceId ?? "unknown"}`,
          `DataModel: ${identity.dataModelId ?? "unknown"}; epoch=${identity.connectionEpoch ?? "unknown"}`,
          `Protocol: ${identity.protocolVersion ?? "unknown"}`,
          ...(loading
            ? ["A playtest Wright started is still loading. Call wait for a few seconds, then check again; stop_playtest also works and ends it once it has loaded."]
            : mode === "play" || mode === "run"
              ? ["A playtest is running (possibly started with Studio's Play button). Edits are paused until it stops; call stop_playtest to end it."]
              : mode === "transitioning"
                ? ["Studio has not confirmed whether a playtest is still running. Call stop_playtest to settle it rather than polling."]
                : []),
        ].join("\n");
      });
    },
  };

  const startPlaytest: Tool = {
    name: "start_playtest",
    description:
      "Start a real playtest from the plugin (no F5/F8 needed) and wait until the game has loaded. " +
      "Server and client output is captured until stop_playtest. mode 'play' = F5 solo (server + client), " +
      "'run' = F8 server only. Studio must be in edit mode (get_studio_mode). Then poll get_playtest_output " +
      "for runtime errors and end it with stop_playtest.",
    parameters: [
      {
        name: "mode",
        description:
          'Playtest mode: "play" (F5 solo, server + client) or "run" (F8 server-only). Default: "run".',
        required: false,
        type: "string",
      },
      {
        name: "profile", type: "enum", enumValues: ["client", "server", "both"], required: false,
        description: "Record startup from the first runtime connection. Collect on recorder or playtest stop. Client or both requires play mode.",
      },
    ],
    example: '{ "mode": "play" }',
    validate: validateLaunch,
    execute: async (p, context): Promise<ToolResult> => {
      const invalid = validateLaunch(p);
      if (invalid) return { ok: false, code: "invalid_tool_arguments", error: invalid };
      if (!bridge.editTargetReady) await bridge.ensureEditTarget(10_000, context?.signal);
      if (!bridge.editTargetReady) {
        const blocked = studioTargetBlocked(bridge, "start a playtest");
        if (bridge.studioMode === "play" || bridge.studioMode === "run") {
          return {
            ...blocked,
            error:
              `A playtest is already running in Studio ("${bridge.studioMode}" mode), possibly started with Studio's Play button. ` +
              "Read it with get_playtest_output, or call stop_playtest first if you need a fresh one.",
          };
        }
        return blocked;
      }
      const sessionId = randomUUID();
      const mode = String(p.mode ?? "run");
      context?.bindPlaytestSession?.(sessionId, mode);
      bridge.clearPlaytestLogs(sessionId);
      const started = Date.now();
      const r = await dispatch("start_playtest_session", { mode, sessionId, ...(p.profile ? { profile: p.profile } : {}) }, context);
      if (r.success) {
        if (p.profile) profiles.arm(sessionId, String(p.profile), context);
        try {
          await bridge.waitForPlaytestSession(sessionId, PLAYTEST_LOAD_TIMEOUT_MS, context?.signal);
        } catch (err) {
          if ((err as { name?: string }).name === "AbortError") throw err;
          const launcher = bridge.playtestLauncher;
          if (launcher?.sessionId === sessionId && launcher.state === "ended") {
            return {
              ok: false,
              code: "playtest_ended",
              error: `The playtest ended before it finished loading${launcher.error ? `: ${launcher.error}` : " (it was stopped in Studio, or the game ended it)"}. Start it again if you still need it.`,
              data: { sessionId },
            };
          }
          // Not indeterminate: Studio started the test and it is still loading.
          // When its server connects the session is picked up as usual.
          return {
            ok: false,
            code: "playtest_loading",
            error:
              `Studio started playtest ${sessionId}, but the game has not finished loading after ${Math.round((Date.now() - started) / 1000)} s. ` +
              "Do not start another one. Call wait for a few seconds, then get_studio_mode: it says when the playtest is running.",
            data: { sessionId, mode },
          };
        }
      }
      const startData = r.data && typeof r.data === "object"
        ? r.data as Record<string, unknown>
        : {};
      return toToolResult({
        ...r,
        data: {
          ...startData,
          sessionId,
          mode: startData.mode ?? mode,
          captureStatus: "connecting",
          loadSeconds: Math.round((Date.now() - started) / 100) / 10,
        },
      }, () =>
        `Playtest ${sessionId} is running in "${mode}" mode (loaded in ${((Date.now() - started) / 1000).toFixed(1)} s). ` +
        (p.profile ? `Startup profile requested (${p.profile}). Check or collect each side with profile_performance. ` : "") +
        "Poll get_playtest_output for runtime errors, then call stop_playtest to end it.");
    },
  };

  const stopPlaytest: Tool = {
    name: "stop_playtest",
    description:
      "Stop the running playtest (StudioTestService:EndTest) and return its summary: error and warning " +
      "counts, duration, and the errors with line numbers. Also collects this run's outstanding performance recordings before stopping.",
    parameters: [],
    execute: async (_p, context): Promise<ToolResult> => {
      const sessionId = bridge.playtestSessionId ?? undefined;
      const collected = await profiles.collect(sessionId, context);
      const r = await bridge.stopPlaytest(sessionId, {
        signal: context?.signal,
        operationId: context ? `${context.sessionId}:${context.runId}:${context.toolCallId}` : undefined,
      });
      const pushedLogs = bridge.getPlaytestLogs(0, sessionId);
      const stopData = r.data && typeof r.data === "object"
        ? r.data as { active?: unknown }
        : undefined;
      if (r.success && stopData?.active !== false) {
        return toToolResult(
          {
            ...r,
            success: false,
            error: "Studio did not confirm the playtest stopped.",
          },
          () => "",
        );
      }
      const rawStopData = r.data && typeof r.data === "object"
        ? r.data as Record<string, unknown>
        : {};
      // Studio hands the bridge back from the runtime DataModel to the edit
      // DataModel after a stop. Wait for that here so the next edit just works.
      const editReady = r.success
        ? await bridge.ensureEditTarget(10_000, context?.signal).catch(() => false)
        : false;
      const summary = playtestSummary(pushedLogs, rawStopData);
      const capturedLogs = summary.logs;
      return toToolResult({
        ...r,
        data: {
          ...rawStopData,
          ...(collected.length ? { profiles: collected } : {}),
          sessionId: sessionId ?? rawStopData.sessionId,
          ...summary,
          captureStatus: capturedLogs.length > 0 ? "receiving" : "quiet",
          editReady,
        },
      }, (d) => {
        const data = d as {
          duration?: number;
          errorCount?: number;
          warningCount?: number;
          mode?: string;
          active?: boolean;
          adopted?: boolean;
          errors?: Array<{ message?: string; trace?: string; scriptPath?: string; line?: number; count?: number }>;
        };
        if (!data) return "Studio did not return a playtest status.";

        const inferredDuration = capturedLogs.length > 0
          ? Math.max(...capturedLogs.map((l) => l.lastTimestamp ?? l.timestamp ?? 0), data.duration ?? 0)
          : (data.duration ?? 0);
        const lines: string[] = [
          `Playtest session ended (${inferredDuration.toFixed(1)}s):`,
          `  Mode:     ${data.mode ?? "unknown"}${data.adopted ? " (started outside Wright)" : ""}`,
          ...countsLine(capturedLogs, data),
          `  Distinct entries: ${capturedLogs.length}`,
          ...collected.map((item) => item.captureId
            ? `  ${item.target} profile: ${item.captureId}, ${item.frames} intervals, p95 ${item.p95 ?? "unavailable"} ms. Use inspect_performance.`
            : `  ${item.target} profile unavailable: ${item.error}`),
        ];

        if (capturedLogs.length > 0) {
          const shown = newest(capturedLogs, 40);
          lines.push("", `Captured output (${capturedLogs.length} distinct entr${capturedLogs.length === 1 ? "y" : "ies"}${shown.length < capturedLogs.length ? `, latest ${shown.length} shown` : ""}):`);
          for (const log of shown) lines.push(...formatPlaytestLog(log));
        } else if (data.errors && data.errors.length > 0) {
          lines.push("", "Runtime errors:");
          for (const err of data.errors) {
            lines.push(`  [${err.scriptPath ?? "?"}:${err.line ?? "?"}]${(err.count ?? 1) > 1 ? ` ×${err.count}` : ""} ${err.message ?? ""}`);
            for (const frame of (err.trace ?? "").split("\n").filter(Boolean).slice(0, 2)) lines.push(`    ${frame.trim()}`);
          }
        } else if (summary.errorCount > 0) {
          lines.push("", "Studio reported runtime errors but supplied no error messages.");
        } else {
          lines.push("", "No runtime errors detected.");
        }

        lines.push("", editReady
          ? "Studio is back in edit mode with a verified target; edits work again."
          : "Studio has not handed control back to the edit DataModel yet; the next edit will wait a few seconds for it.");
        return lines.join("\n");
      });
    },
  };

  const getPlaytestOutput: Tool = {
    name: "get_playtest_output",
    risk: "read",
    description:
      "Read the running playtest's errors and logs without stopping it; a repeated error is one entry with a count. " +
      "Prefer filter=error+warn and a low limit. If it reports inactive, the session has ended (including a manual " +
      "Studio Stop): do not poll or stop it again; report the final state.",
    parameters: [
      {
        name: "since",
        description:
          "Only entries seen after this time (seconds since session start). Default: 0 (all).",
        required: false,
        type: "number",
      },
      {
        name: "filter",
        description:
          'Filter log output: "all" (default), "error", "warn", or "error+warn". Prefer "error+warn" to reduce output.',
        required: false,
        type: "string",
      },
      {
        name: "waitFor",
        description:
          "Seconds to wait before reading output (max 25), e.g. waitFor=3 lets the game run before fetching logs. For a longer pause, call wait.",
        required: false,
        type: "number",
      },
      {
        name: "limit",
        description: "Max entries to return (default 200).",
        required: false,
        type: "integer",
      },
    ],
    example:
      '{ "waitFor": 3, "filter": "error+warn", "limit": 50 }',
    execute: async (p, context): Promise<ToolResult> => {
      const sinceNum = p.since != null ? Number(p.since) : 0;
      const params: Record<string, unknown> = {};
      if (p.since != null) params.since = p.since;
      if (p.filter != null) params.filter = p.filter;
      if (p.waitFor != null) params.waitFor = p.waitFor;
      if (p.limit != null) params.limit = p.limit;
      const r = await dispatch("get_playtest_output", params, context);
      const sessionId = bridge.playtestSessionId ?? bridge.pluginInfo?.playtestSessionId;
      const pushedLogs = bridge.getPlaytestLogs(sinceNum, sessionId);
      const rawOutputData = r.data && typeof r.data === "object"
        ? r.data as Record<string, unknown>
        : {};
      const capturedLogs = mergePlaytestLogs(pushedLogs, rawOutputData.logs);
      return toToolResult({
        ...r,
        data: {
          ...rawOutputData,
          sessionId,
          logs: capturedLogs,
          captureStatus: capturedLogs.length > 0 ? "receiving" : "quiet",
        },
      }, (d) => {
        const output = d as { active?: boolean; loading?: boolean; duration?: number; mode?: string; adopted?: boolean };
        if (!output) return "No active session.";

        const lines: string[] = [
          output.loading
            ? "The playtest is still loading; its server has not connected yet. Call wait for a few seconds, then read again."
            : `Session ${output.active ? "active" : "inactive"} (${(output.duration ?? 0).toFixed(1)}s), mode=${output.mode ?? "unknown"}${output.adopted ? " (started outside Wright)" : ""}`,
          ...(Number(p.waitFor) > 25 ? ["Waited 25 s, the most waitFor allows; call wait for a longer pause."] : []),
        ];

        const filterStr = String(p.filter ?? "all");
        const filtered = capturedLogs.filter((l) => {
          const mt = l.messageType ?? "MessageOutput";
          if (filterStr === "error") return mt === "MessageError";
          if (filterStr === "warn") return mt === "MessageWarning";
          if (filterStr === "error+warn") return mt === "MessageError" || mt === "MessageWarning";
          return true;
        });
        if (filtered.length === 0) {
          lines.push("No new output.");
          return lines.join("\n");
        }
        const shown = newest(filtered, Math.min(30, Number(p.limit) > 0 ? Number(p.limit) : 30));
        lines.push(...countsLine(filtered));
        lines.push(`\nOutput (${filtered.length} distinct entr${filtered.length === 1 ? "y" : "ies"}${shown.length < filtered.length ? `, latest ${shown.length} shown` : ""}):`);
        for (const log of shown) lines.push(...formatPlaytestLog(log));
        return lines.join("\n");
      });
    },
  };

  return [getStudioMode, startPlaytest, stopPlaytest, getPlaytestOutput];
}
