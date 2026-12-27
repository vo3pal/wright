/**
 * Menu: the app's one dropdown and right-click menu.
 *
 * Dropdowns and the more compact Windows-style context menus share their behavior:
 * - Appears instantly. No fade, no slide; menus are tools, not moments.
 * - Labels, an optional shortcut letter on the right, separators, a check on
 *   the selected option, red for destructive items. Action menus (the
 *   composer's +) may lead each item with a quiet icon; pick-one menus don't,
 *   except the composer's mode menu, where each mode has its own icon.
 * - What a choice means, or why it is off, can be a tip beside the menu,
 *   shown while the row is pointed at or focused.
 * - Anchored below a trigger (dropdown) or at the pointer (right-click), then
 *   flipped and clamped so it always stays fully on screen.
 * - Arrow keys, Home/End, Enter, Escape, and each item's shortcut letter work
 *   while it is open. Hover and keyboard share one highlight.
 * - An item may cascade into a submenu beside it, as Windows menus do: hover,
 *   click, Right arrow or its first letter opens it; Left arrow or Escape
 *   steps back out.
 * - Closes on outside click, outside right-click, window blur and scrolling
 *   away from a pointer-anchored menu. Focus returns to whatever opened it.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight, type LucideIcon } from "lucide-react";

export interface MenuItem {
  key: string;
  label: ReactNode;
  /** A muted leading icon, for action menus. */
  icon?: LucideIcon;
  /** Shown on the right. A single letter is also an accelerator while the menu is open; longer text (e.g. "Ctrl K") is display only. */
  hint?: string;
  /** One quiet line under the label, for choices that need explaining. */
  detail?: string;
  /** What the choice means, or why it is off: a tip beside the menu while the row is pointed at or focused. */
  tooltip?: string;
  disabled?: boolean;
  /** Destructive items are the only ones that carry a color. */
  tone?: "default" | "danger";
  /** Marks the current choice in a pick-one menu. */
  checked?: boolean;
  /** `checked` is an on/off setting of its own, not one choice among the others. */
  toggle?: boolean;
  /** Entries shown in a submenu beside this item; such an item needs no onSelect. */
  submenu?: MenuEntry[];
  /** Receives close; async items may stay open to surface an error. */
  onSelect?: (close: () => void) => void;
}

export type MenuEntry = MenuItem | { key: string; separator: true };

export type MenuAnchor = HTMLElement | { x: number; y: number };

export interface MenuProps {
  open: boolean;
  onClose: () => void;
  anchor: MenuAnchor | null;
  items: MenuEntry[];
  /** Accessible name for the menu. */
  label: string;
  /** Element-anchored menus line up with the trigger's left or right edge. */
  align?: "start" | "end";
  /** Element-anchored menus open below the trigger, or beside it to the right. */
  side?: "below" | "right";
  minWidth?: number;
  /** Highlight the first (or checked) item on open, as when opened from the keyboard. */
  focusFirst?: boolean;
  /** Inline editors may commit on blur. Keep their focus and selection while choosing an edit. */
  keepEditorFocus?: boolean;
  /** Quiet constraint shown under the items. */
  note?: string | null;
  error?: string | null;
  /** Set on a submenu by the menu that opened it. */
  parent?: { tree: string; context: boolean; onBack: () => void };
}

const GAP = 4;
const EDGE = 8;
/** Align a submenu's first row with its opener (panel padding plus border or row margin). */
const SUBMENU_INSET = 5;
const CONTEXT_SUBMENU_INSET = 6;
const SUBMENU_OVERLAP = 1;
const SUBMENU_DELAY = 150;
const SUBMENU_WIDTH = 220;

const isSeparator = (entry: MenuEntry): entry is { key: string; separator: true } => "separator" in entry;

