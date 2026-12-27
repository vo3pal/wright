/**
 * The model picker's panel: search, the catalog in sections, the reasoning
 * effort of the model in use, and the provider the catalog comes from.
 *
 * Focus stays in the search field while the list is browsed, so typing always
 * filters; the highlighted row is shared by the arrow keys and the pointer.
 * The panel only browses. What a choice does is the caller's business.
 */
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { Bookmark, Check, ChevronsUpDown, Search, Server, SlidersHorizontal, TriangleAlert, X } from "lucide-react";
import type { OpenRouterModel, ReasoningEffort, ServiceTier } from "@/protocol/messages";
import type { ProviderKind, ProviderSummary } from "@/bridge/providers";
import { providerDefinition, providerTitle } from "@/features/settings/providers/providerCatalog";
import { formatContextLength, formatCost } from "@/lib/format";
import { REASONING_EFFORT_LABELS } from "@/lib/reasoningEffort";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { Popover } from "@/ui/Popover";
import { EffortStrip, SpeedStrip } from "./EffortStrip";
import { ModelHoverCard } from "./ModelHoverCard";
import { cleanModelName, modelContextInfo, modelProviderLabel } from "./modelCatalog";
import { isFreeModel, isNewModel, modelRates, pickerSections, priceTier, type PickerMemory } from "./modelPickerModel";
import { BrandMark } from "./modelPresentation";

/** How long a row is rested on before its details appear. */
const CARD_DELAY_MS = 300;
const SKELETON_WIDTHS = [58, 44, 66, 38, 52, 47];

export interface ModelPickerPanelProps {
  open: boolean;
  anchor: HTMLElement | null;
  onClose: () => void;
  /** The models this provider offers for chat. Empty while they load. */
  models: OpenRouterModel[];
  currentId: string;
  effort: ReasoningEffort;
  tier: ServiceTier;
  onSpeed: (tier: ServiceTier) => void;
  memory: PickerMemory;
  onMemory: (memory: PickerMemory) => void;
  /** Nothing can be changed: a change is on its way. */
  locked: boolean;
  usageWarning: boolean;
  /** Said in place of the list while there is no list to show. */
  loading: string | null;
  refreshing: boolean;
  error: string | null;
  keepContext: boolean;
  onKeepContext: (keep: boolean) => void;
  onChoose: (id: string) => void;
  onEffort: (effort: ReasoningEffort) => void;
  onRefresh: () => void;
  /** The provider in use, or the one being switched to. */
  provider: { id: string; kind: string; name: string };
  providers: ProviderSummary[];
  /** Why the provider cannot be switched right now, when it cannot. */
  providerLock: string | null;
  onProvider: (id: string) => void;
  onManageProviders: () => void;
}

function Highlight({ text, query }: { text: string; query: string }) {
  const search = query.trim();
  const at = text.toLowerCase().indexOf(search.toLowerCase());
  if (!search || at < 0) return <>{text}</>;
  return <>{text.slice(0, at)}<mark>{text.slice(at, at + search.length)}</mark>{text.slice(at + search.length)}</>;
}

function ProviderGlyph({ kind }: { kind: string }) {
  const definition = providerDefinition(kind as ProviderKind);
  return definition.icon
    ? <img src={definition.icon} alt="" width={14} height={14} className={`mp-provider-mark ${definition.monochrome ? "ai-brand-icon--mono" : ""}`} />
    : <Server size={13} strokeWidth={1.65} className="mp-provider-mark" aria-hidden="true" />;
}

/** Everything the row shows, in words. */
function describeRow(model: OpenRouterModel, current: boolean, saved: boolean, effort: string | null): string {
  const context = modelContextInfo(model).value;
  const priced = modelRates(model);
  return [
    cleanModelName(model),
    modelProviderLabel(model),
    context !== null && `${formatContextLength(context)} context`,
    isFreeModel(model) ? "free" : priced && priced.rates.promptPer1M !== null && priced.rates.completionPer1M !== null
      && `${priced.kind === "list" ? "API price " : ""}${formatCost(priced.rates.promptPer1M)} in, ${formatCost(priced.rates.completionPer1M)} out per million tokens`,
    saved && "saved",
    current && (effort ? `in use with ${effort} reasoning` : "in use"),
  ].filter(Boolean).join(", ");
}

