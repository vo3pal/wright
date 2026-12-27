import { createHash } from "node:crypto";
import { isSnapshotRead, snapshotReadKey } from "./outputCache.js";
import type { ToolResult } from "./types.js";

const NEUTRAL_TOOLS = new Set(["ask_user", "read_plan", "update_plan", "finish_plan", "get_studio_mode", "get_selection", "get_playtest_output", "screenshot", "ui_snapshot", "ui_layout_check", "find_z_fighting", "update_todos", "update_task_checkpoint", "remember_project", "search_devforum", "read_devforum_topic", "read_devforum_post", "search_roblox_docs", "read_roblox_docs"]);

export const READ_RECOVERY_PROMPT =
  "SYSTEM READ-LOOP RECOVERY (not a new user request): " +
  "You have read the same Studio snapshot at least three times without a change. " +
  "Use the complete results already available to perform the next requested change, " +
  "or give the final answer if the original task is complete. If something specific " +
  "is missing, request only that missing scope and explain why. Do not restart " +
  "the review, repeat unchanged reads, or copy internal operation records into " +
  "your reply. Keep the language of the user's original request.";

/** Every observation follows an actual tool execution. Changed snapshots and
 * attempted mutations allow a new review; polling and metadata do not count. */
export class ReadProgressTracker {
  private reads = new Map<string, { digest: string; count: number; prompted: boolean }>();

  takeRecoveryPrompt(): string | undefined {
    const pending = [...this.reads.values()].filter((read) => read.count >= 3 && !read.prompted);
    if (!pending.length) return;
    for (const read of pending) read.prompted = true;
    return READ_RECOVERY_PROMPT;
  }

  observe(name: string, params: unknown, result: ToolResult): "warn" | "stop" | undefined {
    if (NEUTRAL_TOOLS.has(name)) return;
    if (!isSnapshotRead(name)) { this.reads.clear(); return; }
    if (!result.ok) return;
    const key = snapshotReadKey(name, params, result.display);
    const digest = createHash("sha256").update(result.data === undefined ? result.display : JSON.stringify(result.data, (name, value) => name === "nextCursor" ? undefined : value)).digest("hex");
    const previous = this.reads.get(key);
    if (previous && previous.digest !== digest) this.reads.clear();
    const count = previous?.digest === digest ? previous.count + 1 : 1;
    const prompted = previous?.digest === digest && previous.prompted;
    this.reads.set(key, { digest, count, prompted: !!prompted });
    if (this.reads.size > 128) this.reads.delete(this.reads.keys().next().value!);
    if (count >= 6 && prompted) return "stop";
    if (count >= 3 && !prompted) return "warn";
  }
}
