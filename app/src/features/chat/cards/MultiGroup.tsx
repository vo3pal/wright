import { useId, useRef, useState, type ReactNode } from "react";
import { useOverflowBelow } from "@/lib/useOverflowBelow";
import { ChevronDown } from "lucide-react";
import { useChatUiStore } from "@/state/chatUiStore";
import type { ToolCallState } from "@/state/turnReducer";
import { ClassIcon } from "@/lib/classIcon";
import { AnimatedCollapse } from "../components/AnimatedCollapse";
import { ChatGlyph } from "../components/ChatGlyph";
import { StudioLink } from "../components/StudioLink";
import { ToolActivityHeading } from "../components/ToolActivityHeading";
import { InspectLine } from "./InspectLine";
import { ToolErrorNotice } from "../components/ToolErrorNotice";
import { studioPathName } from "../presentation/toolErrorPresentation";

function actionSubject(call: ToolCallState): { path?: string; className?: string; name: string } {
  const data = call.result?.data;
  const record = data && typeof data === "object" ? data as Record<string, unknown> : undefined;
  const properties = call.params.properties as Record<string, unknown> | undefined;
  const path = typeof record?.path === "string" ? record.path
    : typeof call.params.path === "string" ? call.params.path : undefined;
  const name = path ? studioPathName(path) : String(call.params.name ?? properties?.Name ?? call.params.className ?? "instance");
  const className = typeof record?.className === "string" ? record.className
    : typeof call.params.className === "string" ? call.params.className
    : typeof call.params.scriptType === "string" ? call.params.scriptType : undefined;
  return { path, className, name };
}

function MultiAction({ call, details }: { call: ToolCallState; details: ReactNode }) {
  const saved = useChatUiStore((state) => state.activities[`multi-child:${call.activityId}`]);
  const updateActivity = useChatUiStore((state) => state.updateActivity);
  const bodyId = useId();
  const open = saved?.open ?? false;
  const subject = actionSubject(call);
  const verbs: Record<string, [string, string]> = {
    create_instance: ["Creating", "Created"], create_script: ["Creating", "Created"],
    create_ui_tree: ["Creating", "Created"], set_property: ["Updating", "Updated"],
    write_script: ["Writing", "Wrote"], patch_script: ["Editing", "Edited"],
    reparent_instance: ["Moving", "Moved"], delete_instance: ["Deleting", "Deleted"],
    transform_instance: ["Moving", "Moved"], start_playtest: ["Starting", "Started"],
    stop_playtest: ["Stopping", "Stopped"], get_playtest_output: ["Reading", "Read"],
    screenshot: ["Capturing", "Captured"], ui_snapshot: ["Reading", "Read"],
    ui_layout_check: ["Checking", "Checked"],
    find_z_fighting: ["Checking", "Checked"],
    wait: ["Waiting", "Waited"],
    ui_click: ["Clicking", "Clicked"], send_input: ["Sending", "Sent"],
  };
  const data = call.result?.data;
  const reused = call.status === "done" && data && typeof data === "object" && "skipped" in data && data.skipped === true;
  const verb = call.phase === "unconfirmed" ? "Unconfirmed" : call.phase === "cancelled" ? "Cancelled"
    : call.status === "failed" ? "Couldn't" : reused ? "Reused" : (verbs[call.name]?.[call.status === "done" ? 1 : 0] ?? "Running");
  const failedVerb = call.status === "failed" ? ` ${call.name.split("_")[0]}` : "";
  const active = call.status === "running" || call.status === "ready";
  return <div className="inspection-entry min-w-0">
    <ToolActivityHeading open={open} bodyId={bodyId} active={active} failed={call.status === "failed"}
      label={`${call.name.replaceAll("_", " ")} ${subject.name}`}
      onToggle={() => updateActivity(`multi-child:${call.activityId}`, { open: !open })}
      icon={subject.className ? <ClassIcon className={subject.className} size={14} /> : <ChatGlyph name={call.name.includes("script") ? "code" : "bulk"} />}>
        {verb}{failedVerb}{" "}
        {subject.path && call.status === "done" && call.name !== "delete_instance"
          ? <StudioLink path={subject.path}>{subject.name}</StudioLink> : subject.name}
        {call.name === "set_property" && typeof call.params.property === "string" ? ` ${call.params.property}` : ""}
    </ToolActivityHeading>
    <AnimatedCollapse id={bodyId} open={open} className="inspection-entry-collapse" innerClassName="inspection-entry-collapse-inner">
      {() => <div className="multi-action-details">{call.result?.ok === false
        ? <ToolErrorNotice error={call.result.error} />
        : details}</div>}
    </AnimatedCollapse>
  </div>;
}

