import { useCallback, useState } from "react";
import type { MenuEntry, MenuItem } from "./Menu";

export type ContextAction = () => void | Promise<void>;

/** Resolve clipboard operations before closing so a denial is visible and retryable. */
export function useActionMenu() {
  const [menu, setMenu] = useState<{
    point: { x: number; y: number }; items: MenuEntry[]; keepEditorFocus: boolean; error?: string;
  } | null>(null);
  const open = useCallback((event: MouseEvent, build: (action: ActionBuilder) => MenuEntry[], keepEditorFocus = false) => {
    event.preventDefault();
    const point = { x: event.clientX, y: event.clientY };
    let busy = false;
    const action: ActionBuilder = (key, label, run, hint, disabled) => ({
      key, label, hint, disabled,
      onSelect: async () => {
        if (busy) return;
        busy = true;
        try {
          await run();
          setMenu(current => current?.point === point ? null : current);
        } catch (reason) {
          busy = false;
          const error = reason instanceof Error && !(reason instanceof DOMException) ? reason.message : "Clipboard unavailable. Try the keyboard shortcut.";
          setMenu(current => current?.point === point ? { ...current, error } : current);
        }
      },
    });
    setMenu({ point, items: build(action), keepEditorFocus });
  }, []);
  return { menu, open, close: () => setMenu(null) };
}

export type ActionBuilder = (key: string, label: string, run: ContextAction, hint?: string, disabled?: boolean) => MenuItem;

interface EditCommands {
  undo?: ContextAction;
  redo?: ContextAction;
  cut?: ContextAction;
  copy?: ContextAction;
  paste?: ContextAction;
  remove?: ContextAction;
  selectAll: ContextAction;
}

export function editItems(action: ActionBuilder, commands: EditCommands): MenuEntry[] {
  const item = (key: string, label: string, hint: string, run?: ContextAction) =>
    action(key, label, run ?? (() => {}), hint, !run);
  const writable = !!commands.paste;
  return [
    ...(writable ? [
      item("undo", "Undo", "Ctrl+Z", commands.undo),
      item("redo", "Redo", "Ctrl+Y", commands.redo),
      { key: "history", separator: true as const },
      item("cut", "Cut", "Ctrl+X", commands.cut),
    ] : []),
    item("copy", "Copy", "Ctrl+C", commands.copy),
    ...(writable ? [
      item("paste", "Paste", "Ctrl+V", commands.paste),
      item("delete", "Delete", "Del", commands.remove),
    ] : []),
    { key: "selection", separator: true },
    item("selectAll", "Select all", "Ctrl+A", commands.selectAll),
  ];
}

/** Deliver images to the same paste handlers as Ctrl+V. Never read until Paste is chosen. */
export async function pasteClipboard(editor: HTMLElement, insert: (text: string) => void, pictures: boolean) {
  const active = () => editor.isConnected && document.activeElement === editor;
  if (pictures && navigator.clipboard.read) {
    const items = await navigator.clipboard.read();
    const image = items.find(item => item.types.includes("image/png"));
    if (image) {
      const file = new File([await image.getType("image/png")], "Pasted image.png", { type: "image/png" });
      const clipboardData = new DataTransfer();
      clipboardData.items.add(file);
      if (active()) editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
      return;
    }
    const plain = items.find(item => item.types.includes("text/plain"));
    if (!plain) throw new Error("There is no text or image to paste.");
    const text = await (await plain.getType("text/plain")).text();
    if (text && active()) insert(text);
  } else {
    const text = await navigator.clipboard.readText();
    if (!text) throw new Error("There is no text to paste.");
    if (active()) insert(text);
  }
}

export function selectionAt(event: MouseEvent, root: HTMLElement): string {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return "";
  const range = selection.getRangeAt(0);
  if (!root.contains(range.commonAncestorContainer)) return "";
  if (event.button === 2 && !Array.from(range.getClientRects()).some((rect) =>
    event.clientX >= rect.left && event.clientX <= rect.right &&
    event.clientY >= rect.top && event.clientY <= rect.bottom)) return "";
  return selection.toString();
}

/** WebView2 only looks up spelling suggestions after an uncancelled contextmenu.
 * It doesn't expose the underline to JS, so let it handle direct word clicks,
 * not the whole editor. An explicit selection still gets Wright's actions. */
export function shouldUseSpellingMenu(event: MouseEvent, editor: HTMLElement): boolean {
  if (!editor.spellcheck || !(event.target instanceof Element) || !editor.contains(event.target)) return false;
  const field = editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement ? editor : null;
  if (field) {
    if (field.readOnly || field.disabled || (field instanceof HTMLInputElement && !["text", "search"].includes(field.type))) return false;
  } else if (!editor.isContentEditable || event.target.closest('[contenteditable="false"]')) return false;
  if (event.shiftKey) return true;

  if (!document.caretPositionFromPoint) return true;
  const caret = document.caretPositionFromPoint(event.clientX, event.clientY);
  if (!caret || !editor.contains(caret.offsetNode)) return false;
  const { offset, offsetNode } = caret;
  if (field) {
    const start = field.selectionStart;
    const end = field.selectionEnd;
    if (start !== null && end !== null && start !== end && offset >= start && offset <= end) return false;
  } else if (selectionAt(event, editor)) return false;

  // Hit testing snaps empty space to the nearest caret, even several lines away.
  const rect = caret.getClientRect();
  if (rect && (event.clientY < rect.top || event.clientY > rect.bottom || Math.abs(event.clientX - rect.left) > rect.height)) return false;
  const text = field?.value ?? (offsetNode instanceof Text ? offsetNode.data : "");
  const index = rect && event.clientX < rect.left ? offset - 1 : offset;
  return /[\p{L}\p{M}'\u2019]/u.test(text.charAt(index));
}
