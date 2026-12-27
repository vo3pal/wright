/**
 * The plan, handed over: shown where Wright said the game's plan is ready
 * (`finish_plan`). The card shows the plan itself, note by note, so it can be
 * read where the conversation is, and asks the one question that matters
 * next: implement it, or change it first.
 *
 * Only the newest such card in a chat is live: it shows the notes as they are
 * now and carries the buttons. Earlier ones shrink to a line of history.
 */
import { useContext, useEffect, useRef, useState, type MouseEvent } from "react";
import { ChevronDown, ExternalLink, ListChecks } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { planAssetUrl } from "@/features/plan/planAssets";
import { ImageLightbox } from "@/features/plan/PlanDialogs";
import { buildFromPlan, buildWholePlan, openPlanLink } from "@/features/plan/planLinks";
import { noteLabel, notePreviewMarkdown, planKeyOf, planTitle } from "@/features/plan/planModel";
import { listenToPlan, usePlanStore } from "@/features/plan/planStore";
import { useLayoutStore } from "@/features/workspace/layoutStore";
import { Markdown } from "@/lib/markdown";
import { useComposerStore } from "@/state/composerStore";
import { useConnectionStore } from "@/state/connectionStore";
import { useThreadsStore } from "@/state/threadsStore";
import type { ToolCallState } from "@/state/turnReducer";
import { Menu } from "@/ui/Menu";
import { ChatThreadContext } from "../ChatContext";

interface NoteCount { path: string; total: number; done: number; pinned?: boolean }

function PlanPicture({ projectId, planKey, path, alt }: { projectId: string; planKey: string; path: string; alt: string }) {
  const [url, setUrl] = useState<string>();
  const [large, setLarge] = useState(false);
  const enabled = usePlanStore((s) => !path.startsWith("source:") || s.indexes[planKey]?.sources.some((item) => item.enabled && item.id === path.slice(7)));
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    planAssetUrl(projectId, planKey, path).then((image) => { if (live) setUrl(image); }, () => {});
    return () => { live = false; };
  }, [projectId, planKey, path, enabled]);
  if (!enabled || !url) return null;
  return <>
    <button type="button" className="tool-media-thumb" aria-label={`Enlarge ${alt}`} onClick={() => setLarge(true)}>
      <img src={url} alt={alt} loading="lazy" />
    </button>
    {large && <ImageLightbox image={{ path, alt }} projectId={projectId} planKey={planKey} onClose={() => setLarge(false)} />}
  </>;
}
interface Recorded { summary: string; total: number; done: number; notes: NoteCount[] }

/** What `finish_plan` recorded, read tolerantly: a saved chat may hold an older shape. */
function recorded(call: ToolCallState): Recorded {
  const data = call.result?.ok ? call.result.data as Partial<Recorded> | undefined : undefined;
  const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  const notes = Array.isArray(data?.notes)
    ? data.notes.flatMap((note): NoteCount[] => note && typeof note.path === "string" ? [{ path: note.path, total: count(note.total), done: count(note.done) }] : [])
    : [];
  return {
    summary: typeof data?.summary === "string" ? data.summary : typeof call.params.summary === "string" ? call.params.summary : "",
    total: count(data?.total), done: count(data?.done), notes,
  };
}

type Choice = "all" | "ask" | "first";
/** In menu order. Asking before each change comes first and is what a new user gets. */
const CHOICES: Record<Choice, { label: string; detail: string }> = {
  ask: { label: "Yes, and ask before each change", detail: "Builds every item in order, checks each and ticks it off. Every change to Studio waits for your approval" },
  all: { label: "Yes, implement the plan", detail: "The same, but edits without asking" },
  first: { label: "Yes, but only the first step", detail: "Builds the next open item, then stops" },
};
const CHOICE_KEY = "wright.plan.implement";
const savedChoice = (): Choice => {
  try { const value = localStorage.getItem(CHOICE_KEY); return value === "all" || value === "first" ? value : "ask"; } catch { return "ask"; }
};

/** A note's text as it is now, read again whenever the note changes. Null until it arrives, or when it cannot be read. */
function useNoteText(projectId: string | undefined, planKey: string | null, path: string | null, live: boolean): { text: string | null; failed: boolean } {
  const [state, setState] = useState<{ path: string | null; text: string | null; failed: boolean }>({ path: null, text: null, failed: false });
  useEffect(() => {
    if (!projectId || !planKey || !path || !live) return;
    let alive = true;
    let timer: number | undefined;
    const read = () => {
      hostClient.request({ type: "plan", projectId, action: "note", note: path }).then((ack) => {
        if (!alive) return;
        const text = ack.ok ? (ack.data as { state?: { text?: unknown } } | undefined)?.state?.text : undefined;
        setState({ path, text: typeof text === "string" ? text : null, failed: typeof text !== "string" });
      }, () => { if (alive) setState({ path, text: null, failed: true }); });
    };
    read();
    const stop = listenToPlan(planKey, (event) => {
      if (event.note?.path !== path) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(read, 350);
    });
    return () => { alive = false; window.clearTimeout(timer); stop(); };
  }, [projectId, planKey, path, live]);
  return state.path === path ? state : { text: null, failed: false };
}