export function MultiGroup({ call, children, referenceClasses, renderDetails, autoOpen }: {
  call: ToolCallState;
  children: ToolCallState[];
  referenceClasses: ReadonlyMap<string, string>;
  renderDetails: (child: ToolCallState) => ReactNode;
  autoOpen?: boolean;
}) {
  const saved = useChatUiStore((state) => state.activities[call.activityId]);
  const updateActivity = useChatUiStore((state) => state.updateActivity);
  const bodyId = useId();
  const active = ["collecting", "queued", "running"].includes(call.phase);
  const failed = call.status === "failed";
  const open = saved?.open ?? (autoOpen ?? active);
  const contentsRef = useRef<HTMLDivElement>(null);
  const overflowsBelow = useOverflowBelow(contentsRef, [open]);
  const label = typeof call.params.label === "string" ? call.params.label : "Preparing grouped work…";
  const succeeded = children.filter((child) => child.status === "done").length;
  const [visibleLimit, setVisibleLimit] = useState(120);
  const hidden = Math.max(0, children.length - visibleLimit);
  const resultData = call.result?.data;
  const failureSummary = resultData && typeof resultData === "object" && "failureSummary" in resultData && typeof resultData.failureSummary === "string"
    ? resultData.failureSummary : call.result?.ok === false ? call.result.error : undefined;
  const hasFailedChild = children.some((child) => child.status === "failed");
  return <section className="inspection-group multi-group transcript-activity-item min-w-0" aria-label="Grouped tool actions">
    <button type="button" className="inspection-group-trigger chat-activity-row w-full rounded text-left"
      aria-expanded={open} aria-controls={bodyId} onClick={() => updateActivity(call.activityId, { open: !open })}>
      <span className="chat-icon-slot disclosure-icon-swap" aria-hidden="true">
        <span className="disclosure-icon-primary"><ChatGlyph name="group" /></span>
        <ChevronDown size={12} strokeWidth={1.75} className={`disclosure-icon-chevron ${open ? "" : "is-closed"}`} />
      </span>
      <span className={`inspection-group-label min-w-0 truncate ${active ? "shimmer-text" : failed ? "text-fail" : ""}`}>{label}</span>
      {children.length > 0 && <span className="shrink-0 text-[11px] text-muted">{succeeded}/{children.length}</span>}
    </button>
    <AnimatedCollapse id={bodyId} open={open} className="inspection-group-collapse" innerClassName="inspection-group-collapse-inner">
      {() => <div ref={contentsRef} className={`inspection-group-contents scroll-fade-below${overflowsBelow ? " has-more-below" : ""}`} tabIndex={0} aria-label="Grouped tool results">
        <div className="inspection-group-items">
          {hidden > 0 && <button type="button" className="text-muted text-[12px] hover:text-primary"
            onClick={() => setVisibleLimit((limit) => limit + 120)}>Show earlier actions ({hidden})</button>}
          {children.slice(-visibleLimit).map((child) => child.category === "inspect" || child.category === "verify"
            ? <InspectLine key={child.toolCallId} call={child} referenceClasses={referenceClasses} />
            : <MultiAction key={child.toolCallId} call={child} details={renderDetails(child)} />)}
          {active && children.length === 0 && <p className="text-muted text-[12px]">Preparing actions…</p>}
          {failed && failureSummary && !hasFailedChild && <ToolErrorNotice error={failureSummary} />}
          {call.phase === "unconfirmed" && !failureSummary && <ToolErrorNotice error="Some actions weren't confirmed. Check unfinished actions before continuing." />}
        </div>
      </div>}
    </AnimatedCollapse>
  </section>;
}
