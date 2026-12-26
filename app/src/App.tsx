/**
 * Wright app shell: full-width top title bar above a sidebar and a single
 * curved workspace card. Chat is the whole app; Settings is the one full-pane
 * replacement.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties } from "react";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import { hostClient } from "@/bridge/client";
import { parseQuestions } from "@/protocol/questions";
import { isDemoHostEnabled } from "@/bridge/demoMode";
import { isTauriRuntime } from "@/lib/tauri";
import { setTaskbarUnreadCount } from "@/lib/taskbarUnread";
import { useConnectedProjectId, useConnectionStore } from "@/state/connectionStore";
import { usePlanStore } from "@/features/plan/planStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useStudioPluginStore } from "@/state/studioPluginStore";
import { useThreadsStore } from "@/state/threadsStore";
import { turnLabel } from "@/features/chat/turnCommand";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { normalizeSettingsSection, normalizeZoom, stepZoom, useUiStore } from "@/state/uiStore";
import { markOnboardingDone, onboardingDismissed, useOnboardingStore } from "@/state/onboardingStore";
import { shouldOfferOnboarding } from "@/features/onboarding/onboardingModel";
import { OnboardingWizard } from "@/features/onboarding/OnboardingWizard";
import { AppDialogs } from "@/features/shell/AppDialogs";
import { TooltipLayer } from "@/ui/Tooltip";
import { WindowChrome, WindowControls } from "@/features/shell/WindowChrome";
import { Sidebar } from "@/features/shell/Sidebar";
import { SearchOverlay } from "@/features/shell/SearchOverlay";
import { SettingsPane } from "@/features/settings/SettingsPane";
import { SettingsSidebar } from "@/features/settings/SettingsSidebar";
import { Workspace } from "@/features/workspace/Workspace";
import { useLayoutStore } from "@/features/workspace/layoutStore";
import { activePanel, focusedGroup, isSidePanel, listGroups } from "@/features/workspace/layoutModel";
import { setReducedMotion } from "@/lib/spring";
import { IS_MAIN_WINDOW, installWindows } from "@/features/workspace/windows";
import { voice } from "@/features/voice/voiceStore";
import { useUpdaterStore } from "@/features/updates/updaterStore";

const CHAT_WIDTHS = { narrow: "640px", default: "760px", wide: "920px" } as const;

/**
 * Holds the visual structure steady while the desktop host restores projects,
 * chats, provider status, and the Studio connection. This is intentionally a
 * quiet outline of the real app rather than a splash screen.
 */
function AppLoadingShell() {
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);

  return (
    <div aria-busy="true" aria-label="Loading Wright" className="flex h-full flex-col bg-sidebar">
      <div className="app-titlebar" data-tauri-drag-region>
        <div className="titlebar-drag" data-tauri-drag-region />
        <div className="titlebar-end" data-tauri-drag-region>
          <WindowControls />
        </div>
      </div>
      <div className="flex min-h-0 flex-1">
        <aside style={{ width: sidebarWidth }} className="flex shrink-0 flex-col bg-sidebar px-4 py-2">
          <div className="h-8 rounded-lg bg-surface/70" />
          <div className="mt-5 h-2.5 w-12 rounded-full bg-surface-hover/60" />
          <div className="mt-3 space-y-3">
            <div className="h-3 w-28 rounded-full bg-surface/80" />
            <div className="h-3 w-36 rounded-full bg-surface/60" />
            <div className="h-3 w-24 rounded-full bg-surface/50" />
          </div>
          <div className="mt-auto h-3 w-32 rounded-full bg-surface-hover/60" />
        </aside>
        <main className="flex min-w-0 flex-1 flex-col pr-2 pb-2">
          <div className="flex min-h-0 flex-1 items-center justify-center rounded-[10px] border border-border-strong/30 bg-canvas px-6">
            <div className="w-full max-w-[640px]">
              <div className="mx-auto mb-4 h-7 w-60 rounded-full bg-surface-hover/65" />
              <div className="flex h-[132px] flex-col rounded-[18px] border border-surface/40 bg-surface/80 p-4">
                <div className="h-3 w-52 rounded-full bg-surface-hover/70" />
                <div className="mt-auto flex items-end justify-between">
                  <div className="h-3 w-28 rounded-full bg-surface-hover/60" />
                  <div className="h-8 w-8 rounded-full bg-surface-hover/80" />
                </div>
              </div>
            </div>
          </div>
        </main>
      </div>
    </div>
  );
}

