import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Search, X } from "lucide-react";
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  useUiStore,
} from "@/state/uiStore";
import { SETTINGS_GROUPS } from "./settingsCatalog";
import "./settings.css";

export function SettingsSidebar() {
  const section = useUiStore((state) => state.settingsSection);
  const query = useUiStore((state) => state.settingsQuery);
  const closeSettings = useUiStore((state) => state.closeSettings);
  const setSection = useUiStore((state) => state.setSettingsSection);
  const setQuery = useUiStore((state) => state.setSettingsQuery);
  const sidebarWidth = useUiStore((state) => state.sidebarWidth);
  const setSidebarWidth = useUiStore((state) => state.setSidebarWidth);

  const [resizing, setResizing] = useState(false);
  const liveWidth = useRef<number | null>(null);
  const searching = query.trim().length > 0;

  useEffect(() => {
    if (!resizing) return;
    const cursor = document.body.style.cursor;
    const userSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    return () => {
      document.body.style.cursor = cursor;
      document.body.style.userSelect = userSelect;
    };
  }, [resizing]);

  const finishResize = () => {
    setResizing(false);
    if (liveWidth.current !== null && liveWidth.current !== sidebarWidth) {
      setSidebarWidth(liveWidth.current);
    }
    liveWidth.current = null;
  };

  return (
    <nav aria-label="Settings" className="sb settings-sidebar">
      <div className="sb-top-drag" data-tauri-drag-region />
      <div className="sb-nav">
        <button type="button" onClick={closeSettings} className="sb-nav-item sb-new-chat">
          <ArrowLeft size={15} strokeWidth={1.75} />
          <span>Back to chat</span>
        </button>

        <label className="settings-search-box">
          <Search size={15} strokeWidth={1.75} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
              }
            }}
            placeholder="Search settings…"
            aria-label="Search settings"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear settings search"
              className="settings-search-clear"
            >
              <X size={13} strokeWidth={1.75} />
            </button>
          ) : (
            <span className="settings-search-keys" aria-hidden="true">
              <kbd>Ctrl</kbd>
              <kbd>K</kbd>
            </span>
          )}
        </label>
      </div>

      <div className="sb-scroll">
        {SETTINGS_GROUPS.map(({ label, categories }) => (
          <section key={label} className="settings-nav-group" aria-label={label}>
            <h3 className="settings-nav-heading">{label}</h3>
            <div className="settings-nav-list">
              {categories.map(({ id, label: name, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSection(id)}
                  aria-current={!searching && id === section ? "page" : undefined}
                  className="sb-nav-item settings-nav-item"
                >
                  <Icon size={15} strokeWidth={1.75} />
                  <span>{name}</span>
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>

      <div
        role="separator"
        aria-label="Resize sidebar"
        aria-orientation="vertical"
        aria-valuemin={MIN_SIDEBAR_WIDTH}
        aria-valuemax={MAX_SIDEBAR_WIDTH}
        aria-valuenow={sidebarWidth}
        tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.currentTarget.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
          liveWidth.current = sidebarWidth;
          setResizing(true);
        }}
        onPointerMove={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          liveWidth.current = clampSidebarWidth(event.clientX);
          const frame = event.currentTarget.closest<HTMLElement>("[data-sidebar-frame]");
          if (frame) frame.style.width = `${liveWidth.current}px`;
        }}
        onPointerUp={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          finishResize();
        }}
        onPointerCancel={finishResize}
        onLostPointerCapture={finishResize}
        onDoubleClick={() => setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            setSidebarWidth(sidebarWidth + (event.key === "ArrowLeft" ? -12 : 12));
          } else if (event.key === "Home") {
            event.preventDefault();
            setSidebarWidth(MIN_SIDEBAR_WIDTH);
          } else if (event.key === "End") {
            event.preventDefault();
            setSidebarWidth(MAX_SIDEBAR_WIDTH);
          }
        }}
        className="group absolute top-10 bottom-2 -right-1 z-20 w-2 cursor-col-resize outline-none"
      >
        <span
          className={`pointer-events-none absolute top-2.5 bottom-2.5 left-1/2 w-px -translate-x-1/2 rounded-full transition-colors ${
            resizing ? "bg-muted" : "bg-transparent group-hover:bg-border-strong/85 group-focus-visible:bg-border-strong/85"
          }`}
        />
      </div>
    </nav>
  );
}
