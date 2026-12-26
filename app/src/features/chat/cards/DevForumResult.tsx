import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Check, ChevronDown, Copy } from "lucide-react";
import { isDevForumEvidence, type DevForumEvidence, type ForumPostItem } from "@/protocol/devforum";
import { useChatUiStore } from "@/state/chatUiStore";
import { inspectLabel, type ToolCallState } from "@/state/turnReducer";
import { safeExternalHref } from "@/lib/markdownUrl";
import { HighlightedCode } from "@/lib/syntaxHighlight";
import { ClassIcon } from "@/lib/classIcon";
import { IconButton } from "@/ui/IconButton";
import { AnimatedCollapse } from "../components/AnimatedCollapse";
import { ToolActivityHeading } from "../components/ToolActivityHeading";
import { ToolErrorNotice } from "../components/ToolErrorNotice";

function SourceLink({url, children}: {url: string; children: ReactNode}) {
  const href = safeExternalHref(url);
  return href ? <a className="forum-source" href={href} target="_blank" rel="noopener noreferrer">{children}<ArrowUpRight size={11} aria-hidden="true" /></a> : <span>{children}</span>;
}

/** Escaped text plus complete fenced code. Forum content never becomes HTML or Studio links. */
function ForumBody({item}: {item: ForumPostItem}) {
  if (item.codeFragment) return <pre className="forum-code-fragment selectable">{item.content}</pre>;
  const pieces: ReactNode[] = [];
  let offset = 0;
  for (const match of item.content.matchAll(/^(`{3,})([^\n]*)\n([\s\S]*?)\n\1(?=\n|$)/gm)) {
    if (match.index! > offset) pieces.push(<pre key={`text-${offset}`} className="forum-prose selectable">{item.content.slice(offset, match.index)}</pre>);
    pieces.push(<pre key={`code-${match.index}`} className="forum-code selectable"><HighlightedCode code={match[3]} language={match[2].trim() || "text"} /></pre>);
    offset = match.index! + match[0].length;
  }
  if (offset < item.content.length) pieces.push(<pre key={`text-${offset}`} className="forum-prose selectable">{item.content.slice(offset)}</pre>);
  return <div className="forum-body">{pieces}</div>;
}

function ForumItem({item}: {item: DevForumEvidence["items"][number]}) {
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const [copyState, setCopyState] = useState<"copied" | "failed" | null>(null);
  const excerptRef = useRef<HTMLParagraphElement>(null);
  const excerptId = useId();
  useEffect(() => {
    const element = excerptRef.current;
    if (!element || expanded) return;
    const measure = () => setClipped(element.scrollWidth > element.clientWidth + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [expanded, item]);
  useEffect(() => {
    if (!copyState) return;
    const timer = window.setTimeout(() => setCopyState(null), 1800);
    return () => window.clearTimeout(timer);
  }, [copyState]);
  const copyLink = async () => {
    const href = safeExternalHref(item.url);
    if (!href) return;
    try {
      await navigator.clipboard.writeText(href);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };
  const solved = item.kind === "search" ? item.solved : item.solution;
  const year = (iso?: string) => iso ? iso.slice(0, 4) : "";
  const searchMeta = item.kind === "search" ? [item.category, item.posts ? `${item.posts} ${item.posts === 1 ? "post" : "posts"}` : "", year(item.topicCreatedAt ?? item.createdAt),
    item.postNumber && item.postNumber > 1 ? `match in #${item.postNumber}` : ""].filter(Boolean).join(" · ") : "";
  const postLabel = item.kind === "post" ? [`Post #${item.postNumber} by @${item.author}`, item.solution ? "Marked solution" : item.focused || item.role === "match" ? "Search match" : item.role === "question" || item.postNumber === 1 ? "Question" : "",
    item.likes ? `${item.likes} ${item.likes === 1 ? "like" : "likes"}` : "", item.excerpt ? "excerpt" : ""].filter(Boolean).join(" · ") : "";
  return <article className="forum-item">
      <div className="forum-item-heading">
        <SourceLink url={item.url}>{item.title}</SourceLink>
        {solved && <span className="forum-solution" role="img" aria-label={item.kind === "search" ? "Topic has a marked solution" : "Marked solution"}><Check size={12} aria-hidden="true" /></span>}
        <div className="forum-item-actions">
          {item.kind === "search" && (clipped || expanded) && <IconButton type="button" size="sm" className="forum-preview-toggle" label={`${expanded ? "Collapse" : "Expand"} preview: ${item.title}`} aria-expanded={expanded} aria-controls={excerptId} onClick={() => setExpanded(!expanded)}><ChevronDown size={13} className={expanded ? "forum-chevron-open" : undefined} aria-hidden="true" /></IconButton>}
          <IconButton type="button" size="sm" label={`Copy link: ${item.title}`} onClick={() => void copyLink()}>{copyState === "copied" ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}</IconButton>
        </div>
      </div>
      {item.kind === "search" && searchMeta && <p className="forum-meta" title={[item.category, item.topicCreatedAt && `opened ${item.topicCreatedAt.slice(0, 10)}`].filter(Boolean).join(" · ")}>{searchMeta}</p>}
      {item.kind === "search"
        ? item.excerpt && <p ref={excerptRef} id={excerptId} className={`forum-search-excerpt selectable${expanded ? " is-expanded" : ""}`}>{item.excerpt}</p>
        : <details className="forum-post">
          <summary><ChevronDown size={12} className="forum-disclosure-icon" aria-hidden="true" /><span>{postLabel}</span></summary>
          {item.codeFragment && <p className="forum-note">Incomplete code fragment</p>}
          <ForumBody item={item} />
        </details>}
      <span className="sr-only" role="status">{copyState === "copied" ? "Link copied" : ""}</span>
      {copyState === "failed" && <p className="forum-copy-error" role="alert">Couldn’t copy the link. Try again.</p>}
    </article>;
}

export function DevForumEvidenceView({data}: {data: DevForumEvidence}) {
  const renderItem = (item: DevForumEvidence["items"][number], index: number) => <ForumItem key={`${item.topicId}-${item.postNumber ?? index}`} item={item} />;
  return <div className="forum-evidence">
    {data.warnings.length > 0 && <div className="forum-notice" role="note">{data.warnings.map((warning, i) => <p key={i}>{warning}</p>)}</div>}
    {!data.items.length && <p className="forum-empty">{data.kind === "search" ? "No matching public topics." : "No more posts."}</p>}
    <div className="forum-items">{data.items.slice(0, 3).map(renderItem)}</div>
    {data.items.length > 3 && <details className="forum-more">
      <summary><ChevronDown size={12} className="forum-disclosure-icon" aria-hidden="true" /><span className="forum-more-collapsed">Show {data.items.length - 3} more {data.kind === "search" ? "results" : "posts"}</span><span className="forum-more-expanded">Show fewer</span></summary>
      <div className="forum-items">{data.items.slice(3).map(renderItem)}</div>
    </details>}
    {data.kind !== "search" && data.partial && <p className="forum-note">Partial read</p>}
  </div>;
}

export function DevForumResult({call}: {call: ToolCallState}) {
  const saved = useChatUiStore(state => state.activities[call.activityId]);
  const updateActivity = useChatUiStore(state => state.updateActivity);
  const bodyId = useId();
  const running = call.status === "ready" || call.status === "running";
  const open = saved?.open ?? running;
  const data = call.result?.ok && isDevForumEvidence(call.result.data) ? call.result.data : undefined;
  const cancelled = call.phase === "cancelled" || call.result?.ok === false && call.result.code === "tool_cancelled"
    || !call.result && !running && call.phase === "unconfirmed";
  const label = cancelled ? `${call.name === "search_devforum" ? "DevForum search" : "DevForum read"} stopped`
    : call.status === "failed" ? `${call.name === "search_devforum" ? "DevForum search" : "DevForum read"} failed`
      : inspectLabel(call.name, call.params, call.status);
  return <section className="forum-result inspection-entry min-w-0" aria-label={label} aria-busy={running}>
    <ToolActivityHeading open={open} bodyId={bodyId} label={label} active={running} failed={call.status === "failed" && !cancelled}
      onToggle={() => updateActivity(call.activityId, {open: !open})} icon={<ClassIcon className="LuaWebService" size={14} />}>{label}</ToolActivityHeading>
    <AnimatedCollapse id={bodyId} open={open} className="inspection-entry-collapse" innerClassName="inspection-entry-collapse-inner">{() => <div className="inspection-reference-block forum-panel">
      {running && !call.result ? <div className="forum-loading" role="status" aria-label={call.name === "search_devforum" ? "Searching DevForum" : "Reading DevForum"}><div aria-hidden="true">{[0, 1].map(i => <div key={i} className="forum-skeleton"><div className="shimmer-surface" /><div className="shimmer-surface" /><div className="shimmer-surface" /></div>)}</div></div>
        : call.result?.ok === false ? <div className="forum-error">{cancelled ? <p className="forum-prose">Read stopped before a result was available.</p> : <ToolErrorNotice error={call.result.error} />}</div>
          : data ? <DevForumEvidenceView data={data} />
            : <pre className="forum-prose forum-fallback selectable">{call.result?.ok ? call.result.display : running ? "Waiting for DevForum…" : "DevForum read stopped before a result was available."}</pre>}
    </div>}</AnimatedCollapse>
  </section>;
}
