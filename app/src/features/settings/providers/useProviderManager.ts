/**
 * Everything a screen needs to connect a provider: the saved profiles, each
 * program's sign-in state, the one connection being set up, and the actions.
 * The Providers page and the setup wizard both use it, so a key is saved and a
 * sign-in started the same way from either.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import {
  canManageProviders,
  providerClient,
  type ProviderInput,
  type ProviderState,
  type ProviderSummary,
} from "@/bridge/providers";
import { hostClient } from "@/bridge/client";
import { isTauriRuntime } from "@/lib/tauri";
import { useConnectionStore } from "@/state/connectionStore";
import { useProvidersStore } from "@/state/providersStore";
import type { CliProviderId, CliProviderStatus } from "@/protocol/messages";
import { useAnyRunning } from "@/state/threadsStore";
import { CLI_PROGRAMS, type CliBusy } from "./CliProviderPanel";
import type { ProviderBusy } from "./ProviderForm";
import { DRAFT_ID, draftConnection, endpointHost, providerInput, providerRows, providerTitle } from "./providerCatalog";

/** Where a message belongs: in one connection's dialog, or at the top of the page. */
export const PAGE = "page";

export interface Feedback {
  text: string;
  error: boolean;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Subscriptions that run through a program on this computer, which holds the sign-in. */
const CLI_PROVIDERS: CliProviderId[] = ["claude-code", "antigravity"];
export const isCliProvider = (kind: string): kind is CliProviderId => (CLI_PROVIDERS as string[]).includes(kind);

export type CliCheckState = "idle" | "checking" | "ready" | "error";
export type CliActionKind = "check" | "login" | "cancel_login" | "logout" | "update";

export function useProviderManager() {
  const hostProvider = useConnectionStore((state) => state.provider);
  const hostProviderKind = useConnectionStore((state) => state.providerKind);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const models = useConnectionStore((state) => state.models);
  const modelsError = useConnectionStore((state) => state.modelsError);
  const providerError = useConnectionStore((state) => state.providerError);
  const locked = useAnyRunning();
  const canManage = canManageProviders();
  const cli = useProvidersStore((state) => state.cli);
  const setCliStatus = useProvidersStore((state) => state.setCliStatus);

  const [loading, setLoading] = useState(() => canManage && useProvidersStore.getState().providers.length === 0);
  const [savedProviders, setProviders] = useState<ProviderSummary[]>(() => useProvidersStore.getState().providers);
  const [cliCheck, setCliCheck] = useState<Record<CliProviderId, CliCheckState>>(() => {
    const cached = useProvidersStore.getState().cli;
    return {
      "claude-code": cached["claude-code"] ? "ready" : "idle",
      antigravity: cached.antigravity ? "ready" : "idle",
    };
  });
  const [cliError, setCliError] = useState<Partial<Record<CliProviderId, string>>>({});
  const [cliManualUpdate, setCliManualUpdate] = useState<Partial<Record<CliProviderId, string>>>({});
  const [cliBusy, setCliBusy] = useState<{ provider: CliProviderId; kind: CliBusy } | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [form, setForm] = useState<ProviderInput | null>(null);
  const [original, setOriginal] = useState<ProviderInput | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState<{ kind: ProviderBusy; id: string } | null>(null);
  const [feedback, setFeedback] = useState<({ target: string } & Feedback) | null>(null);
  const mounted = useRef(true);
  const checkInFlight = useRef(new Set<CliProviderId>());
  const cliStateRef = useRef(cli);
  cliStateRef.current = cli;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const applyState = (state: ProviderState) => {
    setProviders(state.providers);
    useProvidersStore.getState().apply(state);
    if (state.message) setFeedback({ target: PAGE, text: state.message, error: false });
  };

  useEffect(() => {
    if (!canManage) return;
    void providerClient
      .list()
      .then(applyState)
      .catch((error) => setFeedback({ target: PAGE, text: errorText(error), error: true }))
      .finally(() => setLoading(false));
    if (!isTauriRuntime()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listen<ProviderState>("provider-state", (event) => applyState(event.payload)).then((dispose) => {
      if (disposed) dispose();
      else unlisten = dispose;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [canManage]);

  const applyCli = useCallback((provider: CliProviderId, data: unknown): boolean => {
    const status = data as CliProviderStatus | undefined;
    if (!status || typeof status.installed !== "boolean") return false;
    setCliStatus(provider, status);
    setCliCheck((current) => ({ ...current, [provider]: "ready" }));
    setCliError((current) => {
      if (!current[provider]) return current;
      const next = { ...current };
      delete next[provider];
      return next;
    });
    return true;
  }, [setCliStatus]);

  /** Run a status check for one CLI program, coalescing overlapping calls and always settling cleanly. */
  const checkCli = useCallback((provider: CliProviderId, options: { userInitiated?: boolean } = {}) => {
    if (!canManage) return;
    if (checkInFlight.current.has(provider)) return;
    checkInFlight.current.add(provider);
    setCliCheck((current) => ({ ...current, [provider]: "checking" }));
    setCliError((current) => {
      if (!current[provider]) return current;
      const next = { ...current };
      delete next[provider];
      return next;
    });
    if (options.userInitiated) {
      setCliBusy({ provider, kind: "check" });
      setFeedback(null);
    }
    const { program } = CLI_PROGRAMS[provider];
    void hostClient
      .request({ type: "cli_provider_status", provider }, 35_000)
      .then((ack) => {
        if (!mounted.current) return;
        if (!ack.ok) throw new Error(ack.error || `${program} did not answer.`);
        if (!applyCli(provider, ack.data)) throw new Error(`${program} returned an unreadable status.`);
      })
      .catch((error) => {
        if (!mounted.current) return;
        const message = errorText(error);
        const hasCached = !!cliStateRef.current[provider];
        setCliCheck((current) => ({ ...current, [provider]: hasCached ? "ready" : "error" }));
        if (!hasCached || options.userInitiated) {
          setCliError((current) => ({ ...current, [provider]: message }));
        }
        if (options.userInitiated) setFeedback({ target: provider, text: message, error: true });
      })
      .finally(() => {
        checkInFlight.current.delete(provider);
        if (mounted.current && options.userInitiated) {
          setCliBusy((current) => (current?.provider === provider && current.kind === "check" ? null : current));
        }
      });
  }, [applyCli, canManage]);

  /** Ask the host about a program, update it, or start/cancel/end its sign-in. */
  const cliRequest = useCallback((provider: CliProviderId, kind: CliActionKind) => {
    if (kind === "check") {
      checkCli(provider, { userInitiated: true });
      return;
    }
    const busyKind: Exclude<CliBusy, "save" | "select" | "test" | null> = kind === "cancel_login" ? "check" : kind;
    setCliBusy({ provider, kind: busyKind });
    setFeedback(null);
    if (kind === "update") {
      setCliManualUpdate((current) => {
        if (!current[provider]) return current;
        const next = { ...current };
        delete next[provider];
        return next;
      });
    }
    const type = kind === "login"
      ? "cli_provider_login"
      : kind === "cancel_login"
        ? "cli_provider_cancel_login"
        : kind === "logout"
          ? "cli_provider_logout"
          : "cli_provider_update";
    const timeoutMs = kind === "update" ? 150_000 : 35_000;
    const { program } = CLI_PROGRAMS[provider];
    void hostClient
      .request({ type, provider }, timeoutMs)
      .then((ack) => {
        if (!mounted.current) return;
        if (kind === "update") {
          const payload = ack.data as { status?: CliProviderStatus; message?: string; manualCommand?: string } | undefined;
          if (payload?.status) applyCli(provider, payload.status);
          if (!ack.ok) {
            if (payload?.manualCommand) {
              setCliManualUpdate((current) => ({ ...current, [provider]: payload.manualCommand }));
            }
            throw new Error(ack.error || `${program} could not be updated.`);
          }
          setFeedback({ target: provider, text: payload?.message || `Updated ${program}.`, error: false });
          return;
        }
        if (!ack.ok) throw new Error(ack.error || `${program} did not answer.`);
        applyCli(provider, ack.data);
        if (kind === "logout") setFeedback({ target: provider, text: `Signed out of ${program} on this computer.`, error: false });
      })
      .catch((error) => {
        if (mounted.current) setFeedback({ target: provider, text: errorText(error), error: true });
      })
      .finally(() => {
        if (mounted.current) setCliBusy((current) => (current?.provider === provider ? null : current));
      });
  }, [applyCli, checkCli]);

  useEffect(() => {
    if (!canManage || !hostAlive) return;
    for (const provider of CLI_PROVIDERS) {
      checkCli(provider);
    }
  }, [canManage, hostAlive, checkCli]);

  useEffect(() => {
    if (!canManage) return;
    // A sign-in or update finishing is reported by the host, whoever triggered it.
    const unsubscribe = hostClient.subscribe((event) => {
      if (event.type === "cli_provider") applyCli(event.provider, event.status);
    });
    return unsubscribe;
  }, [applyCli, canManage]);

  // A program holds its own sign-in, so "connected" for its row is what the program reports.
  const providers = useMemo(
    () =>
      savedProviders.map((entry) => {
        if (!isCliProvider(entry.kind)) return entry;
        const status = cli[entry.kind];
        return { ...entry, configured: !!status?.installed && !!status.loggedIn, accountEmail: status?.email ?? null };
      }),
    [savedProviders, cli],
  );

  const rows = useMemo(() => providerRows(providers), [providers]);
  const draft = useMemo(draftConnection, []);
  const active = providers.find((entry) => entry.active) ?? null;
  // The host names the profile it was started with; while it restarts after a switch, it lags behind.
  const hostRunsActive =
    !!active && [active.name, active.kind].some((value) => value.toLowerCase() === hostProvider.toLowerCase());
  const activeWorking =
    !!active && hostAlive && hostProviderKind === active.kind && models.length > 0 && !providerError && !modelsError;
  const dirty = !!form && (JSON.stringify(form) !== JSON.stringify(original) || apiKey.trim().length > 0);

  const closeForm = () => {
    setOpenId(null);
    setForm(null);
    setOriginal(null);
    setApiKey("");
    // What the dialog was showing goes with it; a page message stays.
    setFeedback((current) => (current?.target === PAGE ? current : null));
  };

  const openForm = (summary: ProviderSummary) => {
    const input = providerInput(summary);
    if (summary.id === DRAFT_ID) input.id = undefined;
    setOpenId(summary.id);
    setForm(input);
    setOriginal(input);
    setApiKey("");
    setFeedback(null);
    if (isCliProvider(summary.kind) && !cliStateRef.current[summary.kind]) {
      checkCli(summary.kind);
    }
  };

  const run = async (
    kind: ProviderBusy,
    id: string,
    action: () => Promise<(Feedback & { target?: string }) | void>,
  ) => {
    setBusy({ kind, id });
    setFeedback(null);
    try {
      const result = await action();
      if (result) setFeedback({ target: result.target ?? id, text: result.text, error: result.error });
    } catch (error) {
      setFeedback({ target: id, text: errorText(error), error: true });
    } finally {
      setBusy(null);
    }
  };

  const save = (summary: ProviderSummary) =>
    run("save", summary.id, async () => {
      if (!form) return;
      const state = await providerClient.save({
        ...form,
        name: form.name.trim() || endpointHost(form.baseUrl),
        baseUrl: form.baseUrl.trim(),
        model: form.model.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
      });
      applyState(state);
      closeForm();
      const saved = state.providers.find((entry) => entry.id === (form.id ?? state.activeId));
      return {
        target: PAGE,
        text: `${saved ? providerTitle(saved) : providerTitle(form)} is in use. Wright is reconnecting with it.`,
        error: false,
      };
    });

  const select = (summary: ProviderSummary) =>
    run("select", summary.id, async () => {
      applyState(await providerClient.select(summary.id));
      return { target: PAGE, text: `Switched to ${providerTitle(summary)}.`, error: false };
    });

  const clearKey = (summary: ProviderSummary) =>
    run("clear", summary.id, async () => {
      applyState(await providerClient.clearKey(summary.id));
      setApiKey("");
      return {
        text: `Removed the ${providerTitle(summary)} key from Windows Credential Manager.`,
        error: false,
      };
    });

  const login = (summary: ProviderSummary) =>
    run("login", summary.id, async () => {
      const state = await providerClient.loginChatGpt();
      applyState(state);
      const connected = state.providers.find((entry) => entry.id === summary.id);
      if (connected && openId === summary.id) {
        const input = providerInput(connected);
        setForm(input);
        setOriginal(input);
      }
      return { text: "Signed in. Wright is loading the models your account includes.", error: false };
    });

  const logout = (summary: ProviderSummary) =>
    run("logout", summary.id, async () => {
      const state = await providerClient.logoutChatGpt();
      setProviders(state.providers);
      return { text: state.message || "Signed out of ChatGPT on this device.", error: false };
    });

  const testTools = (summary: ProviderSummary) =>
    run("test", summary.id, async () => {
      const ack = await hostClient.request({ type: "check_provider" }, 120_000);
      if (!ack.ok) throw new Error(ack.error || "The tool test failed.");
      return { text: "Tools work: the model called a tool and used its result.", error: false };
    });

  /** The model a program's new chats start with. */
  const saveModel = (summary: ProviderSummary, model: string) =>
    run("save", summary.id, async () => {
      applyState(await providerClient.save({ ...providerInput(summary), model }));
      return { text: `New chats start with ${model}.`, error: false };
    });

  const actionsOff = !canManage || busy !== null || locked;
  // The connection being set up: a saved one, a built-in kind not set up yet, or the new custom draft.
  const opened =
    openId === DRAFT_ID
      ? draft
      : ([...rows.subscription, ...rows.apiKey, ...rows.custom].find((entry) => entry.id === openId) ?? null);
  const dialogFeedback = opened && (feedback?.target === opened.id || feedback?.target === opened.kind) ? feedback : null;
  const pageFeedback = dialogFeedback ? null : feedback;

  return {
    canManage, locked, loading, providers, rows, draft, active, hostAlive, hostRunsActive, activeWorking, models, modelsError,
    cli, cliCheck, cliError, cliManualUpdate, cliBusy, opened, form, apiKey, busy, dirty, actionsOff, dialogFeedback, pageFeedback,
    openForm, closeForm, setApiKey,
    changeForm: (patch: Partial<ProviderInput>) => setForm((current) => current && { ...current, ...patch }),
    save, select, clearKey, login, logout, testTools, saveModel, cliRequest, checkCli,
  };
}

export type ProviderManager = ReturnType<typeof useProviderManager>;

/** What the open connection's form is busy with; another connection's action freezes it. */
export function formBusy(manager: ProviderManager): ProviderBusy | null {
  const { opened, busy } = manager;
  return opened && busy?.id === opened.id ? busy.kind : busy ? "select" : null;
}

/** What the open program's panel is busy with. */
export function programBusy(manager: ProviderManager): CliBusy {
  const { opened, busy, cliBusy } = manager;
  if (!opened) return null;
  return busy?.id === opened.id && (busy.kind === "select" || busy.kind === "save" || busy.kind === "test")
    ? busy.kind
    : cliBusy?.provider === opened.kind ? cliBusy.kind : null;
}
