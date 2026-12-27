/**
 * Context meter — how much of the model's context window this chat is actually
 * using, sitting beside Send in the composer footer.
 *
 * A ring that fills as the window does; point at it (or focus it) for the
 * breakdown: how full the window is, what the last request was made of
 * (cached, written to cache, new input, output), when it will compact, and
 * whether the provider's cache has lapsed. Request estimates are labeled
 * until token counting or usage provides a count.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { useConnectionStore } from "@/state/connectionStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useThreadsStore } from "@/state/threadsStore";
import { useChatModel } from "@/state/chatModel";
import { formatContextLength, formatTokens } from "@/lib/format";
import type { TurnUsageState } from "@/state/turnReducer";
import { contextMeterModel, contextMeterHeadline, chatTotals } from "./contextMeterModel";

const EMPTY_USAGE: TurnUsageState[] = [];
const RING_RADIUS = 6.5;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

function Row({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <div className="flex items-center justify-between gap-3 text-[11px] leading-4">
      <span className="flex min-w-0 items-center gap-1.5 text-secondary">
        {color && <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ background: color }} />}
        <span className={color ? "" : "text-muted"}>{label}</span>
      </span>
      <span className="whitespace-nowrap text-secondary tabular-nums">{value}</span>
    </div>
  );
}

/** "3:19", or "1:02:05" for an hour-long cache. */
function formatCountdown(ms: number): string {
  const total = Math.ceil(ms / 1000);
  const [h, m, s] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function ContextMeter({ threadId }: { threadId: string | null }) {
  const visible = usePreferencesStore((state) => state.showContextMeter);
  const showEstimatedCost = usePreferencesStore((state) => state.showEstimatedCost);
  const usages = useThreadsStore(useShallow((state) =>
    threadId
      ? (state.turnsByThread[threadId]?.map((turn) => turn.usage) ?? EMPTY_USAGE)
      : EMPTY_USAGE,
  ));
  const modelId = useChatModel(threadId).model;
  const models = useConnectionStore((state) => state.models);
  const turns = useThreadsStore((state) => threadId ? state.turnsByThread[threadId] : undefined);

  // `open` is what the pointer or focus asks for; `coords` places the breakdown.
  // `now` ticks while it is open, for the cache countdown.
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ right: number; bottom: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const triggerRef = useRef<HTMLButtonElement>(null);

  const totals = useMemo(() => chatTotals(usages), [usages]);
  const catalogModel = models.find((candidate) => candidate.id === modelId);
  const view = contextMeterModel(modelId, catalogModel, turns ?? [], now);
  const {usage, budget, limit} = view;

  useEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }

    const updatePosition = () => {
      if (!triggerRef.current) return;
      const rect = triggerRef.current.getBoundingClientRect();
      setCoords({
        right: Math.max(8, window.innerWidth - rect.right),
        bottom: window.innerHeight - rect.top + 6,
      });
    };

    updatePosition();
    setNow(Date.now());
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open]);

  // Nothing measured and no catalog entry: say nothing rather than invent a
  // baseline for a request that has not happened yet.
  if (!visible || (!usage && !budget && view.displayLimit === null)) return null;

  const used = view.used ?? 0;
  const fraction = view.fraction;
  const measured = view.used !== null && view.displayLimit !== null;
  const tone = fraction >= 0.9 ? "is-full" : fraction >= 0.75 ? "is-high" : "";
  const barTone =
    fraction >= 0.9 ? "bg-fail" : fraction >= 0.75 ? "bg-warn" : "bg-secondary";

  // What the last request was made of, cheapest first. Once the provider's
  // cache has lapsed there is one part: everything is new input again.
  // A provider that reports a whole message at once gets the same rows, for that message.
  const breakdown = view.request ?? view.message;
  const parts = breakdown ? [
    { label: "Cached", tokens: breakdown.cached, color: "var(--pass)" },
    { label: "Cache write", tokens: breakdown.cacheWrite, color: "var(--accent)" },
    { label: "Input", tokens: breakdown.input, color: "var(--cost-3)" },
  ].filter((part) => part.tokens > 0) : [];
  const callsLabel = (calls: number) => `${calls} ${calls === 1 ? "call" : "calls"}`;

  const details: Array<[string, string]> = [];
  if (view.used === null && view.displayLimit !== null) details.push(["Window", formatContextLength(view.displayLimit)]);
  if (view.providerCompaction) details.push([`Compacted by ${view.providerCompaction.source}`, `${formatTokens(view.providerCompaction.from)} → ${formatTokens(view.providerCompaction.to)}`]);
  if (view.compactAt !== undefined) details.push(["Auto-compact at", `${formatTokens(view.compactAt)}${view.displayLimit ? ` (${Math.round(view.compactAt / view.displayLimit * 100)}%)` : ""}`]);
  if (totals.promptTokens > 0 && view.cacheTtlMs) details.push(["Cache hit rate", `${Math.round(totals.cachedTokens / totals.promptTokens * 100)}%`]);
  if (totals.calls > 0 && !(view.live && totals.tokens === 0)) details.push(["Tokens processed", `${formatTokens(totals.tokens)} · ${totals.calls} ${totals.calls === 1 ? "call" : "calls"}`]);
  if (showEstimatedCost && totals.costUsd > 0) details.push(["Est. cost", `$${totals.costUsd.toFixed(totals.costUsd < 1 ? 4 : 2)}`]);

  const limitNotice = catalogModel?.metadata?.status === "unknown" ? "Model limits unavailable"
    : catalogModel?.metadata?.status === "stale" ? "Using cached limits"
    : fraction >= 0.9 ? "Context nearly full" : null;

  return (
    <div className="composer-context-meter relative inline-flex items-center">
      <button
        ref={triggerRef}
        type="button"
        data-tooltip=""
        aria-label={
          usage
            ? `Context used: ${used.toLocaleString()} tokens${
                limit ? `; current input allowance ${limit.toLocaleString()}` : ""
              }`
            : `Context window: ${view.displayLimit?.toLocaleString() ?? "unknown"} tokens`
        }
        aria-expanded={open}
        onPointerEnter={() => setOpen(true)}
        onPointerLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className={`context-ring ${tone} ${open ? "is-open" : ""}`}
      >
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
          <circle className="context-ring-track" cx="9" cy="9" r={RING_RADIUS} />
          {measured && (
            <circle
              className="context-ring-fill"
              cx="9"
              cy="9"
              r={RING_RADIUS}
              strokeDasharray={RING_LENGTH}
              // A sliver even when nearly empty, so a measured chat never reads as unmeasured.
              strokeDashoffset={RING_LENGTH * (1 - Math.max(0.03, fraction))}
            />
          )}
        </svg>
      </button>

      {/* On the page itself: the composer's dock is its own stacking layer, and the pill above it would cover the breakdown. */}
      {coords && createPortal(
        <div
          role="tooltip"
          aria-label="Context usage"
          style={{
            position: "fixed",
            right: coords.right,
            bottom: coords.bottom,
            width: 236,
            maxWidth: "calc(100vw - 16px)",
            zIndex: 60,
          }}
          className="context-breakdown composer-popover pointer-events-none select-none rounded-xl border bg-surface px-3 py-2.5 shadow-(--popover-shadow)"
        >
          <div className="text-[11px] leading-snug text-muted">{contextMeterHeadline(view)}</div>

          {measured && (
            <div className="mt-2 flex h-1 overflow-hidden rounded-full bg-surface-hover">
              {view.request && parts.length > 0 ? parts.map((part) => (
                <div
                  key={part.label}
                  className="h-full"
                  style={{ width: `${(part.tokens / view.request!.total) * Math.max(2, fraction * 100)}%`, background: part.color }}
                />
              )) : (
                <div
                  className={"h-full rounded-full " + barTone}
                  style={{ width: `${Math.max(2, fraction * 100)}%` }}
                />
              )}
            </div>
          )}

          {breakdown && (
            <div className="mt-2 space-y-1">
              {parts.map((part) => <Row key={part.label} label={part.label} value={formatTokens(part.tokens)} color={part.color} />)}
              {breakdown.output > 0 && <Row label="Output" value={formatTokens(breakdown.output)} color="var(--text-muted)" />}
            </div>
          )}
          {view.live && (
            <div className="mt-2 space-y-1">
              <div className="text-[10.5px] leading-4 text-muted">This message · {callsLabel(view.live.calls)}</div>
              <Row label="Output so far" value={`~${formatTokens(view.live.output)}`} color="var(--text-muted)" />
              <div className="text-[10.5px] leading-4 text-muted">Cached and input are counted when it finishes.</div>
            </div>
          )}

          {details.length > 0 && (
            <div className={"space-y-1 " + (breakdown || view.live ? "mt-2 border-t border-(--composer-border) pt-2" : "mt-2")}>
              {details.map(([label, value]) => <Row key={label} label={label} value={value} />)}
            </div>
          )}

          {view.cacheExpiresInMs !== null && (
            <p className="mt-2 text-[11px] leading-snug text-muted tabular-nums">
              Prompt cache expires in {formatCountdown(view.cacheExpiresInMs)}
            </p>
          )}
          {view.cacheExpired && (
            <p className="mt-2 text-[11px] leading-snug" style={{ color: "var(--cost-3)" }}>
              Prompt cache has expired. Higher cost expected.
            </p>
          )}
          {limitNotice && <p className="mt-2 text-[10.5px] leading-snug text-muted">{limitNotice}</p>}
        </div>,
        document.body,
      )}
    </div>
  );
}
