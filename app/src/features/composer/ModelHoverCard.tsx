/**
 * The model being pointed at: who makes it, what it can take in, and what it
 * costs, with its place on the price scale. The card sits beside the picker,
 * level with its row, and moves with the highlight. It is a reading aid only:
 * nothing in it can be clicked, and the row's own label carries the same facts
 * for a screen reader.
 */
import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { OpenRouterModel } from "@/protocol/messages";
import { formatContextLength } from "@/lib/format";
import { REASONING_EFFORT_LABELS } from "@/lib/reasoningEffort";
import { cleanModelName, modelContextInfo, modelProviderLabel, modelTier } from "./modelCatalog";
import { costPosition, isFreeModel, isNewModel, modelRates } from "./modelPickerModel";
import { BrandMark } from "./modelPresentation";

const GAP = 8;
const EDGE = 8;
const ROW_HEIGHT = 28;
/** Raises the card so its title reads on the same line as the row's name. */
const LIFT = 8;

const INPUTS = [["text", "text"], ["image", "images"], ["audio", "audio"], ["video", "video"], ["file", "files"]] as const;

const tokens = (count: number) => formatContextLength(count).replace(/k$/, "K");
/** "$15", "$1.5", "$0.27": a rate with no zeros it does not need. */
const rate = (value: number | null) => value === null ? "—" : value === 0 ? "Free" : `$${+value.toFixed(value < 0.1 ? 3 : 2)}`;

function reasoningRange(model: OpenRouterModel): string | null {
  const efforts = model.reasoningEfforts ?? [];
  if (!efforts.length) return model.supportsReasoning ? "Built in" : null;
  const first = REASONING_EFFORT_LABELS[efforts[0]!], last = REASONING_EFFORT_LABELS[efforts.at(-1)!];
  return first === last ? first : `${first} to ${last}`;
}

export function ModelHoverCard({ model, panel, rowId, plan }: {
  model: OpenRouterModel;
  /** The picker panel the card sits beside. */
  panel: HTMLElement | null;
  /** The DOM id of the model's row, which the card stays level with. */
  rowId: string;
  /** The provider is a subscription: its models are paid for by the plan, not per token. */
  plan: boolean;
}) {
  const card = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!panel) return;
    const row = document.getElementById(rowId);
    const list = row?.closest<HTMLElement>(".mp-list") ?? null;
    const place = () => {
      const element = card.current;
      if (!element) return;
      const bounds = panel.getBoundingClientRect();
      const { width, height } = element.getBoundingClientRect();
      // To the right of the panel; to its left only when the window has no room there.
      const left = bounds.right + GAP + width <= window.innerWidth - EDGE ? bounds.right + GAP
        : bounds.left - GAP - width >= EDGE ? bounds.left - GAP - width : null;
      // Level with the row, and still beside the list once the row has scrolled out of it.
      const within = list?.getBoundingClientRect() ?? bounds;
      const rowTop = row?.getBoundingClientRect().top ?? bounds.top;
      const level = Math.max(within.top, Math.min(rowTop, within.bottom - ROW_HEIGHT)) - LIFT;
      setPosition(left === null ? null : { left, top: Math.max(EDGE, Math.min(level, window.innerHeight - height - EDGE)) });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(panel);
    list?.addEventListener("scroll", place, { passive: true });
    window.addEventListener("resize", place);
    return () => {
      observer.disconnect();
      list?.removeEventListener("scroll", place);
      window.removeEventListener("resize", place);
    };
  }, [panel, model, rowId]);

  const tier = modelTier(model);
  const free = isFreeModel(model);
  const context = modelContextInfo(model).value;
  const accepts = INPUTS.filter(([id]) => model.inputModalities.includes(id)).map(([, word]) => word).join(", ");
  const facts: Array<[string, string | null | false | undefined]> = [
    ["Context", context !== null && tokens(context)],
    ["Max output", !!model.maxOutputTokens && tokens(model.maxOutputTokens)],
    ["Accepts", accepts && accepts[0]!.toUpperCase() + accepts.slice(1)],
    ["Reasoning", reasoningRange(model)],
    ["Released", !!model.createdAt && Number.isFinite(model.createdAt)
      && new Date(model.createdAt).toLocaleDateString(undefined, { month: "short", year: "numeric" })],
  ];
  const priced = free ? null : modelRates(model);
  const scale = costPosition(model);

  return createPortal(
    <div ref={card} className="mp-card" aria-hidden="true"
      style={{ left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? "visible" : "hidden" }}>
      <div className="mp-card-head">
        <BrandMark model={model} size={20} />
        <div>
          <h2>{cleanModelName(model)}</h2>
          <p>{modelProviderLabel(model)}</p>
        </div>
      </div>
      {(tier !== "standard" || free || plan || isNewModel(model, Date.now())) && (
        <div className="mp-card-chips">
          {tier === "tested" && <span className="mp-chip is-accent">Recommended</span>}
          {isNewModel(model, Date.now()) && <span className="mp-chip is-good">New</span>}
          {free && <span className="mp-chip is-good">Free</span>}
          {tier === "experimental" && <span className="mp-chip is-warn">Experimental</span>}
          {plan && <span className="mp-chip">In your plan</span>}
        </div>
      )}
      <dl className="mp-card-facts">
        {facts.map(([label, value]) => value && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
      {priced && (
        <div className="mp-card-cost">
          <div className="mp-card-cost-head">
            {/* A plan is not billed per token: these are the API's rates, shown to compare models. */}
            <span>{priced.kind === "list" ? "API price" : "Price"}</span>
            <span>per 1M tokens</span>
          </div>
          {scale !== null && <div className="mp-cost-bar" style={{ "--at": scale } as CSSProperties}><i /></div>}
          <dl className="mp-card-rates">
            <div><dt>Input</dt><dd>{rate(priced.rates.promptPer1M)}</dd></div>
            <div><dt>Cached</dt><dd>{rate(priced.rates.cachedPromptPer1M)}</dd></div>
            <div><dt>Output</dt><dd>{rate(priced.rates.completionPer1M)}</dd></div>
          </dl>
        </div>
      )}
    </div>,
    document.body,
  );
}
