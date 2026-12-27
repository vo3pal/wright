import { useEffect } from "react";
import { addAttachments, addTextMention } from "@/features/composer/attachments";
import { useLayoutStore } from "@/features/workspace/layoutStore";
import { useOnboardingStore } from "@/state/onboardingStore";
import { useThreadsStore } from "@/state/threadsStore";
import { DEFAULT_SIDEBAR_WIDTH, useUiStore } from "@/state/uiStore";
import { editItems, pasteClipboard, selectionAt, shouldUseSpellingMenu, useActionMenu, type ActionBuilder } from "@/ui/contextActions";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { navigateHistory } from "./WindowChrome";

function editorAt(target: Element) {
  const field = target.closest<HTMLElement>("input, textarea, [contenteditable=true]");
  if (field instanceof HTMLInputElement && !["text", "search", "email", "url", "tel", "password", "number"].includes(field.type)) return null;
  if (field) return field;
  return target.closest(".composer-surface:not(.is-blocked)")?.querySelector<HTMLElement>(".reference-editor");
}

function editorActions(action: ActionBuilder, editor: HTMLElement) {
  const field = editor instanceof HTMLInputElement || editor instanceof HTMLTextAreaElement ? editor : null;
  const writable = !field?.readOnly && !field?.disabled;
  editor.focus({ preventScroll: true });
  // execCommand edits the webview's undo stack and sends input events to React.
  const command = (name: string) => () => {
    if (document.activeElement === editor && !document.execCommand(name)) throw new Error("Edit unavailable. Try the keyboard shortcut.");
  };
  const available = (name: string) => document.queryCommandEnabled(name) ? command(name) : undefined;
  const privateField = field?.type === "password";
  const hasSelection = field?.selectionStart != null ? field.selectionStart !== field.selectionEnd : !!window.getSelection()?.toString();
  const composer = editor.closest<HTMLElement>("[data-draft-key]");
  const items = editItems(action, {
    undo: available("undo"), redo: available("redo"),
    cut: privateField ? undefined : available("cut"),
    copy: privateField ? undefined : available("copy"),
    remove: hasSelection ? command("delete") : undefined,
    paste: writable ? () => pasteClipboard(editor, text => {
      if (!document.execCommand("insertText", false, text)) throw new Error("Use Ctrl+V to paste here.");
    }, !!composer) : undefined,
    selectAll: () => field ? field.select() : command("selectAll")(),
  });
  if (composer) {
    const picker = composer.querySelector<HTMLInputElement>('input[type="file"]');
    const selected = window.getSelection();
    const text = selected && editor.contains(selected.anchorNode) && editor.contains(selected.focusNode) ? selected.toString() : "";
    items.push({ key: "files", separator: true });
    if (text.trim()) items.push(action("mention", "Mention", () => addTextMention(composer.dataset.draftKey!, text), "M"));
    items.push(action("paste-attachment", "Paste as attachment", () =>
      pasteClipboard(editor, value => {
        if (!value.trim()) throw new Error("There is no text to attach.");
        addAttachments(composer.dataset.draftKey!, [new File([value], "Pasted text.txt", { type: "text/plain" })]);
      }, true)));
    if (picker) items.push(action("attach", "Attach files...", () => picker.click()));
  }
  return items;
}

function pictureBlob(image: HTMLImageElement): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  canvas.getContext("2d")!.drawImage(image, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("Could not read this image."))));
}

