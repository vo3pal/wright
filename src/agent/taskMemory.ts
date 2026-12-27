import type { Tool, ToolResult } from "./types.js";

/** The checkpoint survives compaction even when detailed tool results leave the context. */
export function createTaskMemoryTool(): Tool {
  const fields = ["constraints", "decisions", "evidence", "remaining"] as const;
  return {
    name: "update_task_checkpoint",
    risk: "read",
    description: "Replace the durable checkpoint for the active task. Preserve the user's objective and constraints, important decisions, verified results and remaining work. This checkpoint survives context compaction and restart. Evidence must describe actual observed results; never invent successful verification.",
    parameters: [{name: "objective", type: "string", required: true, description: "Current user objective, at most 1000 characters."},
      ...fields.map((name) => ({name, type: "array" as const, required: true, description: `Current ${name}; up to 16 concise entries.`, schema: {type: "array", maxItems: 16, items: {type: "string", maxLength: 300}}}))],
    validate: (params) => {
      if (String(params.objective).length > 1000 || JSON.stringify(params).length > 8000) return "Checkpoint exceeds 8000 characters; summarize the durable facts concisely.";
      for (const field of fields) if (!Array.isArray(params[field]) || params[field].some((value) => typeof value !== "string" || value.length > 300) || params[field].length > 16) return `${field} must contain at most 16 strings of at most 300 characters.`;
      return null;
    },
    execute: (params): ToolResult => ({ok: true, display: "Task checkpoint saved:\n" + JSON.stringify(params), data: {taskCheckpoint: params}}),
  };
}
