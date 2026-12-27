/** Everything a note editor is made of, apart from keeping it in step with the host (noteSync.ts). */
import { autocompletion, closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { ensureSyntaxTree, indentUnit } from "@codemirror/language";
import { search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, drawSelection, dropCursor, keymap, placeholder, tooltips } from "@codemirror/view";
import { livePreview, previewContext, previewState, type PreviewContext } from "./livePreview";
import { formatKeymap, noteCompletions, pictureHandlers, type CommandContext } from "./noteCommands";
import { noteLanguage } from "./noteLanguage";
import { noteLabel } from "./planModel";
import { wrightEdits } from "./wrightEdits";

/** Live Preview, or the note's plain source: swapped without rebuilding the editor. */
export const previewMode = new Compartment();

export function noteExtensions(context: PreviewContext, commands: CommandContext, source: boolean): Extension {
  // Packaged Tauri adds a nonce to index.html's style. CodeMirror needs it
  // on its runtime stylesheet too, including the editor's scroll layout.
  const nonce = document.head.querySelector<HTMLStyleElement>("style[nonce]")?.nonce;
  return [
    nonce ? EditorView.cspNonce.of(nonce) : [],
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    // Four spaces nest under "- " and under "1. " alike.
    indentUnit.of("    "),
    EditorState.tabSize.of(4),
    EditorView.lineWrapping,
    noteLanguage(),
    closeBrackets(),
    autocompletion({ override: noteCompletions(commands), icons: false, maxRenderedOptions: 40 }),
    search({ top: true }),
    previewState,
    previewContext.of(context),
    previewMode.of(source ? [] : livePreview),
    wrightEdits,
    pictureHandlers(commands),
    keymap.of([...formatKeymap, ...closeBracketsKeymap, ...searchKeymap, ...historyKeymap, indentWithTab, ...defaultKeymap]),
    placeholder("Write here, or type / for blocks"),
    EditorView.contentAttributes.of({ spellcheck: "true", "aria-label": "Note" }),
    // Lists and search belong to the window, not the pane: a narrow side panel must not clip them.
    tooltips({ parent: document.body, position: "fixed" }),
  ];
}

export interface OutlineEntry { level: number; text: string; from: number }

/** A quoted selection, or the section containing the caret. Never send an entire large note by accident. */
export function discussionQuote(state: EditorState, path: string): string {
  const range = state.selection.main;
  const headings = noteOutline(state);
  const section = headings.filter((entry) => entry.from <= range.from).at(-1);
  const from = range.empty ? section?.from ?? 0 : range.from;
  const to = range.empty ? headings.find((entry) => entry.from > from && (!section || entry.level <= section.level))?.from ?? state.doc.length : range.to;
  const heading = section?.text.slice(0, 100);
  const label = [noteLabel(path), heading].filter(Boolean).join(" / ").replace(/[[\]]/g, "");
  const url = path.split("/").map(encodeURIComponent).join("/") + (heading ? `#${encodeURIComponent(heading)}` : "");
  const quote = state.sliceDoc(from, Math.min(to, from + 3000)).trimEnd();
  return `Discuss [${label}](plan:${url})${quote ? `:\n> ${quote.replaceAll("\n", "\n> ")}${to - from > 3000 ? "\n> ..." : ""}` : ""}\n\n`;
}

/** The note's headings, in order. */
export function noteOutline(state: EditorState): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const tree = ensureSyntaxTree(state, state.doc.length, 60);
  tree?.iterate({
    enter: (node) => {
      const match = /^(?:ATX|Setext)Heading(\d)$/.exec(node.name);
      if (match) {
        const line = state.doc.lineAt(node.from);
        const text = line.text.replace(/^\s{0,3}#{1,6}\s+/, "").replace(/\s+#+\s*$/, "").trim();
        if (text) entries.push({ level: Number(match[1]), text, from: node.from });
        return false;
      }
      // Headings are top-level blocks or sit in a quote; nothing else needs walking.
      return node.name === "Document" || node.name === "Blockquote";
    },
  });
  return entries;
}

const plain = (text: string): string => text.toLowerCase().replace(/[*_`~]/g, "").replace(/\s+/g, " ").trim();

/** Put the cursor on a heading and bring it to the top of the view. False when the note has no such heading. */
export function goToHeading(view: EditorView, heading: string): boolean {
  const wanted = plain(heading);
  const outline = noteOutline(view.state);
  const entry = outline.find((candidate) => plain(candidate.text) === wanted) ?? outline.find((candidate) => plain(candidate.text).includes(wanted));
  if (!entry) return false;
  goToPosition(view, view.state.doc.lineAt(entry.from).to);
  return true;
}

export function goToPosition(view: EditorView, pos: number): void {
  const anchor = Math.min(pos, view.state.doc.length);
  view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "start", yMargin: 28 }) });
  view.focus();
}
