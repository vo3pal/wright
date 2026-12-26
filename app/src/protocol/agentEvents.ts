/**
 * Mirror of the backend's AgentEvent vocabulary (src/agent/agent.ts).
 * Kept structurally identical so the event-sourced reducer consumes the real
 * stream without a translation layer. Unknown future event types are
 * tolerated: reducers must ignore what they do not recognize.
 */

import type { ReasoningEffort } from "./messages";

export interface TurnUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface ToolOperationMetadata {
  commandId: string;
  operationId: string;
  undo?: {
    boundary?: "none" | "single" | "batch";
    outcome?: "none" | "committed" | "cancelled" | "indeterminate";
    recordingId?: string;
  };
}

export interface ScriptPatchDraft {
  id?: string;
  old: string;
  new: string;
  oldComplete?: boolean;
  newStarted?: boolean;
  newComplete?: boolean;
}

export interface ScriptToolDraft {
  kind: "script";
  operation: "create" | "patch" | "write";
  revision: number;
  complete: boolean;
  parentPath?: string;
  name?: string;
  scriptType?: string;
  path?: string;
  source?: string;
  patches?: ScriptPatchDraft[];
}

export type ToolRisk = "read" | "edit" | "irreversible";

/** A stored picture a tool produced; fetched with the get_media command. */
export interface ToolMediaRef {
  id: string;
  mediaType: "image/png" | "image/jpeg" | "image/webp";
  bytes: number;
  width?: number;
  height?: number;
  label?: string;
}

/** What an approval card shows before a tool call runs. */
export interface ApprovalSummary {
  image?: { file: string; hash: string };
  title: string;
  detail?: string;
  preview?: { language: string; text: string; truncated?: boolean };
}

export type ApprovalOutcome = "approved" | "approved_run" | "denied" | "cancelled";

/** A sign-in the app can make while a run waits on it. */
export type ConnectService = "chatgpt";

export type ToolResult =
  | { ok: true; display: string; data?: unknown; operation?: ToolOperationMetadata; media?: ToolMediaRef[] }
  | {
      ok: false;
      error: string;
      code?: string;
      indeterminate?: boolean;
      data?: unknown;
      operation?: ToolOperationMetadata;
    };

export type TerminationReason =
  | "completed"
  | "stopped"
  | "indeterminate"
  | "iteration_limit"
  | "length"
  | "content_filter"
  | "empty_response"
  | "checkpoint_failed"
  | "provider_incomplete";

export type AgentEventPayload =
  | { type: "context_budget"; inputTokens: number; maxInputTokens: number; maxOutputTokens: number; contextLength: number | null; source: string; estimated: boolean; compacted: boolean; compactAtTokens?: number; /** How long the provider keeps this prompt cached after a request; absent when it does not cache. */ cacheTtlMs?: number; routeKey?: string; model?: string; turn?: number; compactionStrategy?: "native" | "summary" | "fallback" }
  | { type: "context_compaction"; phase: "start" | "end"; outcome?: "completed" | "unchanged" | "cancelled" | "failed"; strategy?: "native" | "summary" | "fallback"; usage?: TurnUsage; calls?: number }
  | { type: "run_start"; model: string; reasoningEffort?: ReasoningEffort }
  | { type: "model_switch"; model: string; reasoningEffort?: ReasoningEffort; label?: string }
  | { type: "turn_start"; turn: number; maxTurns: number }
  | { type: "model_stream_start"; turn: number }
  | { type: "model_attempt_start"; turn: number; attempt: number; attemptId: string }
  | { type: "assistant_delta"; turn: number; attempt: number; attemptId: string; text: string }
  | { type: "reasoning_delta"; turn: number; attempt: number; attemptId: string; text: string }
  | { type: "tool_call_announced"; turn: number; attempt: number; attemptId: string; queueId: string; index: number }
  | {
      type: "tool_call_delta";
      turn: number;
      attempt: number;
      attemptId: string;
      queueId: string;
      index: number;
      name: string;
      argumentChars: number;
      scriptDraft?: ScriptToolDraft;
    }
  | { type: "tool_call_ready"; turn: number; attempt: number; attemptId: string; queueId: string; index: number; toolCallId: string; name: string }
  | { type: "script_before_source"; turn: number; queueId?: string; toolCallId?: string; source: string; className?: string }
  | { type: "playtest_session_bound"; turn: number; toolCallId: string; sessionId: string; mode: string }
  | { type: "approval_requested"; turn: number; toolCallId: string; approvalId: string; name: string; risk: ToolRisk; summary: ApprovalSummary; connect?: ConnectService }
  | { type: "approval_resolved"; turn: number; toolCallId: string; approvalId: string; outcome: ApprovalOutcome }
  | { type: "model_attempt_discarded"; turn: number; attempt: number; attemptId: string; reason: string }
  | { type: "model_retry"; turn: number; nextAttempt: number; delayMs: number; reason: string }
  | {
      type: "model_stream_end";
      turn: number;
      attempt: number;
      attemptId: string;
      durationMs: number;
      usage: TurnUsage;
      finishReason: string | null;
      /** `false` when the usage covers many model calls (Antigravity reports a whole prompt): it adds to the totals but is not the context size. */
      countsContext?: boolean;
    }
  | {
      type: "tool_start";
      turn: number;
      toolCallId: string;
      parentToolCallId?: string;
      ordinal: number;
      name: string;
      params: Record<string, unknown>;
    }
  | {
      type: "tool_end";
      turn: number;
      toolCallId: string;
      parentToolCallId?: string;
      ordinal: number;
      name: string;
      params: Record<string, unknown>;
      ok: boolean;
      durationMs: number;
      preview: string;
      result: ToolResult;
    }
  | { type: "parse_error"; turn: number; message: string }
  | { type: "run_failure"; turn: number; message: string; code?: string }
  /** Something worth knowing that did not stop the run (e.g. low credits). */
  | { type: "provider_notice"; code: string; message: string }
  /** What the run changed and what it checked afterwards (src/agent/evidence.ts). */
  | { type: "run_report"; report: RunReport }
  | { type: "final"; turn: number; text: string }
  | { type: "stop_cleanup_start" }
  | { type: "stop_cleanup_end"; success: boolean; error?: string }
  | { type: "run_end"; completed: boolean; reason: TerminationReason };

export interface AgentEventContext {
  sessionId: string;
  runId: string;
  sequence: number;
  timestamp: number;
}

export type AgentEvent = AgentEventPayload & AgentEventContext;

/** Structured todo payload carried by the host-side update_todos tool. */
export interface TodoItem {
  content: string;
  activeForm: string;
  status: "pending" | "in_progress" | "completed";
}

/** Mirrors RunReport in src/agent/evidence.ts. */
export interface RunReportKind {
  kind: "scripts" | "build" | "ui";
  status: "proven" | "unchecked" | "failed";
  reason: string;
  changes: number;
  blocked?: string;
  check?: string;
  errors?: number;
  firstError?: string;
}
export interface RunReport {
  verdict: "verified" | "not_verified" | "failed";
  kinds: RunReportKind[];
  screenshotToolCallId?: string;
  checks: string[];
  undo?: { changes: number; steps: number };
}
