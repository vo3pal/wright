import { memo, useEffect, useId, useRef, type ReactNode } from "react";
import { useOverflowBelow } from "@/lib/useOverflowBelow";
import { ChevronDown } from "lucide-react";
import { useChatUiStore } from "@/state/chatUiStore";
import type { ReasoningItem, ToolCallState } from "@/state/turnReducer";
import type { InspectGroupItem } from "../presentation/activityModel";
import { ClassIcon } from "@/lib/classIcon";
import { ChatGlyph } from "../components/ChatGlyph";
import { AnimatedCollapse } from "../components/AnimatedCollapse";
import { InspectLine, toolGlyph } from "./InspectLine";
import { LuauLine } from "./LuauRunGroup";
import { inspectionClass } from "./inspectionClass";
import { scriptScanSummary } from "./scriptScanSummary";
import { isDevForumTool } from "@/protocol/devforum";

function groupLabel(calls: ToolCallState[], running: boolean): string {
  const kinds = new Set<string>();
  const scans = calls.filter((call) => call.name === "scan_script" || call.name === "scan_scripts");
  for (const call of calls) {
    if (isDevForumTool(call.name)) kinds.add("devforum");
    if (call.name === "search_roblox_docs" || call.name === "read_roblox_docs") kinds.add("docs");
    if (call.name === "load_skill") kinds.add("skills");
    if (call.name === "read_plan" || call.name === "update_plan" || call.name === "finish_plan") kinds.add("plan");
    if (call.name === "search_assets" || call.name === "get_asset_details" || call.name === "get_asset_thumbnail") kinds.add("store");
    if (call.name === "list_upload_files") kinds.add("uploads");
    if (["read_analytics", "read_funnel", "read_feedback", "read_shop", "change_shop_item", "upload_asset"].includes(call.name)) kinds.add("cloud");
    if (call.name === "search_modules") kinds.add("modules");
    if (call.name === "transform_instance") kinds.add("changes");
    if (call.category === "change" || call.category === "bulk") {
      if (call.status === "done" || call.status === "running" || call.status === "ready") {
        if (call.name.includes("script")) kinds.add("script-edits");
        else kinds.add(call.name.startsWith("create_") ? "creations" : "changes");
      }
    }
    if (call.name === "get_tree" || call.name === "get_children" || call.name === "get_properties_tree") kinds.add("instances");
    if (call.name === "get_properties" || call.name === "get_properties_tree") kinds.add("properties");
    if (call.name === "read_script") kinds.add("scripts");
    if (call.name === "grep") kinds.add("search");
    if (call.name === "get_studio_mode") kinds.add("studio");
    if (call.category === "luau") kinds.add("commands");
  }
  // Clicking and pressing keys in a playtest is the agent playing the game;
  // the reads and snippets around it are part of that.
  if (calls.some((call) => call.name === "ui_click" || call.name === "send_input")) {
    return running ? "Playing the game" : "Played the game";
  }
  if (kinds.size === 0 && calls.some((call) => call.name === "screenshot" || call.name === "ui_snapshot")) {
    return running ? "Looking at the screen" : "Looked at the screen";
  }
  const commands = calls.filter((call) => call.category === "luau").length;
  // A group of only commands reads like other harnesses: "Ran 3 commands".
  if (commands === calls.length && commands > 0) {
    return running ? (commands > 1 ? `Running ${commands} commands` : "Running a command")
      : commands > 1 ? `Ran ${commands} commands` : "Ran a command";
  }
  if (kinds.has("commands")) {
    // Mixed with reads: commands lead, the rest is summarised as checking Studio.
    const label = running ? "Running commands" : "Ran commands";
    return ["instances", "properties", "scripts", "search", "studio", "devforum", "docs"].some((kind) => kinds.has(kind)) || scans.length > 0
      ? `${label}, ${running ? "checking Studio" : "checked Studio"}` : label;
  }
  const words: string[] = [];
  if (kinds.has("devforum")) words.push(running ? "researching DevForum" : calls.some(call => isDevForumTool(call.name) && call.status === "failed") ? "DevForum research" : "researched DevForum");
  if (kinds.has("docs")) words.push(running ? "checking Roblox docs" : "checked Roblox docs");
  if (kinds.has("skills")) words.push(running ? "reading skills" : "read skills");
  if (kinds.has("plan")) words.push(running ? "using the plan" : "used the plan");
  if (kinds.has("store")) words.push(running ? "browsing the Creator Store" : "browsed the Creator Store");
  if (kinds.has("modules")) words.push(running ? "searching community modules" : "searched community modules");
  if (kinds.has("uploads")) words.push(running ? "checking the uploads folder" : "checked the uploads folder");
  if (kinds.has("cloud")) words.push(running ? "using Roblox Cloud" : "used Roblox Cloud");
  if (kinds.has("creations")) words.push(running ? "creating instances" : "created instances");
  if (kinds.has("changes")) words.push(running ? "updating instances" : "updated instances");
  if (kinds.has("script-edits")) words.push(running ? "editing scripts" : "edited scripts");
  // For mixed builds, keep the summary as short as a normal inspection group.
  if (words.length > 0) {
    if (["instances", "properties", "scripts", "search", "studio"].some((kind) => kinds.has(kind)) || scans.length > 0) {
      words.push(running ? "checking Studio" : "checked Studio");
    }
    const label = words.join(", ");
    return label[0]!.toUpperCase() + label.slice(1);
  }
  if (kinds.has("instances")) words.push(running ? "viewing instances" : "viewed instances");
  if (kinds.has("properties")) words.push(running ? "reading properties" : "read properties");
  if (kinds.has("scripts")) words.push(running ? "reading scripts" : "read scripts");
  if (scans.length) {
    words.push(scriptScanSummary(scans).label.toLowerCase());
  }
  if (kinds.has("search")) words.push(running ? "searching scripts" : "searched scripts");
  if (kinds.has("studio")) words.push(running ? "checking Studio" : "checked Studio");
  if (words.length === 0) return running ? "Inspecting Studio" : "Inspected Studio";
  const label = words.join(", ");
  return label[0]!.toUpperCase() + label.slice(1);
}

