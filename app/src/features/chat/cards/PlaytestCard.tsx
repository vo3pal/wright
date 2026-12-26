/**
 * Playtest card: a lattice mark, a result pill, and a quiet console of what
 * the server and client printed. Warning and error pills filter the console.
 * A message that repeats is one row with its count (×862); an error's stack
 * opens under it.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Copy, Square } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useChatUiStore } from "@/state/chatUiStore";
import { playtestLogKey, type PlaytestCard as PlaytestState } from "@/state/turnReducer";
import type { LogEntry } from "@/protocol/messages";
import { AnimatedCollapse } from "../components/AnimatedCollapse";

type Filter = "all" | "warnings" | "errors";
type Tone = "live" | "pass" | "warn" | "fail" | "muted";

function PlaytestLattice() {
  return (
    <svg className="playtest-lattice" width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      {[0, 1, 2].map((row) => (
        <g key={row}>
          {[0, 1, 2].map((col) => (
            <path key={col} d="M0 -2.2 3.1 0 0 2.2 -3.1 0Z"
              transform={`translate(${12 + (col - row) * 4} ${6 + (col + row) * 3})`} />
          ))}
        </g>
      ))}
    </svg>
  );
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function logLabel(messageType: string): string {
  if (messageType === "MessageError") return "ERR";
  if (messageType === "MessageWarning") return "WRN";
  return "LOG";
}

function severity(messageType: string): "error" | "warning" | "output" {
  if (messageType === "MessageError") return "error";
  if (messageType === "MessageWarning") return "warning";
  return "output";
}

const countOf = (log: LogEntry) => log.count ?? 1;

/** The card's overall result: its words and colour. */
function outcome(card: PlaytestState, stopping: boolean): { label: string; tone: Tone } {
  if (stopping || card.status === "stopping") return { label: "Stopping", tone: "live" };
  if (card.status === "starting" || card.status === "loading") return { label: "Loading game", tone: "live" };
  if (card.status === "running") return { label: "Running", tone: "live" };
  if (card.status === "reconciling") return { label: "Reconnecting", tone: "live" };
  if (card.status === "indeterminate") return { label: card.unconfirmed === "start" ? "Start unconfirmed" : "Stop unconfirmed", tone: "warn" };
  if (card.status === "failed" || card.errorCount > 0) return { label: card.errorCount > 0 ? plural(card.errorCount, "error") : "Failed", tone: "fail" };
  if (card.stopOrigin || card.truncated || (card.captureStatus !== "receiving" && card.captureStatus !== "quiet")) return { label: "Stopped", tone: "muted" };
  return card.warningCount > 0 ? { label: plural(card.warningCount, "warning"), tone: "warn" } : { label: "Passed", tone: "pass" };
}

function emptyCopy(card: PlaytestState): string {
  if (card.status === "starting" || card.status === "loading") return "Loading the game…";
  if (card.status === "reconciling") return "Reconnecting to Studio…";
  if (card.status === "indeterminate") return card.unconfirmed === "start" ? "Studio may still be loading this game." : "Output capture unavailable.";
  if (card.status === "running") return card.captureStatus === "connecting" ? "Connecting to playtest output…" : "No output yet.";
  if (card.captureStatus === "quiet") return "Nothing was printed during this playtest.";
  return "Output capture unavailable.";
}

