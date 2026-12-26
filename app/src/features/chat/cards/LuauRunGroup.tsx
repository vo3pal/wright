/**
 * run_luau activity as one expandable "Ran a command" row. It sits in the same
 * transcript group as reads and inspections; opening it shows what the
 * command was for, its exact code, and what it printed or returned.
 */
import { useId } from "react";
import { HighlightedCode } from "@/lib/syntaxHighlight";
import { useChatUiStore } from "@/state/chatUiStore";
import type { ToolCallState } from "@/state/turnReducer";
import { AnimatedCollapse } from "../components/AnimatedCollapse";
import { ChatGlyph } from "../components/ChatGlyph";
import { ToolActivityHeading } from "../components/ToolActivityHeading";

interface LuauData { output?: string[]; returned?: string[]; truncated?: boolean }

function isRunning(call: ToolCallState): boolean {
  return call.status === "running" || call.status === "ready";
}

/** What the model said the command was for, if anything. */
function purpose(call: ToolCallState): string | null {
  const label = typeof call.params.label === "string" ? call.params.label.trim() : "";
  return label || null;
}

export function commandLabel(call: ToolCallState): string {
  if (isRunning(call)) return "Running a command";
  return call.status === "failed" ? "Command failed" : "Ran a command";
}

function RunOutput({ call }: { call: ToolCallState }) {
  if (!call.result) {
    return isRunning(call) ? <pre className="luau-run-output is-pending">Running in Studio…</pre> : null;
  }
  const data = (call.result.data ?? {}) as LuauData;
  const lines = [...(data.output ?? [])];
  if (data.returned?.length) lines.push(`→ ${data.returned.join(", ")}`);
  if (data.truncated) lines.push("(output truncated)");
  if (!call.result.ok) {
    const error = call.result.error.replace(/\nOutput:\n[\s\S]*$/, "");
    return <pre className="luau-run-output is-error">{error}{lines.length ? `\n${lines.join("\n")}` : ""}</pre>;
  }
  return <pre className="luau-run-output">{lines.length ? lines.join("\n") : "No output"}</pre>;
}

export function LuauLine({ call }: { call: ToolCallState }) {
  const saved = useChatUiStore((state) => state.activities[call.activityId]);
  const update = useChatUiStore((state) => state.updateActivity);
  const bodyId = useId();
  const running = isRunning(call);
  const failed = call.status === "failed";
  const open = saved?.open ?? failed;
  const label = commandLabel(call);
  const why = purpose(call);
  const code = typeof call.params.code === "string" ? call.params.code.replace(/\s+$/, "") : "";
  return (
    <div className="inspection-entry min-w-0">
      <ToolActivityHeading open={open} bodyId={bodyId} label={why ? `${label}: ${why}` : label} active={running} failed={failed}
        onToggle={() => update(call.activityId, { open: !open })}
        icon={<ChatGlyph name="command" />}>
        <span className="inspection-entry-label">
          <span className="inspection-entry-verb">{label}</span>
          {why && <span className="luau-line-purpose">{why}</span>}
        </span>
      </ToolActivityHeading>
      <AnimatedCollapse id={bodyId} open={open} className="inspection-entry-collapse" innerClassName="inspection-entry-collapse-inner">
        {() => <div className="luau-run-block luau-line-block selectable">
          {code && <pre className="luau-run-code"><HighlightedCode code={code} language="luau" /></pre>}
          <RunOutput call={call} />
        </div>}
      </AnimatedCollapse>
    </div>
  );
}