export function PlanReadyCard({ call }: { call: ToolCallState }) {
  const threadId = useContext(ChatThreadContext);
  const thread = useThreadsStore((state) => state.threads.find((candidate) => candidate.id === threadId));
  const projects = useThreadsStore((state) => state.projects);
  const running = useThreadsStore((state) => !!threadId && threadId in state.runs);
  const queued = useThreadsStore((state) => state.queue.some((entry) => entry.threadId === threadId));
  // Only the newest "plan ready" of a chat can still be acted on; earlier ones are history.
  const project = projects.find((candidate) => candidate.id === thread?.projectId);
  const planKey = project ? planKeyOf(project) : null;
  const newest = useThreadsStore((state) => {
    const turn = threadId && state.turnsByThread[threadId]?.at(-1);
    if (!turn || !thread || thread.archived || !project || turn.status !== "completed" ||
      state.placeNotes[thread.id]?.some((move) => move.afterRunId === turn.runId)) return false;
    const data = call.result?.ok ? call.result.data as { projectId?: string; planKey?: string } | undefined : undefined;
    if ((data?.projectId && data.projectId !== project.id) || (data?.planKey && data.planKey !== planKey)) return false;
    for (let i = turn.items.length - 1; i >= 0; i--) {
      const item = turn.items[i]!;
      if (item.kind !== "tool") continue;
      const entry = turn.toolCalls[item.toolCallId];
      if (entry?.result?.ok && ["finish_plan", "plan_step", "update_plan"].includes(entry.name)) return entry.activityId === call.activityId;
    }
    return false;
  });
  const index = usePlanStore((state) => planKey ? state.indexes[planKey] : undefined);
  const status = usePlanStore((state) => planKey ? state.status[planKey] : undefined);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const split = useRef<HTMLSpanElement>(null);
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState<Choice | null>(null);
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<Choice>(savedChoice);
  const [menuOpen, setMenuOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);

  useEffect(() => {
    if (newest && project && planKey && hostAlive && status === undefined) void usePlanStore.getState().load(project.id, planKey);
  }, [newest, project, planKey, hostAlive, status]);

  const record = recorded(call);
  // The newest card shows the plan as it is now; an older one keeps the numbers of its moment.
  const notes: NoteCount[] = newest && index
    ? [...index.notes].sort((a, b) => Number(b.pinned) - Number(a.pinned)).map((note) => ({ path: note.path, total: note.total, done: note.done, pinned: note.pinned }))
    : record.notes;
  const total = notes.reduce((sum, note) => sum + note.total, 0);
  const done = notes.reduce((sum, note) => sum + note.done, 0);
  const left = Math.max(0, total - done);
  const building = thread?.goal?.plan === true && thread.goal.status === "active";
  const title = planKey ? planTitle(projects, planKey) : "Game plan";
  const time = call.startedAt ? new Date(call.startedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
  const shown = notes.find((note) => note.path === picked)?.path
    ?? (notes.find((note) => note.pinned) ?? notes.find((note) => note.path.toLowerCase() === "overview") ?? notes[0])?.path ?? null;
  const note = useNoteText(project?.id, planKey, shown, newest && hostAlive);
  const pictures = new Map<string, string>();
  const preview = note.text && notePreviewMarkdown(note.text, undefined, pictures);

  const start = () => {
    if (!project || !threadId || busy || !newest || changing || !left || running || queued || thread?.goal?.status === "active") return;
    setBusy(true);
    setError(null);
    const access = choice === "ask" ? "ask_first" as const : undefined;
    (choice === "first" ? buildFromPlan(project.id, threadId, "", false, access) : buildWholePlan(project.id, threadId, access)).then(
      () => { setStarted(choice); setChanging(false); },
      (reason: unknown) => setError(reason instanceof Error ? reason.message : "Wright could not start the build."),
    ).finally(() => setBusy(false));
  };

  /** "No": the chat stays a planning chat, and the message box is ready for what should change. */
  const change = (event: MouseEvent<HTMLButtonElement>) => {
    if (threadId) useComposerStore.getState().setAccess(threadId, "plan");
    setChanging(true);
    event.currentTarget.closest(".pane")?.querySelector<HTMLElement>('[aria-label="Message Wright"]')?.focus();
  };

  const pick = (next: Choice) => {
    setChoice(next);
    try { localStorage.setItem(CHOICE_KEY, next); } catch { /* best effort */ }
  };

  const state = !newest ? "An earlier version of the plan"
    : changing ? "Changes requested"
    : total === 0 ? "No checklist items to build"
    : left === 0 && total > 0 ? "Everything in this plan is built"
    : building || (started && started !== "first") ? "Wright is implementing the plan"
    : started === "first" ? "Wright is implementing the first step"
    : null;
  const waiting = !state;

  return (
    <section className={`plan-ready ${newest ? "" : "is-past"} ${waiting ? "is-waiting" : ""}`} aria-label={`Plan ready: ${title}`}>
      <header className="plan-ready-head">
        <ListChecks size={15} strokeWidth={1.75} className="plan-ready-icon" aria-hidden="true" />
        <span className="plan-ready-title">Plan ready</span>
        {time && <time className="plan-ready-time">{time}</time>}
      </header>
      <p className="plan-ready-meta">
        <button type="button" className="plan-ready-link" data-tooltip="Open the plan" onClick={() => useLayoutStore.getState().showSidePanel("plan")}>{title}</button>
        <span>{notes.length} {notes.length === 1 ? "note" : "notes"}{total > 0 && <> · {left === 0 ? `all ${total} checks done` : `${left} of ${total} checks to build`}</>}</span>
      </p>
      {record.summary && <p className="plan-ready-summary selectable">{record.summary}</p>}

      {newest && notes.length > 0 && (
        <div className="plan-ready-doc">
          <div className="plan-ready-tabs" role="tablist" aria-label="Notes of the plan">
            {notes.map((entry) => (
              <button key={entry.path} type="button" role="tab" aria-selected={entry.path === shown}
                className={`plan-ready-tab ${entry.path === shown ? "is-active" : ""}`} onClick={() => setPicked(entry.path)}>
                <span data-tooltip={entry.path}>{noteLabel(entry.path)}</span>
                {entry.total > 0 && <small className={entry.done === entry.total ? "is-complete" : ""}>{entry.done}/{entry.total}</small>}
              </button>
            ))}
            {shown && (
              <button type="button" className="plan-ready-open" aria-label={`Open ${shown} in the plan`} data-tooltip="Open this note in the plan"
                onClick={() => openPlanLink(`plan:${encodeURIComponent(shown)}`)}>
                <ExternalLink size={13} strokeWidth={1.75} />
              </button>
            )}
          </div>
          <div className="plan-ready-page" role="tabpanel" tabIndex={0}>
            {note.text !== null
              ? preview ? <Markdown text={preview} className="plan-ready-text" /> : <p className="plan-ready-quiet">This note is empty.</p>
              : <p className="plan-ready-quiet">{note.failed ? "This note could not be read. Open the plan to see it." : "Opening the note…"}</p>}
            {project && planKey && !!pictures.size && <div className="tool-media">{[...pictures].slice(0, 8).map(([path, alt]) =>
              <PlanPicture key={path} projectId={project.id} planKey={planKey} path={path} alt={alt} />)}</div>}
          </div>
        </div>
      )}

      <footer className="plan-ready-actions">
        {state ? <span className="plan-ready-state">{state}</span> : (
          <>
            <span className="plan-ready-split" ref={split}>
              <button type="button" className="plan-ready-go" disabled={busy || running || queued || thread?.goal?.status === "active" || !project}
                data-tooltip={running ? "Wright is still finishing its reply" : CHOICES[choice].detail} onClick={start}>
                {CHOICES[choice].label}
              </button>
              <button type="button" className="plan-ready-caret" aria-label="Choose how to implement" aria-haspopup="menu" aria-expanded={menuOpen}
                disabled={busy} onClick={() => setMenuOpen((open) => !open)}>
                <ChevronDown size={14} strokeWidth={2} />
              </button>
            </span>
            <button type="button" className="plan-ready-change" disabled={busy} onClick={change}>No, plan needs changes</button>
            <Menu open={menuOpen} onClose={() => setMenuOpen(false)} anchor={split.current} label="How to implement" minWidth={300}
              items={(Object.keys(CHOICES) as Choice[]).map((key) => ({
                key, label: CHOICES[key].label, checked: key === choice,
                onSelect: (close: () => void) => { close(); pick(key); },
              }))} />
          </>
        )}
      </footer>
      {error && <p role="alert" className="plan-ready-error">{error}</p>}
    </section>
  );
}