export const InspectGroup = memo(function InspectGroup({
  items,
  calls,
  referenceClasses,
  autoOpen,
  renderReasoning,
  renderTool,
  detailCalls,
}: {
  items: InspectGroupItem[];
  calls: ToolCallState[];
  referenceClasses: ReadonlyMap<string, string>;
  /** Keep the newest group visible until the transcript moves on. */
  autoOpen: boolean;
  renderReasoning: (item: ReasoningItem) => ReactNode;
  renderTool?: (call: ToolCallState, autoOpen: boolean) => ReactNode;
  detailCalls?: ToolCallState[];
}) {
  const key = `inspect-group:${calls[0]?.activityId ?? "unknown"}`;
  const saved = useChatUiStore((state) => state.activities[key]);
  const updateActivity = useChatUiStore((state) => state.updateActivity);
  const bodyId = useId();
  const open = saved?.open ?? autoOpen;
  const running = calls.some((call) => call.status === "running" || call.status === "ready") ||
    items.some((item) => item.kind === "reasoning" && item.streaming);
  const scrollRef = useRef<HTMLDivElement>(null);
  const overflowsBelow = useOverflowBelow(scrollRef, [open]);
  const itemsRef = useRef<HTMLDivElement>(null);
  const followResultsRef = useRef(true);
  const lastItemsHeightRef = useRef(0);
  useEffect(() => {
    if (!open) return;
    const viewport = scrollRef.current;
    const content = itemsRef.current;
    if (!viewport || !content) return;
    const followGrowth = () => {
      const height = content.getBoundingClientRect().height;
      const grew = height > lastItemsHeightRef.current + 1;
      lastItemsHeightRef.current = height;
      if (grew && followResultsRef.current) viewport.scrollTop = viewport.scrollHeight;
    };
    const observer = new ResizeObserver(followGrowth);
    observer.observe(content);
    followGrowth();
    return () => observer.disconnect();
  }, [open]);
  const failed = calls.some((call) => call.status === "failed");
  const hasMulti = calls.some((call) => call.category === "multi");
  const hasForum = calls.some((call) => isDevForumTool(call.name));
  const summaryCalls = detailCalls ?? calls;
  const reversedItems = [...items].reverse();
  const latestTool = reversedItems.find((item) => item.kind === "tool" &&
    calls.some((call) => call.toolCallId === item.toolCallId && call.status !== "announced" && call.status !== "ready"))
    ?? reversedItems.find((item) => item.kind === "tool");
  const latestToolId = latestTool?.kind === "tool" ? latestTool.toolCallId : undefined;
  const activeMulti = calls.find((call) => call.category === "multi" && call.phase === "running");
  const label = hasMulti && activeMulti && typeof activeMulti.params.label === "string"
    ? activeMulti.params.label : hasMulti && summaryCalls.length === 0 ? running ? "Preparing grouped work…" : "Studio work"
      : groupLabel(summaryCalls, hasMulti ? summaryCalls.some((call) => call.status === "running" || call.status === "ready") : running);
  const classes = calls.map((call) => inspectionClass(call, referenceClasses));
  const sharedClass = classes[0] && classes.every((className) => className === classes[0]) ? classes[0] : undefined;
  const hasInstanceViews = calls.some((call) =>
    call.name === "get_tree" || call.name === "get_children" || call.name === "get_properties_tree",
  );
  const hasScriptReads = calls.some((call) => call.name === "read_script" || call.name === "grep");
  const fallbackClass = hasInstanceViews ? "DataModel" : hasScriptReads ? "ScriptContext" : undefined;
  const scriptScan = calls.find((call) => call.name === "scan_script" || call.name === "scan_scripts");
  const hasScanIssues = scriptScanSummary(calls.filter((call) => call.name === "scan_script" || call.name === "scan_scripts")).hasIssues;
  const groupClass = scriptScan
    ? inspectionClass(scriptScan, referenceClasses)
    : sharedClass ?? fallbackClass;

  // A group about one kind of work (skills, the Creator Store, the uploads folder) wears that icon.
  const groupGlyph = calls.map(toolGlyph).find((glyph) => glyph !== "read" && glyph !== "hierarchy" && glyph !== "properties" && glyph !== "search") ?? "read";

  return (
    <section className="inspection-group transcript-activity-item min-w-0" aria-label={hasMulti ? "Studio work" : hasForum ? "Research and inspections" : "Studio inspections"}>
      <button
        type="button"
        className="inspection-group-trigger chat-activity-row w-full rounded text-left"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => {
          updateActivity(key, { open: !open });
        }}
      >
        <span className="chat-icon-slot disclosure-icon-swap" aria-hidden="true">
          <span className="disclosure-icon-primary">
            {hasMulti ? <ChatGlyph name="group" />
              : groupClass ? <ClassIcon className={groupClass} size={14} /> : hasForum ? <ClassIcon className="LuaWebService" size={14} /> : <ChatGlyph name={groupGlyph} />}
          </span>
          <ChevronDown size={12} strokeWidth={1.75} className={`disclosure-icon-chevron ${open ? "" : "is-closed"}`} />
        </span>
        <span className={`inspection-group-label min-w-0 truncate ${hasScanIssues || hasMulti && failed ? "text-fail" : running ? "shimmer-text" : "text-muted"}`}>{label}</span>
        {hasMulti && summaryCalls.length > 0
          ? <span className="shrink-0 text-[11px] text-muted">{summaryCalls.filter((call) => call.status === "done").length}/{summaryCalls.length}</span>
          : failed && <span className="shrink-0 text-[11px] text-fail">{calls.filter((call) => call.status === "failed").length} failed</span>}
      </button>
      <AnimatedCollapse id={bodyId} open={open} className="inspection-group-collapse" innerClassName="inspection-group-collapse-inner">{() => <>
          <div
            ref={scrollRef}
            className={`inspection-group-contents scroll-fade-below${overflowsBelow ? " has-more-below" : ""}`}
            onScroll={(event) => {
              const viewport = event.currentTarget;
              followResultsRef.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 24;
            }}
            onWheel={(event) => { if (event.deltaY < 0) followResultsRef.current = false; }}
            onTouchMove={() => { followResultsRef.current = false; }}
            onKeyDown={(event) => { if (["ArrowUp", "PageUp", "Home"].includes(event.key)) followResultsRef.current = false; }}
            tabIndex={0}
            aria-label={hasForum ? "Research and inspection results" : "Studio inspection results"}
          >
            <div ref={itemsRef} className="inspection-group-items">
              {items.map((item) => {
                if (item.kind === "reasoning") {
                  return <div key={item.id} className="inspection-group-reasoning">{renderReasoning(item)}</div>;
                }
                const call = calls.find((candidate) => candidate.toolCallId === item.toolCallId);
                if (call?.category === "multi" && renderTool) {
                  return <div key={item.id}>{renderTool(call, autoOpen && latestToolId === call.toolCallId)}</div>;
                }
                if (call?.category === "luau") return <LuauLine key={item.id} call={call} />;
                return call ? <InspectLine key={item.id} call={call} referenceClasses={referenceClasses} /> : null;
              })}
            </div>
          </div>
      </>}</AnimatedCollapse>
    </section>
  );
}, (previous, next) =>
  previous.referenceClasses === next.referenceClasses &&
  previous.autoOpen === next.autoOpen &&
  previous.renderReasoning === next.renderReasoning &&
  previous.renderTool === next.renderTool &&
  previous.detailCalls === next.detailCalls &&
  previous.items.length === next.items.length &&
  previous.calls.length === next.calls.length &&
  previous.items.every((item, index) => item === next.items[index]) &&
  previous.calls.every((call, index) => call === next.calls[index]),
);
