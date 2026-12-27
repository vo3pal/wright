/**
 * The composer's model control: one pill naming the model and its reasoning
 * effort, opening the picker panel above it.
 *
 * This file owns what a choice does (the host requests, and what is remembered
 * per provider); ModelPickerPanel owns how the catalog is browsed.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Zap } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { ReasoningEffort, ServiceTier, SpeedSelection } from "@/protocol/messages";
import { hostClient } from "@/bridge/client";
import { providerTitle } from "@/features/settings/providers/providerCatalog";
import { REASONING_EFFORT_LABELS } from "@/lib/reasoningEffort";
import { useChatModel } from "@/state/chatModel";
import { useConnectionStore } from "@/state/connectionStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useProvidersStore } from "@/state/providersStore";
import { useAnyRunning, useIsRunning, useThreadsStore } from "@/state/threadsStore";
import { useUiStore } from "@/state/uiStore";
import { chatModels, cleanModelName, modelIdLabel } from "./modelCatalog";
import { ModelPickerPanel } from "./ModelPickerPanel";
import { loadPickerMemory, rememberRecent, savePickerMemory, type PickerMemory } from "./modelPickerModel";
import { BrandMark } from "./modelPresentation";
import { SPEED_LABELS } from "./EffortStrip";
import "./modelSelector.css";

const errorText = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);

export function ModelSelector({ threadId, draftSpeed, onDraftSpeed }: {
  threadId?: string;
  draftSpeed?: SpeedSelection;
  onDraftSpeed: (speed?: SpeedSelection) => void;
}) {
  const { models, modelsError, provider, providerId, providerKind, configured, awaitingCatalog } = useConnectionStore(useShallow((state) => ({
    models: state.models, modelsError: state.modelsError, provider: state.provider, providerId: state.providerId,
    providerKind: state.providerKind, configured: state.providerAuth.configured, awaitingCatalog: state.awaitingCatalog,
  })));
  // Each chat has its own model; a chat without one yet shows the default.
  const { model, reasoningEffort } = useChatModel(threadId);
  const savedSpeed = useThreadsStore((state) => threadId ? state.threads.find((thread) => thread.id === threadId)?.speed : undefined);
  const running = useIsRunning(threadId);
  const anyRunning = useAnyRunning();
  const hasContext = useThreadsStore((state) => !!threadId && (state.turnsByThread[threadId]?.length ?? 0) > 0);
  const keepContext = usePreferencesStore((state) => state.modelSwitchHistory);
  const setPreference = usePreferencesStore((state) => state.setPreference);
  const openSettings = useUiStore((state) => state.openSettings);
  const providers = useProvidersStore((state) => state.providers);
  const switchingTo = useProvidersStore((state) => state.switchingTo);
  const [open, setOpen] = useState(false);
  const [memory, setMemory] = useState<PickerMemory>(() => loadPickerMemory(localStorage, providerId));
  const [busy, setBusy] = useState(false);
  // Shown at once; the host's answer either confirms it or puts the old effort back.
  const [pendingEffort, setPendingEffort] = useState<ReasoningEffort | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const memoryRef = useRef(memory);
  memoryRef.current = memory;
  const requestVersion = useRef(0);
  const effortVersion = useRef(0);
  const catalogVersion = useRef(0);
  const catalogLoading = useRef(false);

  const current = models.find((entry) => entry.id === model);
  const speed = threadId ? savedSpeed : draftSpeed;
  const routeKey = current?.metadata?.routeKey ?? "";
  const validSpeed = speed && speed.model === model && speed.providerId === providerId && speed.routeKey === routeKey &&
    current?.serviceTiers?.includes(speed.tier) && !(speed.tier === "priority" && current.fastModeUnavailable);
  const tier = validSpeed ? speed.tier : current?.defaultServiceTier ?? "default";
  const accelerated = tier === "priority" || tier === "ultrafast";
  useEffect(() => {
    if (draftSpeed && !validSpeed && !awaitingCatalog) onDraftSpeed(undefined);
  }, [draftSpeed, validSpeed, awaitingCatalog, onDraftSpeed]);
  const available = useMemo(() => chatModels(models, providerKind), [models, providerKind]);
  // A shared model ID can have different effort ranges on Codex and the API.
  const efforts = current?.reasoningEfforts;
  const effort = pendingEffort ?? (efforts?.length && !efforts.includes(reasoningEffort)
    ? current?.defaultReasoningEffort ?? efforts[0]! : reasoningEffort);
  const effortLabel = configured && effort !== "none" && (!current || !!current.reasoningEfforts?.length) ? REASONING_EFFORT_LABELS[effort] : null;
  const name = !configured ? "Connect a model" : current ? cleanModelName(current) : modelIdLabel(model) || "Choose a model";
  const target = providers.find((entry) => entry.id === (switchingTo ?? providerId));
  const loading = switchingTo ? `Switching to ${target ? providerTitle(target) : "the new provider"}…`
    : awaitingCatalog || (refreshing && available.length === 0) ? "Loading models…" : null;

  const invalidateRequests = () => {
    requestVersion.current += 1; effortVersion.current += 1; catalogVersion.current += 1;
    catalogLoading.current = false;
  };
  useEffect(() => {
    useProvidersStore.getState().init();
    return invalidateRequests;
  }, []);
  useEffect(() => {
    invalidateRequests();
    setOpen(false); setBusy(false); setRefreshing(false); setPendingEffort(null); setError(null);
  }, [threadId]);
  // Another provider is another catalog: drop what was in flight, keep the panel open.
  useEffect(() => {
    invalidateRequests();
    setBusy(false); setRefreshing(false); setPendingEffort(null); setError(null);
    setMemory(loadPickerMemory(localStorage, providerId));
  }, [providerId]);
  useEffect(() => { setPendingEffort(null); }, [model]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3500);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const loadCatalog = useCallback(async (refresh = providerKind === "openrouter") => {
    if (catalogLoading.current) return;
    catalogLoading.current = true;
    const version = ++catalogVersion.current;
    setError(null); setRefreshing(true);
    try {
      const ack = await hostClient.request({ type: "get_models", refresh }, 25_000);
      if (version !== catalogVersion.current) return;
      if (!ack.ok) throw new Error(ack.error ?? "Could not refresh models. Try again.");
    } catch (reason) {
      if (version === catalogVersion.current) {
        const message = errorText(reason);
        setError(message.includes("timed out") ? "The model catalog took too long to respond. Try refreshing." : message);
      }
    } finally {
      if (version === catalogVersion.current) {
        catalogLoading.current = false;
        setRefreshing(false);
      }
    }
  }, [providerKind]);
  useEffect(() => {
    // A backend on its way down cannot answer; the one replacing it sends its catalog unasked.
    if (!open || switchingTo) return;
    void loadCatalog();
    if (providerKind !== "openrouter") return;
    const refreshVisibleCatalog = () => {
      if (document.visibilityState === "visible") void loadCatalog(true);
    };
    const timer = window.setInterval(refreshVisibleCatalog, 60_000);
    window.addEventListener("focus", refreshVisibleCatalog);
    document.addEventListener("visibilitychange", refreshVisibleCatalog);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshVisibleCatalog);
      document.removeEventListener("visibilitychange", refreshVisibleCatalog);
    };
  }, [open, switchingTo, providerId, providerKind, loadCatalog]);

  const updateMemory = (next: PickerMemory) => {
    setMemory(next);
    savePickerMemory(localStorage, providerId, next);
  };
  const choose = async (id: string) => {
    if (busy || loading) return;
    if (id === model) { setOpen(false); return; }
    const version = ++requestVersion.current;
    setBusy(true); setError(null);
    try {
      const ack = await hostClient.request({ type: "set_model", model: id, threadId, startWithHistory: keepContext });
      if (version !== requestVersion.current) return;
      if (!ack.ok) throw new Error(ack.error ?? "Could not switch models. Try again.");
      // The model left behind is as likely to be wanted again as the one chosen.
      updateMemory({ ...memoryRef.current, recent: rememberRecent(rememberRecent(memoryRef.current.recent, model), id) });
      const retained = (ack.data as { historyRetained?: boolean } | undefined)?.historyRetained ?? keepContext;
      setNotice(running ? "Model changed. The next request uses it." : retained ? "Model changed. Chat context kept." : "Model changed. Started with fresh context.");
      setOpen(false);
    } catch (reason) {
      if (version === requestVersion.current) {
        const message = errorText(reason);
        setError(message.includes("timed out") ? "Model switching took too long. Try again." : message);
      }
    } finally { if (version === requestVersion.current) setBusy(false); }
  };
  const chooseEffort = async (next: ReasoningEffort) => {
    if (busy) return;
    const version = ++effortVersion.current;
    setPendingEffort(next); setError(null);
    try {
      const ack = await hostClient.request({ type: "set_reasoning_effort", reasoningEffort: next, threadId });
      if (version !== effortVersion.current) return;
      if (!ack.ok) throw new Error(ack.error ?? "Could not change reasoning effort.");
      setNotice(`Reasoning effort set to ${REASONING_EFFORT_LABELS[next]}.${running ? " The next request uses it." : ""}`);
    } catch (reason) {
      if (version === effortVersion.current) setError(errorText(reason));
    } finally { if (version === effortVersion.current) setPendingEffort(null); }
  };
  const chooseSpeed = async (next: ServiceTier) => {
    if (busy || loading || !current?.serviceTiers?.includes(next)) return;
    const selection = { model, providerId, routeKey, tier: next };
    setError(null);
    if (!threadId) { onDraftSpeed(selection); return; }
    const version = ++requestVersion.current;
    setBusy(true);
    try {
      const ack = await hostClient.request({ type: "set_speed", threadId, speed: selection });
      if (version !== requestVersion.current) return;
      if (!ack.ok) throw new Error(ack.error ?? "Could not change speed.");
      setNotice(`Speed set to ${SPEED_LABELS[next]}.${running ? " Applies to the next request." : ""}`);
    } catch (reason) {
      if (version === requestVersion.current) setError(errorText(reason));
    } finally { if (version === requestVersion.current) setBusy(false); }
  };
  const chooseProvider = async (id: string) => {
    setError(null);
    try { await useProvidersStore.getState().select(id); }
    catch (reason) { setError(errorText(reason)); }
  };

  return <>
    <button ref={anchor} type="button" aria-haspopup="dialog" aria-expanded={open}
      aria-label={configured ? `Model: ${name}${effortLabel ? `, ${effortLabel} reasoning` : ""}${current?.serviceTiers ? `, ${SPEED_LABELS[tier]} speed` : ""}. Change model` : "Connect a model provider"}
      className={`model-trigger ${open ? "is-open" : ""}`}
      onClick={() => {
        if (!configured) { openSettings("providers"); return; }
        if (!open) { setError(null); setMemory(loadPickerMemory(localStorage, providerId)); }
        setOpen(!open);
      }}>
      {configured && model && <BrandMark model={current ?? model} size={16} />}
      <span className="model-trigger-name">{name}</span>
      {effortLabel && <span className={`model-trigger-effort ${effort === "ultra" ? "is-ultra" : ""}`}>{effortLabel}</span>}
      {accelerated && <Zap size={13} className={`model-trigger-speed ${tier === "ultrafast" ? "is-ultra" : ""}`} fill="currentColor" aria-hidden="true" />}
      <ChevronDown size={12} className="model-trigger-chevron" aria-hidden="true" />
    </button>
    <span className="sr-only" role="status">{notice}</span>
    <ModelPickerPanel open={open} anchor={anchor.current} onClose={() => setOpen(false)}
      models={loading ? [] : available} currentId={model} effort={effort} memory={memory} onMemory={updateMemory}
      tier={tier} onSpeed={(next) => void chooseSpeed(next)}
      locked={busy} usageWarning={hasContext && (keepContext || running)} loading={loading} refreshing={refreshing} error={error || modelsError}
      keepContext={keepContext} onKeepContext={(keep) => setPreference("modelSwitchHistory", keep)}
      onChoose={(id) => void choose(id)} onEffort={(next) => void chooseEffort(next)} onRefresh={() => void loadCatalog(true)}
      provider={{ id: target?.id ?? providerId, kind: target?.kind ?? providerKind, name: target ? providerTitle(target) : provider }}
      providers={providers} providerLock={anyRunning ? "A task is running. Finish or stop it to switch providers." : null}
      onProvider={(id) => void chooseProvider(id)} onManageProviders={() => { setOpen(false); openSettings("providers"); }} />
  </>;
}