function contentActions(action: ActionBuilder, event: MouseEvent, target: Element): MenuEntry[] {
  const items: MenuEntry[] = [];
  const dialog = target.closest<HTMLElement>('[role="dialog"]') ?? target.closest(".overlay-scrim, .qs-scrim")?.querySelector<HTMLElement>('[role="dialog"]');
  const selected = selectionAt(event, dialog ?? target.closest<HTMLElement>("[data-pane]") ?? document.body);
  const composer = "[data-draft-key]:not(.is-blocked)";
  const draft = target.closest('[data-pane-kind="tasks"], [data-pane-kind="changes"]')
    ? Array.from(document.querySelectorAll<HTMLElement>(composer)).find(node =>
      node.dataset.draftKey === useThreadsStore.getState().selectedThreadId && !node.closest("[inert]"))
    : target.closest("[data-chat-pane]")?.querySelector<HTMLElement>(composer);
  const draftKey = draft?.dataset.draftKey;
  const mention = (text: string) => {
    if (!draftKey) return;
    items.push(action("mention", "Mention", () => {
      addTextMention(draftKey, text);
      draft?.querySelector<HTMLElement>(".reference-editor")?.focus({ preventScroll: true });
    }, "M"));
  };
  const copy = (key: string, label: string, text: string, hint?: string) =>
    action(key, label, () => navigator.clipboard.writeText(text), hint);
  const link = target.closest<HTMLAnchorElement>("a[href]");
  const studio = target.closest<HTMLButtonElement>("button[data-studio-path]") ??
    target.closest(".changes-file-row")?.querySelector<HTMLButtonElement>("button[data-studio-path]");
  const picture = target.closest<HTMLImageElement>("img:not(.class-icon)") ??
    target.closest(".tool-media-thumb, .image-gen-picture")?.querySelector("img");
  const file = target.closest<HTMLButtonElement>(".message-file-chip");
  if (file) {
    items.push(action("open-file", "Open attachment", () => file.click()));
    const name = file.querySelector(".message-file-chip-name")?.textContent;
    if (name) items.push(copy("filename", "Copy file name", name));
  }
  if (selected.trim()) {
    items.push(copy("copy", "Copy", selected, "Ctrl+C"));
    mention(selected);
  }
  if (studio) {
    items.push(action("studio", "Select in Studio", () => studio.click(), undefined, studio.disabled),
      copy("path", "Copy path", studio.dataset.studioPath!));
  }
  if (link && /^https?:$/.test(link.protocol)) {
    items.push(action("open-link", "Open link in browser", () => link.click()), copy("link", "Copy link address", link.href));
  }
  if (picture && !studio && picture.naturalWidth) {
    const viewer = picture.closest<HTMLButtonElement>(".tool-media-thumb, .image-gen-picture");
    if (viewer) items.push(action("open-image", "Open image", () => viewer.click()));
    if (draftKey && picture.closest(".chat-transcript")) items.push(action("attach-image", "Attach image", async () => {
      const file = new File([await pictureBlob(picture)], "Chat image.png", { type: "image/png" });
      addAttachments(draftKey, [file]);
      draft?.querySelector<HTMLElement>(".reference-editor")?.focus();
    }));
    items.push(action("copy-image", "Copy image", async () => {
      try { await navigator.clipboard.write([new ClipboardItem({ "image/png": pictureBlob(picture) })]); }
      catch { throw new Error("This image could not be copied."); }
    }));
    if (/^https?:/.test(picture.src) && !picture.src.startsWith(location.origin + "/")) {
      items.push(copy("image-address", "Copy image address", picture.src));
    }
  }
  if (items.length) return items;

  const text = target.closest<HTMLElement>(".diff-code") ?? target.closest<HTMLElement>(".selectable, pre, code, [role=alert]");
  if (text?.innerText.trim() && !text.querySelector("input, textarea, button, .diff-row")) {
    mention(text.innerText);
    items.push(copy("copy", "Copy text", text.innerText));
    items.push(action("select", "Select text", () => window.getSelection()?.selectAllChildren(text)));
    return items;
  }
  if (dialog) {
    const field = dialog.querySelector<HTMLElement>('input:not([disabled], [hidden], [type=hidden]), textarea, [contenteditable=true]');
    if (field) items.push(action("focus", "Focus input", () => field.focus()));
    const close = dialog.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    items.push(action("close", "Close", () => {
      if (close) close.click();
      // Search and popovers expose Escape rather than a close button. Let the
      // menu release the keyboard first, or it would swallow its own dismissal.
      else requestAnimationFrame(() => {
        if (dialog.isConnected) dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
    }, "Esc"));
    return items;
  }
  const ui = useUiStore.getState();
  if (useOnboardingStore.getState().open) {
    const instructions = target.closest<HTMLElement>("p, h1, h2, .ob-panel") ?? document.querySelector<HTMLElement>("h1");
    return [copy("setup", "Copy setup text", instructions?.innerText ?? document.title)];
  }
  if (target.closest('[role=separator][aria-label="Resize sidebar"]')) return [
    action("reset-width", "Reset sidebar width", () => ui.setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)),
    action("sidebar", "Hide sidebar", ui.toggleSidebar, "Ctrl+B"),
  ];
  if (ui.surface.kind === "settings") {
    items.push(action("back", "Back to chat", ui.closeSettings, "Ctrl+,"),
      action("search", "Search settings", () => {
        ui.setSidebarCollapsed(false);
        requestAnimationFrame(() => document.querySelector<HTMLInputElement>('input[aria-label="Search settings"]')?.focus());
      }, "Ctrl+K"));
  } else {
    items.push(action("back", "Back", () => navigateHistory("back"), undefined, !ui.navBack.length),
      action("forward", "Forward", () => navigateHistory("forward"), undefined, !ui.navForward.length),
      { key: "workspace", separator: true });
    const newChat = document.querySelector<HTMLButtonElement>("[data-new-chat]");
    if (newChat) items.push(action("chat", "New chat", () => newChat.click(), undefined, newChat.disabled));
    items.push(action("tab", "New tab", () => useLayoutStore.getState().openNewTab(), "Ctrl+T"),
      action("search", "Search chats", () => ui.setSearchOpen(true), "Ctrl+K"));
  }
  items.push({ key: "view", separator: true },
    action("sidebar", ui.sidebarCollapsed ? "Show sidebar" : "Hide sidebar", ui.toggleSidebar, "Ctrl+B"));
  if (ui.surface.kind === "chat") items.push(action("settings", "Settings", () => ui.openSettings(), "Ctrl+,"));
  return items;
}

/** Last in the bubble phase, including portals. Local menus always get first refusal. */
export function ContextMenuLayer() {
  const { menu, open, close } = useActionMenu();
  useEffect(() => {
    const handle = (event: MouseEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return;
      const target = event.target;
      const editor = editorAt(target);
      if (editor && shouldUseSpellingMenu(event, editor)) return;
      if (editor) open(event, action => editorActions(action, editor), true);
      else open(event, action => contentActions(action, event, target));
    };
    document.addEventListener("contextmenu", handle);
    return () => document.removeEventListener("contextmenu", handle);
  }, [open]);
  return menu && <Menu open anchor={menu.point} onClose={close} label={menu.keepEditorFocus ? "Edit" : "Actions"}
    items={menu.items} keepEditorFocus={menu.keepEditorFocus} minWidth={164} error={menu.error} />;
}