export function Menu({ open, onClose, anchor, items, label, align = "start", side = "below", minWidth = 180, focusFirst = false, keepEditorFocus = false, note, error, parent }: MenuProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const ownTree = useId();
  const tree = parent?.tree ?? ownTree;
  const nested = parent !== undefined;
  const context = parent?.context ?? (!!anchor && !(anchor instanceof HTMLElement));
  const parentRef = useRef(parent);
  parentRef.current = parent;
  const [submenu, setSubmenu] = useState<{ key: string; anchor: HTMLElement; focusFirst: boolean } | null>(null);
  const submenuRef = useRef(submenu);
  submenuRef.current = submenu;
  const hoverTimer = useRef<number | undefined>(undefined);
  const highlight = useCallback((row: HTMLButtonElement | null) => {
    if (keepEditorFocus) {
      panelRef.current?.querySelector("[data-highlight]")?.removeAttribute("data-highlight");
      row?.setAttribute("data-highlight", "");
    } else {
      (row ?? panelRef.current)?.focus({ preventScroll: true });
    }
  }, [keepEditorFocus]);

  const openSubmenu = (key: string, element: HTMLElement | null | undefined, viaKeyboard: boolean) => {
    window.clearTimeout(hoverTimer.current);
    if (element) setSubmenu({ key, anchor: element, focusFirst: viaKeyboard });
  };
  // Hovering switches submenus after a short pause, so crossing an item on the way into an open submenu does not swap it.
  const hover = (entry: MenuItem, element: HTMLElement) => {
    window.clearTimeout(hoverTimer.current);
    const current = submenuRef.current;
    const next = entry.submenu && !entry.disabled ? entry.key : null;
    if ((current?.key ?? null) === next) return;
    if (!current && next) { setSubmenu({ key: next, anchor: element, focusFirst: false }); return; }
    hoverTimer.current = window.setTimeout(() => setSubmenu(next ? { key: next, anchor: element, focusFirst: false } : null), SUBMENU_DELAY);
  };

  useEffect(() => { if (!open) setSubmenu(null); }, [open]);
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);

  // Measure the real panel, then place it: below (or at the pointer), flipped
  // above/left when it would leave the window, clamped inside the edges.
  useLayoutEffect(() => {
    if (!open || !anchor) { setPosition(null); return; }
    const place = () => {
      const panel = panelRef.current;
      if (!panel) return;
      const { width, height } = panel.getBoundingClientRect();
      const maxLeft = window.innerWidth - width - EDGE;
      const maxTop = window.innerHeight - height - EDGE;
      let left: number;
      let top: number;
      if (anchor instanceof HTMLElement) {
        const rect = anchor.getBoundingClientRect();
        if (side === "right") {
          const edge = nested ? anchor.closest(".menu")?.getBoundingClientRect() ?? rect : rect;
          const gap = nested ? -SUBMENU_OVERLAP : GAP;
          left = edge.right + gap;
          top = rect.top - (nested ? (context ? CONTEXT_SUBMENU_INSET : SUBMENU_INSET) : 0);
          if (left > maxLeft && edge.left - gap - width >= EDGE) left = edge.left - gap - width;
        } else {
          left = align === "end" ? rect.right - width : rect.left;
          top = rect.bottom + GAP;
          if (top > maxTop && rect.top - GAP - height >= EDGE) top = rect.top - GAP - height;
        }
      } else {
        left = anchor.x;
        top = anchor.y;
        if (left > maxLeft) left = anchor.x - width;
        if (top > maxTop) top = anchor.y - height;
      }
      setPosition({ left: Math.max(EDGE, Math.min(left, maxLeft)), top: Math.max(EDGE, Math.min(top, maxTop)) });
    };
    place();
    window.addEventListener("resize", place);
    if (anchor instanceof HTMLElement) window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, anchor, align, side, nested, context, items.length, note, error]);

  useEffect(() => {
    if (!open) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    const enabled = () => Array.from(panel?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? []);
    const focusAt = (index: number) => {
      const list = enabled();
      if (list.length) {
        const row = list[(index + list.length) % list.length]!;
        highlight(row);
        row.scrollIntoView({ block: "nearest" });
      }
    };
    const close = () => onCloseRef.current();
    const back = () => parentRef.current ? parentRef.current.onBack() : close();
    const itemElement = (key: string) => panel?.querySelector<HTMLElement>(`[data-menu-key="${CSS.escape(key)}"]`);

    const frame = window.requestAnimationFrame(() => {
      if (focusFirst) {
        const list = enabled();
        const checked = list.findIndex((item) => item.getAttribute("role") === "menuitemradio" && item.getAttribute("aria-checked") === "true");
        focusAt(checked >= 0 ? checked : 0);
      } else if (!nested && !keepEditorFocus) {
        // A submenu opened by hover leaves the highlight on the item that opened it.
        panel?.focus({ preventScroll: true });
      }
    });

    const onKey = (event: KeyboardEvent) => {
      // While a submenu is open, it answers the keyboard.
      if (submenuRef.current) return;
      const list = enabled();
      const current = keepEditorFocus ? list.findIndex((row) => row.hasAttribute("data-highlight")) : list.indexOf(document.activeElement as HTMLButtonElement);
      if (context && (event.ctrlKey || event.metaKey) && event.key.length === 1) {
        // The actual editor still owns native shortcuts, including paste and undo.
        close();
        return;
      }
      if (context && ["Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) event.stopPropagation();
      if (keepEditorFocus && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        event.stopPropagation();
        if (event.key === "Enter" || event.key === " ") { list[current]?.click(); return; }
      }
      switch (event.key) {
        case "Escape": event.preventDefault(); event.stopPropagation(); back(); return;
        case "ArrowLeft": if (nested) { event.preventDefault(); back(); } return;
        case "ArrowRight": {
          const key = current >= 0 ? list[current]!.dataset.menuKey : undefined;
          const entry = itemsRef.current.find((candidate): candidate is MenuItem => !isSeparator(candidate) && candidate.key === key);
          if (entry?.submenu) { event.preventDefault(); openSubmenu(entry.key, list[current], true); }
          else if (current < 0 && nested) { event.preventDefault(); focusAt(0); }
          return;
        }
        case "ArrowDown": event.preventDefault(); focusAt(current + 1); return;
        case "ArrowUp": event.preventDefault(); focusAt(current < 0 ? -1 : current - 1); return;
        case "Home": event.preventDefault(); focusAt(0); return;
        case "End": event.preventDefault(); focusAt(-1); return;
        case "Tab": event.preventDefault(); close(); return;
      }
      if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
        const letter = event.key.toLowerCase();
        // A submenu's first letter opens it, as a Windows menu's underlined letter does.
        const match = itemsRef.current.find((entry): entry is MenuItem => !isSeparator(entry) && !entry.disabled && (entry.submenu
          ? typeof entry.label === "string" && entry.label.charAt(0).toLowerCase() === letter
          : entry.hint?.length === 1 && entry.hint.toLowerCase() === letter));
        if (!match) return;
        event.preventDefault();
        if (match.submenu) openSubmenu(match.key, itemElement(match.key), true);
        else match.onSelect?.(close);
      }
    };
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      // Every panel of one cascading menu counts as inside.
      if (target instanceof Element && target.closest("[data-menu-tree]")?.getAttribute("data-menu-tree") === tree) return;
      if (anchor instanceof HTMLElement && anchor.contains(target)) return;
      close();
    };
    const onScroll = (event: Event) => {
      if (anchor instanceof HTMLElement) return;
      if (event.target instanceof Element && event.target.closest("[data-menu-tree]")?.getAttribute("data-menu-tree") === tree) return;
      close();
    };

    // Context menus are above dialogs, whose focus traps listen on document.
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("contextmenu", onPointerDown, true);
    window.addEventListener("blur", close);
    // Dismiss for user scrolling, not for a streaming reply auto-scrolling in any pane.
    window.addEventListener("wheel", onScroll, true);
    window.addEventListener("touchmove", onScroll, true);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("contextmenu", onPointerDown, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("wheel", onScroll, true);
      window.removeEventListener("touchmove", onScroll, true);
      // Hand focus back unless the user already moved it somewhere real.
      const active = document.activeElement;
      if (opener && document.contains(opener) && (!active || active === document.body || panel?.contains(active))) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open, anchor, focusFirst, nested, tree, context, keepEditorFocus, highlight]);

  if (!open || !anchor) return null;

  const close = () => onCloseRef.current();
  const clearHighlight = (target: EventTarget | null) => {
    const panel = panelRef.current;
    const item = target instanceof Element ? target.closest<HTMLButtonElement>(".menu-item") : null;
    if (item && !item.disabled && panel?.contains(item)) return;
    if (keepEditorFocus || (panel && panel !== document.activeElement && panel.contains(document.activeElement))) highlight(null);
  };
  const hasIcons = !context && items.some((entry) => !isSeparator(entry) && !!entry.icon);
  const visibleItems: MenuEntry[] = [];
  for (const entry of items) {
    if (isSeparator(entry)) {
      if (visibleItems.length > 0 && !isSeparator(visibleItems[visibleItems.length - 1]!)) {
        visibleItems.push(entry);
      }
    } else {
      visibleItems.push(entry);
    }
  }
  while (visibleItems.length > 0 && isSeparator(visibleItems[visibleItems.length - 1]!)) {
    visibleItems.pop();
  }
  const openEntry = submenu ? visibleItems.find((entry): entry is MenuItem => !isSeparator(entry) && entry.key === submenu.key && !!entry.submenu) : undefined;
  return <>{createPortal(
    <div
      ref={panelRef}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      data-menu-tree={tree}
      className={context ? "menu menu-context" : "menu"}
      style={{ minWidth: `min(${minWidth}px, 100vw - 16px)`, left: position?.left ?? 0, top: position?.top ?? 0, visibility: position ? "visible" : "hidden" }}
      onContextMenu={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onMouseDown={(event) => {
        if (context) event.stopPropagation();
        if (keepEditorFocus) event.preventDefault();
      }}
      onMouseMove={(event) => clearHighlight(event.target)}
      onMouseLeave={() => clearHighlight(null)}
    >
      {visibleItems.map((entry) => {
        if (isSeparator(entry)) return <div key={entry.key} role="separator" className="menu-separator" />;
        const radio = entry.checked !== undefined;
        const expanded = submenu?.key === entry.key;
        return <button
          key={entry.key}
          type="button"
          role={entry.toggle ? "menuitemcheckbox" : radio ? "menuitemradio" : "menuitem"}
          aria-checked={radio ? entry.checked : undefined}
          aria-haspopup={entry.submenu ? "menu" : undefined}
          aria-expanded={entry.submenu ? expanded : undefined}
          data-menu-key={entry.key}
          data-tooltip={entry.tooltip}
          data-tooltip-side={entry.tooltip ? "beside" : undefined}
          aria-description={entry.tooltip}
          disabled={entry.disabled}
          className={`menu-item ${entry.tone === "danger" ? "is-danger" : ""} ${entry.detail ? "has-detail" : ""} ${expanded ? "is-open" : ""}`}
          onMouseMove={(event) => { if (document.activeElement !== event.currentTarget && !event.currentTarget.disabled) highlight(event.currentTarget); }}
          onMouseEnter={(event) => hover(entry, event.currentTarget)}
          onMouseLeave={() => window.clearTimeout(hoverTimer.current)}
          // A keyboard click (Enter, Space) reports detail 0 and opens the submenu with its first item highlighted.
          onClick={(event) => entry.submenu ? openSubmenu(entry.key, event.currentTarget, event.detail === 0) : entry.onSelect?.(close)}
        >
          {hasIcons && entry.icon
            ? <entry.icon size={15} strokeWidth={1.7} className="menu-item-icon" aria-hidden />
            : hasIcons && <span className="menu-item-icon menu-item-spacer" aria-hidden />}
          <span className="menu-item-copy">
            <span className="menu-item-label">{entry.label}</span>
            {entry.detail && <span className="menu-item-detail">{entry.detail}</span>}
          </span>
          {entry.checked && <Check size={14} strokeWidth={2} className="menu-item-check" aria-hidden />}
          {entry.submenu
            ? <ChevronRight size={14} strokeWidth={1.8} className="menu-item-chevron" aria-hidden />
            : entry.hint && <kbd className="menu-item-hint" aria-hidden>{context ? entry.hint.replace(/^(Ctrl|Alt|Shift) (?:Shift )?/, prefix => prefix.replaceAll(" ", "+")) : entry.hint}</kbd>}
        </button>;
      })}
      {note && <p className="menu-note">{note}</p>}
      {error && <p role="alert" className="menu-note is-error">{error}</p>}
    </div>,
    document.body,
  )}
  {openEntry && submenu && <Menu
    open
    anchor={submenu.anchor}
    items={openEntry.submenu!}
    label={typeof openEntry.label === "string" ? openEntry.label : label}
    side="right"
    minWidth={SUBMENU_WIDTH}
    focusFirst={submenu.focusFirst}
    onClose={close}
    parent={{ tree, context, onBack: () => setSubmenu(null) }}
  />}
  </>;
}

/** Opens a menu at the pointer from a right-click. */
export function useContextMenu() {
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  return {
    point,
    open: point !== null,
    onContextMenu: (event: React.MouseEvent) => {
      if (event.defaultPrevented || !event.currentTarget.contains(event.target as Node) ||
          (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable=true]"))) return;
      event.preventDefault();
      event.stopPropagation();
      setPoint({ x: event.clientX, y: event.clientY });
    },
    close: () => setPoint(null),
  };
}