export function PlaytestCardView({ card }: { card: PlaytestState }) {
  const defaultView = usePreferencesStore((state) => state.playtestCardDefault);
  const saved = useChatUiStore((state) => state.activities[card.activityId]);
  const updateActivity = useChatUiStore((state) => state.updateActivity);
  const open = saved?.open ?? defaultView === "expanded";
  const bodyId = useId();
  const [filter, setFilter] = useState<Filter>("all");
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const running = card.status === "starting" || card.status === "loading" || card.status === "running" || card.status === "reconciling";
  const [openTraces, setOpenTraces] = useState<ReadonlySet<string>>(() => new Set());
  const toggleTrace = (key: string) => setOpenTraces((current) => {
    const next = new Set(current);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const visibleLogs = useMemo(() => {
    if (filter === "all") return card.logs;
    const kind = filter === "errors" ? "MessageError" : "MessageWarning";
    return card.logs.filter((log) => log.messageType === kind);
  }, [card.logs, filter]);

  useEffect(() => {
    if (!followRef.current || !bodyRef.current) return;
    bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [visibleLogs.length, open]);

  useEffect(() => { if (!running) setStopping(false); }, [running]);

  const stopPlaytest = () => {
    if (!running || stopping) return;
    setStopping(true);
    setStopError(null);
    void hostClient.request({ type: "stop_playtest", sessionId: card.sessionId })
      .then((ack) => {
        if (!ack.ok) {
          setStopping(false);
          setStopError(ack.error ?? "Studio could not stop this playtest.");
        }
      })
      .catch((error) => {
        setStopping(false);
        setStopError(error instanceof Error ? error.message : "Studio could not stop this playtest.");
      });
  };

  const copyVisible = async () => {
    const text = visibleLogs.map((log) => {
      const repeats = countOf(log) > 1 ? ` x${countOf(log)} (last ${(log.lastTimestamp ?? log.timestamp).toFixed(1)}s)` : "";
      const trace = log.trace ? `\n${log.trace.split("\n").map((line) => `    ${line}`).join("\n")}` : "";
      return `[${log.timestamp.toFixed(1)}s] ${logLabel(log.messageType)}${repeats}${log.source ? ` [${log.source}]` : ""} ${log.message}${trace}`;
    }).join("\n");
    await navigator.clipboard.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1_500);
  };

  const result = outcome(card, stopping);
  const toggle = () => updateActivity(card.activityId, { open: !open });
  const filters = ([
    { value: "warnings", count: card.warningCount, tone: "warn" },
    { value: "errors", count: card.errorCount, tone: "fail" },
  ] as const).filter((item) => item.count > 0);
  const liveCounts = result.tone === "live"
    ? [card.warningCount > 0 && plural(card.warningCount, "warning"), card.errorCount > 0 && plural(card.errorCount, "error")].filter(Boolean)
    : [];
  const loadingFor = (card.status === "starting" || card.status === "loading") && card.loadingMs
    ? `${Math.round(card.loadingMs / 1000)} s`
    : null;
  const subtitle = filter === "all"
    ? [card.mode === "play" ? "Play" : "Run", loadingFor ?? plural(card.logs.length, "message"), ...liveCounts].join(" · ")
    : `Showing ${filter} only`;
  const distinct = (kind: string) => card.logs.filter((log) => log.messageType === kind).length;

  return (
    <section className={`playtest-card is-${result.tone}`} aria-label={`Playtest, ${result.label}`}>
      <div className="playtest-card-head">
        <button type="button" className="playtest-card-toggle" aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
          <PlaytestLattice />
          <span className="playtest-card-title">Playtest</span>
          <span className="playtest-card-subtitle">{subtitle}</span>
        </button>
        <div className="playtest-card-actions">
          {open && card.logs.length > 0 && (
            <button type="button" className="playtest-card-icon is-reveal" onClick={() => void copyVisible()}
              aria-label={copied ? "Copied" : "Copy output"} title={copied ? "Copied" : "Copy output"}>
              {copied ? <Check size={13} /> : <Copy size={13} />}
            </button>
          )}
          {filters.length > 0 && result.tone !== "live" ? filters.map((item) => (
            <button key={item.value} type="button" className={`playtest-pill is-${item.tone} is-filter`} aria-pressed={filter === item.value}
              title={`${filter === item.value ? "Show all output" : `Show only ${item.value}`} (${plural(distinct(item.value === "errors" ? "MessageError" : "MessageWarning"), "different message")})`}
              onClick={() => { setFilter(filter === item.value ? "all" : item.value); if (!open) toggle(); }}>
              {plural(item.count, item.value === "warnings" ? "warning" : "error")}
            </button>
          )) : (
            <span className={`playtest-pill is-${result.tone}`}>
              {result.tone === "pass" && <Check size={11} strokeWidth={2.4} aria-hidden="true" />}
              {result.label}
            </span>
          )}
          {running && (
            <button type="button" className="playtest-stop-btn" disabled={stopping || !card.sessionId} onClick={stopPlaytest}>
              <Square size={8} fill="currentColor" strokeWidth={0} aria-hidden="true" />{stopping ? "Stopping" : "Stop"}
            </button>
          )}
          <button type="button" className="playtest-card-icon" aria-label={open ? "Collapse output" : "Expand output"}
            aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
            <ChevronDown size={13} strokeWidth={1.75} className={`playtest-chevron ${open ? "" : "is-closed"}`} aria-hidden="true" />
          </button>
        </div>
      </div>
      <AnimatedCollapse id={bodyId} open={open} className="inspection-group-collapse" innerClassName="inspection-group-collapse-inner">
        {() => <div className="playtest-console">
          <div
            ref={bodyRef}
            className="playtest-console-scroll selectable"
            onScroll={() => {
              const element = bodyRef.current;
              if (element) followRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
            }}
          >
            {card.truncated && <div className="playtest-console-note is-warn">Showing the latest 2,000 entries; earlier output was truncated.</div>}
            {visibleLogs.length === 0 && <div className="playtest-console-note">{card.logs.length > 0 ? `No ${filter}.` : emptyCopy(card)}</div>}
            {visibleLogs.map((log) => {
              const key = playtestLogKey(log);
              const traceOpen = openTraces.has(key);
              const count = countOf(log);
              return (
                <div key={key} className={`playtest-row is-${severity(log.messageType)}`}>
                  <span className="playtest-row-time">{log.timestamp.toFixed(1)}s</span>
                  <span className="playtest-row-source">{log.source ?? ""}</span>
                  <span className="playtest-row-message">
                    {log.message}
                    {log.trace && traceOpen && <span className="playtest-row-trace">{log.trace}</span>}
                  </span>
                  <span className="playtest-row-meta">
                    {count > 1 && (
                      <span className="playtest-row-count" title={`Happened ${count} times, last at ${(log.lastTimestamp ?? log.timestamp).toFixed(1)}s`}>
                        ×{count.toLocaleString()}
                      </span>
                    )}
                    {log.trace && (
                      <button type="button" className="playtest-row-trace-toggle" aria-expanded={traceOpen}
                        aria-label={traceOpen ? "Hide stack" : "Show stack"} title={traceOpen ? "Hide stack" : "Show stack"}
                        onClick={() => toggleTrace(key)}>
                        <ChevronDown size={12} strokeWidth={1.75} className={`playtest-chevron ${traceOpen ? "" : "is-closed"}`} aria-hidden="true" />
                      </button>
                    )}
                  </span>
                </div>
              );
            })}
          </div>
          {card.reconciliationMessage && (
            <div role={card.status === "indeterminate" ? "alert" : "status"} className={`playtest-console-foot ${card.status === "indeterminate" ? "is-warn" : ""}`}>{card.reconciliationMessage}</div>
          )}
          {stopError && <div role="alert" className="playtest-console-foot is-fail">{stopError}</div>}
        </div>}
      </AnimatedCollapse>
    </section>
  );
}
