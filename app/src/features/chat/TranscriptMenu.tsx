import { useState, type MouseEvent } from "react";
import { addTextMention } from "@/features/composer/attachments";
import { saveReplyToPlan } from "@/features/plan/planLinks";
import { chartTable, snapshots } from "@/lib/richReply";
import type { Turn } from "@/state/turnReducer";
import { selectionAt } from "@/ui/contextActions";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { turnReplyText } from "./turnActionText";

function passageAt(target: Element) {
  const region = target.closest<HTMLElement>(".selectable");
  if (!region) return null;
  const report = target.closest<HTMLElement>("[data-report-ref]");
  if (report) return { node: report, name: "chart data" };
  const code = target.closest<HTMLElement>("pre, .diff-code") ?? target.closest<HTMLElement>("code");
  if (code) return { node: code, name: "code" };
  const log = target.closest<HTMLElement>(".playtest-row-message");
  if (log) return { node: log, name: "log message" };
  const block = target.closest<HTMLElement>("p, li, td, th, dt, dd, h1, h2, h3, h4, h5, h6");
  if (block && region.contains(block)) return { node: block, name: block.matches("p") ? "paragraph" : "text" };
  const prompt = region.querySelector<HTMLElement>("[data-chat-prompt]");
  if (prompt) return { node: prompt, name: "message" };
  // Don't scoop up a whole console, diff or tool card when its gutter was clicked.
  if (region.querySelector("button, .playtest-row, .diff-row")) return null;
  return { node: region, name: "text" };
}

interface Context {
  threadId: string;
  point: { x: number; y: number };
  items: MenuEntry[];
}

export function useTranscriptMenu(threadId: string, turns: Turn[], jumpToTurn: (id: string) => void, jumpToLatest: () => void) {
  const [menu, setMenu] = useState<Context | null>(null);
  const [error, setError] = useState<string | null>(null);
  const close = () => setMenu(null);

  const onContextMenu = (event: MouseEvent<HTMLElement>) => {
    const target = event.target;
    const root = event.currentTarget;
    if (event.defaultPrevented || !(target instanceof Element) || !root.contains(target) ||
        target.closest("input, textarea, [contenteditable], .message-attachments, img")) return;

    const selected = selectionAt(event.nativeEvent, root);
    if (!selected && target.closest("button")) return;
    const passage = passageAt(target);
    const runId = target.closest<HTMLElement>("[data-run-id]")?.dataset.runId;
    const turn = turns.find((entry) => entry.runId === runId);
    const ref = passage?.node.dataset.reportRef;
    const report = turn && ref ? snapshots(turn).get(ref) : undefined;
    const text = selected || (report ? chartTable(report) : passage?.node.innerText) || "";
    const editor = root.closest("[data-chat-pane]")?.querySelector<HTMLElement>('.composer-surface:not(.is-blocked) [aria-label="Message Wright"]');
    const items: MenuEntry[] = [];
    const copy = (key: string, label: string, value: string, hint?: string) => {
      items.push({ key, label, hint, onSelect: async (done) => {
        try {
          await navigator.clipboard.writeText(value);
          done();
        } catch { setError("Could not copy to the clipboard."); }
      } });
    };

    if (text.trim()) {
      if (editor) items.push({ key: "mention", label: "Mention", hint: "M", onSelect: (done) => {
        done();
        addTextMention(threadId, text);
        editor.focus({ preventScroll: true });
      } });
      let saving = false;
      items.push({ key: "plan", label: "Save to plan", hint: "S", onSelect: (done) => {
        if (saving) return;
        saving = true;
        void saveReplyToPlan(threadId, text).then(done, () => {
          saving = false;
          setError("Could not save to the plan.");
        });
      } });
      items.push({ key: "clipboard", separator: true });
      copy("copy", selected || !passage ? "Copy" : `Copy ${passage.name}`, text, selected ? "Ctrl+C" : undefined);
      const link = target.closest<HTMLAnchorElement>("a[href]");
      if (link) {
        items.push({ key: "open-link", label: "Open link in browser", onSelect: (done) => { done(); link.click(); } });
        copy("link", "Copy link address", link.href);
      }
      if (target.closest("[data-chat-reply]")) {
        if (turn) copy("markdown", "Copy reply as Markdown", turnReplyText(turn));
      }
      if (passage) {
        items.push({ key: "selection", separator: true });
        items.push({ key: "select", label: `Select ${passage.name}`, onSelect: (done) => {
          done();
          window.getSelection()?.selectAllChildren(passage.node);
        } });
      }
    } else if (target.matches(".chat-transcript, .chat-transcript-content, .transcript-turn, .chat-turn, .transcript-items, .chat-turn-bottom-spacer")) {
      const first = turns[0];
      if (first && root.scrollTop > 0) items.push({ key: "first", label: "Jump to first message", onSelect: (done) => { done(); jumpToTurn(first.runId); } });
      if (root.scrollTop + root.clientHeight < root.scrollHeight - 1) {
        items.push({ key: "latest", label: "Jump to latest", onSelect: (done) => { done(); jumpToLatest(); } });
      }
      if (editor) items.push({ key: "focus", label: "Focus message box", onSelect: (done) => { done(); editor.focus(); } });
    }
    if (!items.length) return;
    event.preventDefault();
    event.stopPropagation();
    setError(null);
    setMenu({ threadId, point: { x: event.clientX, y: event.clientY }, items });
  };

  return {
    onContextMenu,
    panel: menu?.threadId === threadId && <Menu open anchor={menu.point} items={menu.items} label="Chat actions"
      minWidth={164} error={error} onClose={close} />,
  };
}