export function ModelPickerPanel(props: ModelPickerPanelProps) {
  const { open, anchor, onClose, models, currentId, effort, memory, onMemory, locked, usageWarning, loading, refreshing, error, provider } = props;
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const [menu, setMenu] = useState<"options" | "providers" | null>(null);
  const [menuFromKeyboard, setMenuFromKeyboard] = useState(false);
  // The details card waits for the pointer or the arrow keys, then keeps up with them.
  const [browsing, setBrowsing] = useState(false);
  const [cardId, setCardId] = useState<string | null>(null);
  const [panel, setPanel] = useState<HTMLElement | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const body = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const optionsButton = useRef<HTMLButtonElement>(null);
  const providerButton = useRef<HTMLButtonElement>(null);
  const wasLoading = useRef(false);
  // The panel's last settled shape, held while a catalog loads so it does not shrink and regrow.
  const settled = useRef({ listHeight: 0, efforts: false, speeds: false });
  const pointer = useRef({ x: -1, y: -1 });
  const listId = useId();

  const sections = useMemo(() => pickerSections(models, { query, ...memory }), [models, query, memory]);
  const rows = useMemo(() => sections.flatMap((section) => section.models), [sections]);
  const indexById = useMemo(() => new Map(rows.map((entry, index) => [entry.id, index])), [rows]);
  const now = useMemo(() => Date.now(), [open]);
  const active = Math.max(0, Math.min(cursor, rows.length - 1));
  const activeId = rows[active]?.id ?? null;
  const current = models.find((entry) => entry.id === currentId);
  const efforts = current?.reasoningEfforts ?? [];
  const tiers = current?.serviceTiers ?? [];
  const claude = provider.kind === "claude-code";
  const effortLabel = efforts.length && effort !== "none" ? REASONING_EFFORT_LABELS[effort] : null;
  // Once showing, the card is always about the highlighted row, with no frame in between.
  const card = cardId !== null ? rows[active] : undefined;

  const rowId = (index: number) => `${listId}-${index}`;
  const reveal = (index: number, block: ScrollLogicalPosition = "nearest") => {
    // The first row brings its heading with it.
    if (index <= 0) list.current?.scrollTo({ top: 0 });
    else document.getElementById(rowId(index))?.scrollIntoView({ block });
  };
  /** Put the highlight on a model wherever the given arrangement lists it. */
  const follow = (id: string | null, next: { query: string } & PickerMemory, block?: ScrollLogicalPosition) => {
    const index = Math.max(0, pickerSections(models, next).flatMap((section) => section.models).findIndex((entry) => entry.id === id));
    setCursor(index);
    window.requestAnimationFrame(() => reveal(index, block));
  };

  useEffect(() => {
    if (!open) { setMenu(null); setBrowsing(false); setCardId(null); setAnnouncement(""); return; }
    setQuery("");
    follow(currentId, { query: "", ...memory }, "center");
  }, [open]);
  useLayoutEffect(() => { setPanel(open ? body.current?.parentElement ?? null : null); }, [open]);
  useLayoutEffect(() => {
    if (!open) settled.current = { listHeight: 0, efforts: false, speeds: false };
    else if (!loading) settled.current = { listHeight: list.current?.offsetHeight ?? 0, efforts: efforts.length > 0, speeds: tiers.length > 1 };
  });
  // A provider switch leaves the panel open; the new catalog starts from its model in use.
  useEffect(() => {
    if (open && wasLoading.current && !loading) { setQuery(""); follow(currentId, { query: "", ...memory }, "center"); }
    wasLoading.current = !!loading;
  }, [open, loading]);
  const cardShown = cardId !== null;
  useEffect(() => {
    if (!open || !browsing || menu || loading || !activeId) { setCardId(null); return; }
    if (cardShown) { setCardId(activeId); return; }
    const timer = window.setTimeout(() => setCardId(activeId), CARD_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [open, browsing, menu, loading, activeId, cardShown]);

  const changeQuery = (next: string) => {
    setQuery(next); setCursor(0); setBrowsing(false);
    list.current?.scrollTo({ top: 0 });
  };
  const clearQuery = () => { changeQuery(""); search.current?.focus(); };
  const move = (index: number) => {
    const next = Math.max(0, Math.min(rows.length - 1, index));
    setCursor(next); setBrowsing(true); reveal(next);
  };
  const onRowPointer = (event: MouseEvent, index: number) => {
    // Rows scrolling under a pointer at rest also report a move; only a real one takes the highlight.
    if (event.clientX === pointer.current.x && event.clientY === pointer.current.y) return;
    pointer.current = { x: event.clientX, y: event.clientY };
    if (index !== active) setCursor(index);
    if (!browsing) setBrowsing(true);
  };
  const toggleSaved = (model: OpenRouterModel, fromKeyboard: boolean) => {
    const saved = memory.saved.includes(model.id);
    const next = { ...memory, saved: saved ? memory.saved.filter((id) => id !== model.id) : [...memory.saved, model.id] };
    onMemory(next);
    setAnnouncement(`${cleanModelName(model)} ${saved ? "removed from saved" : "saved"}.`);
    // The row moves section. The keyboard goes with it; the pointer stays where it is.
    if (fromKeyboard) follow(model.id, { query, ...next });
  };
  const openMenu = (which: "options" | "providers", event: MouseEvent) => {
    setMenuFromKeyboard(event.detail === 0);
    setMenu(menu === which ? null : which);
  };

  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || loading) return;
    const target = rows[active];
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault(); move(active + (event.key === "ArrowDown" ? 1 : -1));
    } else if ((event.key === "Home" || event.key === "End") && !query && rows.length) {
      // With nothing typed there is no caret to send home.
      event.preventDefault(); move(event.key === "Home" ? 0 : rows.length - 1);
    } else if (event.key === "Enter" && target) {
      event.preventDefault(); props.onChoose(target.id);
    } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && target) {
      event.preventDefault(); toggleSaved(target, true);
    }
  };

  const optionItems: MenuEntry[] = [
    { key: "newest", label: "Newest first", checked: memory.newestFirst, onSelect: (close) => { close(); sort(true); } },
    { key: "oldest", label: "Oldest first", checked: !memory.newestFirst, onSelect: (close) => { close(); sort(false); } },
    { key: "after-sort", separator: true },
    { key: "context", label: "Keep chat context", toggle: true, checked: props.keepContext, onSelect: () => props.onKeepContext(!props.keepContext) },
    { key: "after-context", separator: true },
    { key: "refresh", label: refreshing ? "Refreshing models…" : "Refresh models", disabled: refreshing || !!loading,
      onSelect: (close) => { close(); props.onRefresh(); } },
  ];
  function sort(newestFirst: boolean) {
    if (newestFirst === memory.newestFirst) return;
    const next = { ...memory, newestFirst };
    onMemory(next);
    follow(activeId, { query, ...next });
  }

  const connected = props.providers.filter((entry) => entry.configured || entry.id === provider.id);
  const providerItems: MenuEntry[] = [
    ...connected.map((entry) => ({
      key: entry.id,
      label: <span className="mp-provider-item"><ProviderGlyph kind={entry.kind} />{providerTitle(entry)}</span>,
      checked: entry.id === provider.id,
      disabled: !!props.providerLock && entry.id !== provider.id,
      onSelect: (close: () => void) => { close(); if (entry.id !== provider.id) props.onProvider(entry.id); },
    })),
    ...(connected.length ? [{ key: "after-providers", separator: true as const }] : []),
    { key: "manage", label: "Manage providers…", onSelect: (close) => { close(); props.onManageProviders(); } },
  ];

  return <>
    <Popover open={open} onClose={onClose} anchor={anchor} width={tiers.length > 4 ? 324 : 292} align="end" label="Choose a model"
      className="model-picker-panel" holdOpen={menu !== null}
      onEscape={() => { if (query) clearQuery(); else onClose(); }}>
      <div ref={body} className="mp">
        <div className="mp-search">
          <Search size={13} strokeWidth={1.75} aria-hidden="true" />
          <input ref={search} role="combobox" aria-label="Search models" aria-expanded="true" aria-controls={listId} aria-autocomplete="list"
            aria-activedescendant={!loading && rows[active] ? rowId(active) : undefined} autoComplete="off" spellCheck={false}
            value={query} placeholder="Search models" onChange={(event) => changeQuery(event.target.value)} onKeyDown={onSearchKey} />
          {query && <button type="button" className="mp-icon-button" aria-label="Clear search" onClick={clearQuery}><X size={12} /></button>}
          <button ref={optionsButton} type="button" className={`mp-icon-button ${menu === "options" ? "is-open" : ""}`}
            aria-label="Sorting and options" aria-haspopup="menu" aria-expanded={menu === "options"}
            onClick={(event) => openMenu("options", event)}><SlidersHorizontal size={13} /></button>
        </div>
        {error && <p role="alert" className="mp-notice is-error">{error}</p>}
        {usageWarning && (
          <p className="mp-notice is-warning" title="The new model can’t reuse this chat’s prompt cache, so its first request reads the whole conversation again.">
            <TriangleAlert size={13} strokeWidth={1.8} aria-hidden="true" />Changing models mid-chat increases usage
          </p>
        )}
        <span role="status" className="sr-only">{announcement || loading || `${rows.length} ${rows.length === 1 ? "model" : "models"}`}</span>

        {/* Clicks in the list must not take focus from the search field. */}
        <div ref={list} id={listId} role="listbox" aria-label="Models" aria-busy={!!loading || refreshing} className="mp-list"
          style={loading && settled.current.listHeight ? { height: settled.current.listHeight } : undefined}
          onMouseDown={(event) => event.preventDefault()} onMouseLeave={() => setBrowsing(false)}>
          {loading ? (
            <div className="mp-loading">
              <p>{loading}</p>
              {SKELETON_WIDTHS.map((width, index) => (
                <div key={index} className="mp-skeleton-row" aria-hidden="true"><span /><span style={{ width: `${width}%` }} /></div>
              ))}
            </div>
          ) : rows.length === 0 ? (
            <div className="mp-empty">
              <p>{query.trim() ? `No models match “${query.trim()}”` : "No models available"}</p>
              <span>{query.trim() ? "Try a model or a lab’s name." : "Refresh the list, or use another provider."}</span>
              {query.trim()
                ? <button type="button" onClick={clearQuery}>Clear search</button>
                : <button type="button" disabled={refreshing} onClick={props.onRefresh}>{refreshing ? "Refreshing…" : "Refresh models"}</button>}
            </div>
          ) : sections.map((section) => (
            <div key={section.id} role="group" aria-label={section.label ?? undefined} className="mp-section">
              {section.label && <div className="mp-section-label" aria-hidden="true">{section.label}</div>}
              {section.models.map((entry) => {
                const index = indexById.get(entry.id)!;
                const isCurrent = entry.id === currentId;
                const saved = memory.saved.includes(entry.id);
                const name = cleanModelName(entry);
                const tier = priceTier(entry);
                return (
                  <div key={entry.id} id={rowId(index)} role="option" aria-selected={isCurrent} aria-disabled={locked || undefined}
                    aria-label={describeRow(entry, isCurrent, saved, effortLabel)}
                    className={`mp-row ${isCurrent ? "is-current" : ""} ${index === active ? "is-active" : ""}`}
                    onMouseMove={(event) => onRowPointer(event, index)}
                    onClick={() => props.onChoose(entry.id)}>
                    <BrandMark model={entry} size={14} />
                    <span className="mp-row-name"><Highlight text={name} query={query} /></span>
                    {isCurrent && effortLabel && <span className="mp-row-effort">{effortLabel}</span>}
                    <button type="button" tabIndex={-1} className="mp-row-save" aria-pressed={saved}
                      aria-label={`${saved ? "Remove" : "Save"} ${name}${saved ? " from saved" : ""}`}
                      onClick={(event) => { event.stopPropagation(); toggleSaved(entry, false); }}><Bookmark size={12} /></button>
                    {isCurrent ? <Check size={13} strokeWidth={2} className="mp-row-check" aria-hidden="true" /> : (
                      <span className="mp-row-end" aria-hidden="true">
                        {isNewModel(entry, now) && <span className="mp-tag is-new">New</span>}
                        {isFreeModel(entry) ? <span className="mp-tag is-free">Free</span>
                          : tier && <span className="mp-meter" data-tier={tier}><i /><i /><i /><i /></span>}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        <div className="mp-footer">
          {loading ? settled.current.efforts && <div className="mp-effort-placeholder" aria-hidden="true" />
            : efforts.length > 0 && <EffortStrip value={effort} efforts={efforts} disabled={locked} onChange={props.onEffort} />}
          {loading ? settled.current.speeds && <div className="mp-effort-placeholder" aria-hidden="true" />
            : tiers.length > 1 && <SpeedStrip value={props.tier} tiers={tiers} disabled={locked} onChange={props.onSpeed}
                unavailable={current?.fastModeUnavailable} claude={claude} />}
          {current?.fastModeUnavailable && <span className="mp-speed-warning">{current.fastModeUnavailable}</span>}
          <div className="mp-provider-line">
            <button ref={providerButton} type="button" className={`mp-provider ${menu === "providers" ? "is-open" : ""}`}
              aria-label={`Provider: ${provider.name}. Switch provider`} aria-haspopup="menu" aria-expanded={menu === "providers"}
              onClick={(event) => openMenu("providers", event)}>
              <ProviderGlyph kind={provider.kind} /><span>{provider.name}</span><ChevronsUpDown size={12} aria-hidden="true" />
            </button>
            {tiers.length > 1 && !current?.fastModeUnavailable && <span className="mp-speed-cost">
              {claude ? "Fast uses paid credits" : props.tier === "flex" ? "Lower cost, slower" :
                provider.kind === "openai" ? (tiers.includes("priority") ? "Fast costs extra" : "Flex costs less")
                : props.tier === "ultrafast" ? "Highest plan usage" : "Fast uses more quota"}
            </span>}
          </div>
        </div>
      </div>
    </Popover>
    <Menu open={open && menu === "options"} onClose={() => setMenu(null)} anchor={optionsButton.current} label="Sorting and options"
      align="end" minWidth={200} focusFirst={menuFromKeyboard} items={optionItems} />
    <Menu open={open && menu === "providers"} onClose={() => setMenu(null)} anchor={providerButton.current} label="Provider"
      minWidth={200} focusFirst={menuFromKeyboard} items={providerItems} note={props.providerLock} />
    {open && card && <ModelHoverCard model={card} panel={panel} rowId={rowId(active)} plan={provider.kind === "chatgpt" || provider.kind === "claude-code" || provider.kind === "antigravity"} />}
  </>;
}
