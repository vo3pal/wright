/**
 * How much Wright may do without asking. Read only
 * withholds every tool that changes Studio, so Wright can be pointed at a
 * real project safely. Ask first confirms each change, Auto confirms only
 * what cannot be undone, and Full auto still confirms Cloud writes. The choice belongs
 * to one chat and applies to its next message; it also becomes what new
 * chats start with.
 */
import { useRef, useState } from "react";
import { ChevronDown, FileText, MessageCircle, ShieldCheck, ShieldOff, Sparkles } from "lucide-react";
import { useLayoutStore } from "@/features/workspace/layoutStore";
import type { AccessMode } from "@/protocol/messages";
import { useComposerStore } from "@/state/composerStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { Menu } from "@/ui/Menu";

/** List the two building modes, the two that leave Studio untouched, then Full auto. */
export const ACCESS_MODE_OPTIONS: Array<{ value: AccessMode; label: string; detail: string; icon: typeof Sparkles }> = [
  { value: "ask_first", label: "Ask first", detail: "Asks before each change", icon: ShieldCheck },
  { value: "auto", label: "Auto", detail: "Asks before what cannot be undone", icon: Sparkles },
  { value: "read_only", label: "Read only", detail: "Answers without changing Studio", icon: MessageCircle },
  { value: "plan", label: "Plan", detail: "Plans the game before building", icon: FileText },
  { value: "full_auto", label: "Full auto", detail: "Only asks for uploads and shop changes", icon: ShieldOff },
];

export function AccessModeSelector({ chatKey }: { chatKey: string }) {
  const fallback = usePreferencesStore((state) => state.accessMode);
  const mode = useComposerStore((state) => state.access[chatKey]) ?? fallback;
  const setPreference = usePreferencesStore((state) => state.setPreference);
  const setAccess = useComposerStore((state) => state.setAccess);
  const [open, setOpen] = useState(false);
  const [fromKeyboard, setFromKeyboard] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const current = ACCESS_MODE_OPTIONS.find((entry) => entry.value === mode) ?? ACCESS_MODE_OPTIONS.find((entry) => entry.value === "auto")!;
  const Icon = current.icon;

  return <>
    <button ref={anchor} type="button" className={`access-trigger ${open ? "is-open" : ""} is-${mode.replace("_", "-")}`}
      aria-label={`Mode: ${current.label}. ${current.detail}`} aria-haspopup="menu" aria-expanded={open}
      data-tooltip={current.detail}
      onClick={(event) => { setFromKeyboard(event.detail === 0); setOpen(!open); }}>
      <Icon size={13} strokeWidth={1.75} aria-hidden="true" />
      <span>{current.label}</span>
      <ChevronDown size={12} aria-hidden="true" />
    </button>
    <Menu open={open} onClose={() => setOpen(false)} anchor={anchor.current} label="Mode" minWidth={164} focusFirst={fromKeyboard}
      items={ACCESS_MODE_OPTIONS.map((entry) => ({
        key: entry.value,
        icon: entry.icon,
        label: entry.label,
        tooltip: entry.detail,
        checked: mode === entry.value,
        onSelect: (close) => {
          close();
          setAccess(chatKey, entry.value);
          // Plan is chosen for a chat, never as what new chats start in; choosing it brings the plan into view.
          if (entry.value === "plan") useLayoutStore.getState().showSidePanel("plan");
          else setPreference("accessMode", entry.value);
        },
      }))} />
  </>;
}
