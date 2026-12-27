import { useId, useState } from "react";
import { Box } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { useChatProjectId } from "../ChatContext";
import { ClassIcon } from "@/lib/classIcon";
import { HighlightedCode } from "@/lib/syntaxHighlight";
import { useChatUiStore } from "@/state/chatUiStore";
import { inspectLabel, type ToolCallState } from "@/state/turnReducer";
import { ActivityRow } from "../components/ActivityRow";
import { ChatGlyph, type ChatGlyphName } from "../components/ChatGlyph";
import { AnimatedCollapse } from "../components/AnimatedCollapse";
import { inspectionClass } from "./inspectionClass";
import { StudioLink } from "../components/StudioLink";
import { scriptScanSummary } from "./scriptScanSummary";
import { ToolErrorNotice } from "../components/ToolErrorNotice";
import { ToolActivityHeading } from "../components/ToolActivityHeading";
import { isDevForumTool } from "@/protocol/devforum";
import { DevForumResult } from "./DevForumResult";

const TOOL_GLYPHS: Record<string, ChatGlyphName> = {
  grep: "search",
  get_tree: "hierarchy",
  get_children: "hierarchy",
  get_properties_tree: "hierarchy",
  get_properties: "properties",
  load_skill: "skill",
  read_plan: "docs",
  update_plan: "docs",
  finish_plan: "docs",
  search_roblox_docs: "docs",
  read_roblox_docs: "docs",
  search_assets: "store",
  get_asset_details: "store",
  get_asset_thumbnail: "store",
  list_upload_files: "folder",
  upload_asset: "upload",
  read_analytics: "read",
  read_funnel: "read",
  read_feedback: "read",
  read_shop: "store",
  change_shop_item: "store",
  transform_instance: "move",
  screenshot: "camera",
  ui_snapshot: "ui",
  ui_layout_check: "ui",
  find_z_fighting: "camera",
  wait: "timer",
  ui_click: "click",
  send_input: "keyboard",
  search_modules: "package",
  install_module: "package",
  generate_image: "image",
  find_saved_images: "image",
  generate_mesh: "mesh",
  generate_material: "material",
  generate_animation: "animation",
};

/** The small icon that says what kind of work a tool call was. */
export function toolGlyph(call: ToolCallState): ChatGlyphName {
  return call.category === "verify" ? "scan" : TOOL_GLYPHS[call.name] ?? "read";
}

function resultText(call: ToolCallState): string {
  const result = call.result;
  if (!result) return "";
  if (!result.ok) return result.error;
  // Prefer the exact model-visible output. A few older/demo events saved only
  // a short display summary while retaining the source in structured data.
  // Recover that source rather than showing a misleading one-line "read".
  if (call.name === "read_script" && !result.display.startsWith("__noTruncate__")) {
    const data = result.data;
    if (data && typeof data === "object" && "source" in data && typeof data.source === "string") {
      const path = inspectedPath(call) ?? "script";
      const start = "startLine" in data ? data.startLine : undefined;
      const end = "endLine" in data ? data.endLine : undefined;
      const total = "totalLines" in data ? data.totalLines : undefined;
      const range = typeof start === "number" && typeof end === "number"
        ? ` (lines ${start}-${end}${typeof total === "number" ? ` of ${total}` : ""})`
        : "";
      return `Source of ${path}${range}:\n${data.source}`;
    }
  }
  return result.display.replace(/^__noTruncate__/, "");
}

/** A finished wait names the time it really waited: it can end early or be shortened. */
function labelParams(call: ToolCallState): Record<string, unknown> {
  const data = call.name === "wait" && call.result?.ok ? call.result.data : undefined;
  return data && typeof data === "object" && "waitedSeconds" in data && typeof data.waitedSeconds === "number"
    ? { ...call.params, seconds: data.waitedSeconds } : call.params;
}

function inspectedPath(call: ToolCallState): string | null {
  if (typeof call.params.path === "string" && call.params.path.trim()) return call.params.path;
  const data = call.result?.data;
  if (data && typeof data === "object" && "path" in data && typeof data.path === "string") {
    return data.path;
  }
  return call.name === "get_tree" || call.name === "get_children" ? "Workspace" : null;
}