// ─── OS notifications ────────────────────────────────────────────────────────

async function maybeNotify(text: string, needsAttention: boolean, startedAt: number) {
  const { notificationsEnabled } = useUiStore.getState();
  const preferences = usePreferencesStore.getState();
  if (!notificationsEnabled) return;
  if (needsAttention ? !preferences.notificationAttention : !preferences.notificationCompleted) return;
  if (document.hasFocus()) return; // in-app dot covers the focused case
  const long = Date.now() - startedAt >= preferences.notificationMinSeconds * 1_000;
  if (!long && !needsAttention) return;
  try {
    if (!(await isPermissionGranted())) {
      const granted = await requestPermission();
      if (granted !== "granted") return;
    }
    sendNotification({ title: "Wright", body: text });
  } catch {
    // notifications are best-effort ambient signal
  }
}

// ─── Root ─────────────────────────────────────────────────────────────────────

export default function App() {
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const sidebarWidth = useUiStore((s) => s.sidebarWidth);
  const surface = useUiStore((s) => s.surface);
  const theme = useUiStore((s) => s.theme);
  const zoom = useUiStore((s) => s.zoom);
  const density = usePreferencesStore((s) => s.density);
  const chatWidth = usePreferencesStore((s) => s.chatWidth);
  const setSearchOpen = useUiStore((s) => s.setSearchOpen);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const setSidebarCollapsed = useUiStore((s) => s.setSidebarCollapsed);
  const recordLocation = useUiStore((s) => s.recordLocation);
  const selectedThreadId = useThreadsStore((s) => s.selectedThreadId);
  const unreadActivity = useThreadsStore((s) => s.activity);
  const unreadCount = useMemo(() => Object.values(unreadActivity).filter(Boolean).length, [unreadActivity]);
  const pendingNewChat = useThreadsStore((s) => s.pendingNewChat);
  const threads = useThreadsStore((s) => s.threads);
  const connection = useConnectionStore((s) => s.connection);
  const connectedProjectId = useConnectedProjectId();
  const bootstrapped = useConnectionStore((s) => s.bootstrapped);
  const hostAlive = useConnectionStore((s) => s.hostAlive);
  const onboardingOpen = useOnboardingStore((s) => s.open);
  const onboardingOffered = useRef(false);
  const selectThread = useThreadsStore((s) => s.selectThread);
  const startNewChat = useThreadsStore((s) => s.startNewChat);
  const navigationInitialized = useRef(false);

  // Preview deep link: ?demo=1&settings=providers opens a settings page directly.
  useEffect(() => {
    if (!bootstrapped || !isDemoHostEnabled()) return;
    const section = normalizeSettingsSection(new URLSearchParams(window.location.search).get("settings"));
    if (section) useUiStore.getState().openSettings(section);
  }, [bootstrapped]);

  // First run: the setup wizard opens by itself once, when the backend has really reported in.
  // It opens before that render is painted, so the app behind it never shows for a frame.
  useLayoutEffect(() => {
    if (!bootstrapped || !hostAlive || onboardingOffered.current) return;
    onboardingOffered.current = true;
    const { hasConnectedOnce } = useConnectionStore.getState();
    // Preview: ?demo=1&onboarding=1 always shows it, from the hello (&hello=0 starts at the steps).
    const preview = isDemoHostEnabled() ? new URLSearchParams(window.location.search) : null;
    if (preview?.get("onboarding") === "1") {
      const requested = preview.get("step");
      const startStep = requested === "preferences" || requested === "provider" || requested === "studio" || requested === "cloud" || requested === "done"
        ? requested
        : preview.get("hello") === "0" ? undefined : "hello";
      useOnboardingStore.getState().start(startStep);
    } else if (shouldOfferOnboarding({ mainWindow: IS_MAIN_WINDOW, hostAlive, hasConnectedOnce, dismissed: onboardingDismissed() })) {
      useOnboardingStore.getState().startFirstRun();
    } else if (hasConnectedOnce) {
      markOnboardingDone();
    }
  }, [bootstrapped, hostAlive]);

  useEffect(() => {
    const checkPlugin = () => { void useStudioPluginStore.getState().check(); };
    checkPlugin();
    window.addEventListener("focus", checkPlugin);
    return () => window.removeEventListener("focus", checkPlugin);
  }, []);

  // Pop-out windows: tear-off, restoring them at launch, and handing panes back.
  useEffect(() => installWindows(), []);
  useEffect(() => {
    if (!IS_MAIN_WINDOW) return;
    const timer = window.setTimeout(() => void voice.prepare(), 4000);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!IS_MAIN_WINDOW) return;
    return useUpdaterStore.getState().start();
  }, []);
  // A pop-out is for its chats; the sidebar starts out of the way.
  useEffect(() => { if (!IS_MAIN_WINDOW) setSidebarCollapsed(true); }, [setSidebarCollapsed]);
  // Windows share storage, so a theme chosen in one reaches the others.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === "wright.theme" && (event.newValue === "mocha" || event.newValue === "latte")) {
        useUiStore.setState({ theme: event.newValue });
      }
      if (event.key === "wright.zoom") useUiStore.setState({ zoom: normalizeZoom(event.newValue ?? 1) });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // Springs follow the system's reduced-motion setting.
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReducedMotion(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  // Theme is a root token swap.
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    document.documentElement.dataset.density = density;
  }, [density]);

  // Zoom is the webview's own, so layout and pointer maths stay in one scale.
  useEffect(() => {
    if (isTauriRuntime()) void getCurrentWebview().setZoom(zoom).catch(() => undefined);
  }, [zoom]);

  useEffect(() => {
    document.title = unreadCount ? `(${unreadCount}) Wright` : "Wright";
    if (IS_MAIN_WINDOW) setTaskbarUnreadCount(unreadCount);
  }, [unreadCount]);

  useEffect(() => useThreadsStore.subscribe((state, previous) => {
    if (state.activity === previous.activity) return;
    try {
      localStorage.setItem("wright.unreadChats", JSON.stringify(Object.keys(state.activity).filter((id) => state.activity[id])));
    } catch { /* best effort */ }
  }), []);

  useEffect(() => {
    const markVisibleChatRead = () => {
      // Every chat on screen counts as read, not only the focused one.
      const { selectedThreadId: focused, visibleThreadIds, markRead } = useThreadsStore.getState();
      if (useUiStore.getState().surface.kind === "chat" && document.visibilityState === "visible" && document.hasFocus()) {
        for (const threadId of new Set([...(focused ? [focused] : []), ...visibleThreadIds])) markRead(threadId);
      }
    };
    markVisibleChatRead();
    window.addEventListener("focus", markVisibleChatRead);
    document.addEventListener("visibilitychange", markVisibleChatRead);
    return () => {
      window.removeEventListener("focus", markVisibleChatRead);
      document.removeEventListener("visibilitychange", markVisibleChatRead);
    };
  }, [selectedThreadId, surface]);

  // Keep the transcript usable when a desktop window is narrowed after
  // launch. We deliberately do not auto-expand on grow: that would undo a
  // user's manual sidebar choice.
  useEffect(() => {
    const collapseIfNarrow = () => {
      if (window.innerWidth < 960 && useUiStore.getState().surface.kind !== "settings") {
        setSidebarCollapsed(true);
      }
    };
    collapseIfNarrow();
    window.addEventListener("resize", collapseIfNarrow);
    return () => window.removeEventListener("resize", collapseIfNarrow);
  }, [setSidebarCollapsed]);

  // A view change is separate from Studio execution. This preserves the
  // browser-like back/forward trail without ever selecting a new Studio
  // target or pausing a running turn.
  useEffect(() => {
    // The initial empty shell is not a user-visited location. Waiting for a
    // chat (or Settings) avoids a misleading enabled Back button after the
    // automatic first-thread selection.
    if (!navigationInitialized.current && surface.kind === "chat" && !selectedThreadId) {
      return;
    }
    navigationInitialized.current = true;
    recordLocation({ surface, threadId: selectedThreadId });
  }, [recordLocation, selectedThreadId, surface]);

  // Host lifecycle: connect the IPC stream, subscribe stores, bootstrap.
  useEffect(() => {
    void hostClient.start().then(() => {
      hostClient.send({ type: "get_bootstrap" });
      hostClient.send({ type: "get_models" });
    });
    const unsubscribe = hostClient.subscribe((event) => {
      useThreadsStore.getState().applyHostEvent(event);
      useConnectionStore.getState().applyHostEvent(event);
      usePlanStore.getState().applyHostEvent(event);

      // A paused run needs the user, however short the task has been.
      if (IS_MAIN_WINDOW && event.type === "agent" && event.event.type === "approval_requested") {
        void maybeNotify(`Needs your approval: ${event.event.summary.title.slice(0, 80)}`, true, Date.now());
      }
      // So does a question: the run waits on the answer.
      if (IS_MAIN_WINDOW && event.type === "agent" && event.event.type === "tool_start" && event.event.name === "ask_user") {
        const asked = parseQuestions(event.event.params.questions)?.[0]?.question;
        if (asked) void maybeNotify(`Wright has a question: ${asked.slice(0, 80)}`, true, Date.now());
      }
      // Every window hears every event; only the main one speaks for the app.
      if (IS_MAIN_WINDOW && event.type === "agent" && event.event.type === "run_end") {
        const turns = useThreadsStore.getState().turnsByThread[event.threadId] ?? [];
        const turn = turns.find((t) => t.runId === event.event.runId);
        if (turn) {
          const needsAttention =
            !event.event.completed || turn.status === "indeterminate";
          const title = turnLabel(turn).trim().replace(/\s+/g, " ").slice(0, 60);
          maybeNotify(
            event.event.completed
              ? `Done — ${title}`
              : `Needs attention — ${title}`,
            needsAttention,
            turn.startedAt,
          );
        }
      }
    });
    return unsubscribe;
  }, []);

  // The host broadcasts one catalog to every window. Refresh even with the
  // picker closed, but don't wake a provider CLI while Wright is hidden.
  useEffect(() => {
    if (!IS_MAIN_WINDOW) return;
    const refreshIfDue = () => {
      if (document.visibilityState !== "visible") return;
      const state = useConnectionStore.getState();
      if (!state.hostAlive || state.restarting || !state.providerAuth.configured || state.awaitingCatalog) return;
      if (state.modelsFetchedAt && Date.now() - state.modelsFetchedAt < 5 * 60_000) return;
      hostClient.send({ type: "get_models", refresh: true });
    };
    const timer = window.setInterval(refreshIfDue, 60_000);
    document.addEventListener("visibilitychange", refreshIfDue);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshIfDue);
    };
  }, []);

  // A pending "New chat" is only an intent — no history or queued work is
  // tied to its project yet — so it follows the place open in Studio and a
  // first message never waits for a place that is closed. One started from a
  // project's own row (pinned) stays in that project.
  useEffect(() => {
    if (connectedProjectId && pendingNewChat && !pendingNewChat.pinned && pendingNewChat.projectId !== connectedProjectId) {
      startNewChat(connectedProjectId);
    }
  }, [connectedProjectId, pendingNewChat, startNewChat]);

  // Auto-select the connected project's most recent chat. A deliberate
  // "New chat" outranks it: never yank the user back into an older chat.
  useLayoutEffect(() => {
    if (selectedThreadId || pendingNewChat || connection.status !== "connected") return;
    // A window whose focused pane is a side panel with no chat in view (a Plan on its own), or a New tab, is left as it is.
    const focusedPanel = activePanel(focusedGroup(useLayoutStore.getState().layout));
    if (isSidePanel(focusedPanel) || focusedPanel?.kind === "newTab") return;
    const projectId = connection.info?.projectKey;
    if (!projectId) return;
    const candidate = threads
      .filter((thread) => thread.projectId === projectId && !thread.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (candidate) selectThread(candidate.id);
  }, [connection, pendingNewChat, selectThread, selectedThreadId, threads]);

  // Global shortcuts: search, sidebar toggle.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      // The setup wizard covers the app: only zoom still works behind it.
      if (useOnboardingStore.getState().open && !(mod && !e.altKey && ["=", "+", "-", "0"].includes(e.key))) return;
      if (mod && e.key === ",") {
        e.preventDefault();
        const ui = useUiStore.getState();
        if (ui.surface.kind === "settings") ui.closeSettings();
        else ui.openSettings();
      } else if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (useUiStore.getState().surface.kind === "settings") {
          document.querySelector<HTMLInputElement>('input[aria-label="Search settings"]')?.focus();
        } else {
          setSearchOpen(!useUiStore.getState().searchOpen);
        }
      } else if (mod && e.key.toLowerCase() === "b") {
        e.preventDefault();
        toggleSidebar();
      } else if (mod && !e.altKey && (e.key === "/" || e.code === "Slash")) {
        e.preventDefault();
        const ui = useUiStore.getState();
        ui.setAppDialog(ui.appDialog === "shortcuts" ? null : "shortcuts");
      } else if (mod && !e.altKey && isTauriRuntime() && ["=", "+", "-", "0"].includes(e.key)) {
        // A browser preview keeps the browser's own zoom.
        e.preventDefault();
        const ui = useUiStore.getState();
        ui.setZoom(e.key === "0" ? 1 : stepZoom(ui.zoom, e.key === "-" ? -1 : 1));
      } else if (useUiStore.getState().surface.kind !== "chat") {
        return;
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "g") {
        e.preventDefault();
        useLayoutStore.getState().toggleSidePanel("changes");
      } else if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === "m") {
        // Dictation: finish the recording that is running, or start one in the focused pane.
        e.preventDefault();
        voice.toggle();
      } else if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        useLayoutStore.getState().toggleSidePanel("plan");
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "t") {
        e.preventDefault();
        useLayoutStore.getState().openNewTab();
      } else if (mod && (e.key === "\\" || e.code === "Backslash")) {
        // Split the focused pane: to the right, or downwards with Shift.
        e.preventDefault();
        useLayoutStore.getState().splitFocused(e.shiftKey ? "bottom" : "right");
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "w") {
        const store = useLayoutStore.getState();
        const panel = activePanel(focusedGroup(store.layout));
        // Only take the key when there is a pane to close; the last chat stays.
        if (panel && (listGroups(store.layout).length > 1 || focusedGroup(store.layout).tabs.length > 1)) {
          e.preventDefault();
          store.close(panel.id);
        }
      } else if (mod && e.altKey && !e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown")) {
        if (listGroups(useLayoutStore.getState().layout).length > 1) {
          e.preventDefault();
          useLayoutStore.getState().focusNeighbour(e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1);
        }
      } else if (mod && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
        const store = useLayoutStore.getState();
        const group = listGroups(store.layout)[Number(e.key) - 1];
        if (group && listGroups(store.layout).length > 1) {
          e.preventDefault();
          store.focusGroup(group.id);
          requestAnimationFrame(() => document.querySelector<HTMLElement>('.pane.is-focused textarea[aria-label="Message Wright"]')?.focus());
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setSearchOpen, toggleSidebar]);

  // Browser previews intentionally have no desktop host unless the explicit
  // demo transport is enabled, so they remain immediately usable.
  const awaitingBootstrap = isTauriRuntime() || isDemoHostEnabled();
  // Without a host there is nothing to wait for before using the layout.
  useEffect(() => { if (!awaitingBootstrap) useLayoutStore.getState().restore(); }, [awaitingBootstrap]);

  // Someone who has not been through setup is about to see the wizard, not the app this outlines.
  if (awaitingBootstrap && !bootstrapped) return IS_MAIN_WINDOW && !onboardingDismissed() ? <div aria-busy="true" aria-label="Loading Wright" className="h-full bg-sidebar" /> : <AppLoadingShell />;

  if (onboardingOpen) {
    return (
      <div className="h-full bg-sidebar text-primary">
        <OnboardingWizard />
        <TooltipLayer />
      </div>
    );
  }

  return (
    <div
      className="app-shell relative flex h-full flex-col bg-sidebar text-primary"
      style={{ "--chat-content-width": CHAT_WIDTHS[chatWidth] } as CSSProperties}
    >
      <div className="flex min-h-0 flex-1">
        <div
          inert={sidebarCollapsed}
          aria-hidden={sidebarCollapsed}
          data-sidebar-frame
          // Clip with a small margin so the resize handle can extend past the
          // edge; overflow:hidden clipped half of its grab area away.
          style={{ width: sidebarWidth, marginLeft: sidebarCollapsed ? -sidebarWidth : 0, overflow: "clip", overflowClipMargin: 6 }}
          className={
            "shrink-0 " +
            (sidebarCollapsed ? "opacity-0" : "opacity-100")
          }
        >
          {surface.kind === "settings" ? <SettingsSidebar /> : <Sidebar />}
        </div>
        <main className="workspace-canvas relative flex min-w-0 flex-1 flex-col overflow-hidden" data-sidebar={sidebarCollapsed ? "closed" : "open"}>
          <div
            inert={surface.kind === "settings"}
            aria-hidden={surface.kind === "settings"}
            className={
              "absolute inset-0 flex min-h-0 flex-col " +
              (surface.kind === "settings" ? "pointer-events-none invisible opacity-0" : "visible opacity-100")
            }
          >
            <Workspace />
          </div>
          {surface.kind === "settings" && (
            <div className="absolute inset-0 flex flex-col">
              <SettingsPane />
            </div>
          )}
        </main>
      </div>
      <WindowChrome />
      <SearchOverlay />
      <AppDialogs />
      <TooltipLayer />
    </div>
  );
}