function InspectionResult({ call }: { call: ToolCallState }) {
  const text = resultText(call);
  if (call.name !== "read_script" || !call.result?.ok) return text;

  // Keep the source heading and continuation notice plain, and tokenize the
  // complete source at once so multiline strings and comments stay intact.
  const sourceStart = text.startsWith("Source of ") ? text.indexOf("\n") + 1 : 0;
  const data = call.result.data;
  const source = data && typeof data === "object" && "source" in data ? data.source : undefined;
  const sourceEnd = typeof source === "string" && text.slice(sourceStart).startsWith(source)
    ? sourceStart + source.length
    : text.length;
  return <>{text.slice(0, sourceStart)}<HighlightedCode code={text.slice(sourceStart, sourceEnd)} language="luau" />{text.slice(sourceEnd)}</>;
}

export function InspectLine({
  call,
  referenceClasses,
}: {
  call: ToolCallState;
  referenceClasses?: ReadonlyMap<string, string>;
}) {
  const projectId = useChatProjectId();
  const saved = useChatUiStore((state) => state.activities[call.activityId]);
  const updateActivity = useChatUiStore((state) => state.updateActivity);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const bodyId = useId();
  const running = call.status === "running" || call.status === "ready";
  const scan = call.category === "verify" ? scriptScanSummary([call]) : undefined;
  const label = scan?.label ?? inspectLabel(call.name, labelParams(call), call.status);
  const glyph = toolGlyph(call);
  const className = inspectionClass(call, referenceClasses);
  const leadingIcon = className ? <ClassIcon className={className} size={14} /> : undefined;
  const path = inspectedPath(call);
  const leaf = path?.split(".").at(-1);
  const nameIndex = leaf && (label.startsWith(`View ${leaf}`) || label.startsWith(`Read ${leaf}`)) ? 5 : -1;
  const displayLabel = path && leaf && nameIndex >= 0 && call.status !== "failed"
    ? <span className="inspection-entry-label">
        <span className="inspection-entry-verb">{label.slice(0, nameIndex).trimEnd()}</span>{" "}
        <StudioLink path={path} className="inspection-entry-subject">{leaf}</StudioLink>
        {label.slice(nameIndex + leaf.length).trim() && <>{" "}<span className="inspection-entry-suffix">{label.slice(nameIndex + leaf.length).trim()}</span></>}
      </span>
    : label;

  if (isDevForumTool(call.name)) return <DevForumResult call={call} />;

  if (!call.result) {
    return <ActivityRow glyph={glyph} leadingIcon={leadingIcon} label={displayLabel} active={running} failed={call.status === "failed"} />;
  }

  const open = saved?.open ?? false;
  const selectInStudio = () => {
    if (!path) return;
    setSelectionError(null);
    void hostClient.request({ type: "select_instance", path, ...(projectId ? { projectId } : {}) })
      .then((ack) => { if (!ack.ok) setSelectionError(ack.error ?? "Studio could not select this item."); })
      .catch((error) => setSelectionError(error instanceof Error ? error.message : "Studio could not select this item."));
  };

  return (
    <div className="inspection-entry min-w-0">
      <ToolActivityHeading open={open} bodyId={bodyId} label={label}
        failed={call.status === "failed" || scan?.hasIssues}
        onToggle={() => updateActivity(call.activityId, { open: !open })}
        icon={leadingIcon ?? <ChatGlyph name={glyph} />}>
        {displayLabel}
      </ToolActivityHeading>
      <AnimatedCollapse id={bodyId} open={open} className="inspection-entry-collapse" innerClassName="inspection-entry-collapse-inner">{() => <>
            <div className="inspection-reference-block selectable">
              {path && (call.status === "failed" ? (
                <div className="mb-2 flex max-w-full items-center gap-1.5 text-[11px] text-muted">
                  <span className="shrink-0">Attempted path:</span>
                  <code className="truncate rounded border border-fail/25 px-1.5 py-0.5 font-mono text-fail/90">{path}</code>
                </div>
              ) : (
                <button
                  type="button"
                  aria-label={`Select ${path} in Studio`}
                  onClick={selectInStudio}
                  className="reference-pill mb-2 max-w-full cursor-pointer transition-colors hover:border-accent/50 hover:bg-accent-tint-strong"
                >
                  <ClassIcon className={className ?? "Instance"} size={13} fallback={<Box size={13} strokeWidth={1.8} className="shrink-0 text-muted" aria-hidden="true" />} />
                  <span className="truncate">@{path.split(".").at(-1)}</span>
                </button>
              ))}
              {call.result?.ok === false ? <ToolErrorNotice error={call.result.error} />
                : <pre className={`inspection-reference-content ${call.name === "read_script" ? "is-source" : ""}`}><InspectionResult call={call} /></pre>}
              {selectionError && <div role="alert" className="mt-2 text-[11px] text-fail">{selectionError}</div>}
            </div>
      </>}</AnimatedCollapse>
    </div>
  );
}
