/**
 * What the keyboard does in a note beyond typing: bold and italic, ticking a
 * line, the "/" list of blocks, completing a [[link]] or an @ reference to
 * something in Studio, and pasting or dropping a picture.
 */
import { startCompletion, type Completion, type CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { EditorSelection, type EditorState, type StateCommand } from "@codemirror/state";
import { EditorView, type KeyBinding } from "@codemirror/view";
import { hostClient } from "@/bridge/client";
import { isImage, prepareImage } from "@/features/composer/attachments";
import type { MessageAttachment, StudioReference } from "@/protocol/messages";
import { claimPlanAsset } from "./planAssets";
import { linkTextFor, noteFolder, noteLabel } from "./planModel";

export interface CommandContext {
  projectId: string;
  /** Every note of the plan, for completing a link. */
  notes: () => readonly string[];
  /** Whether Studio has this plan's place open, so its instances can be searched. */
  studioConnected: () => boolean;
  /** Tell the user something went wrong (a picture that could not be added). */
  report: (message: string) => void;
}

// ── formatting ───────────────────────────────────────────────────────────────

/** Wrap the selection in a mark, or take the mark off when it is already there. */
function toggleWrap(mark: string): StateCommand {
  return ({ state, dispatch }) => {
    const changes = state.changeByRange((range) => {
      const before = state.sliceDoc(range.from - mark.length, range.from);
      const after = state.sliceDoc(range.to, range.to + mark.length);
      if (before === mark && after === mark) {
        return {
          changes: [{ from: range.from - mark.length, to: range.from }, { from: range.to, to: range.to + mark.length }],
          range: EditorSelection.range(range.from - mark.length, range.to - mark.length),
        };
      }
      const inner = state.sliceDoc(range.from, range.to);
      if (inner.length >= mark.length * 2 && inner.startsWith(mark) && inner.endsWith(mark)) {
        return {
          changes: [{ from: range.from, to: range.from + mark.length }, { from: range.to - mark.length, to: range.to }],
          range: EditorSelection.range(range.from, range.to - mark.length * 2),
        };
      }
      return {
        changes: [{ from: range.from, insert: mark }, { from: range.to, insert: mark }],
        range: EditorSelection.range(range.from + mark.length, range.to + mark.length),
      };
    });
    dispatch(state.update(changes, { scrollIntoView: true, userEvent: "input.format" }));
    return true;
  };
}

const LIST_LINE = /^(\s*)(?:[-*+]|\d{1,9}[.)])\s+(?:\[([ xX/])\]\s+)?/;

/** Ctrl+Enter: tick or untick the line's checkbox; a line without one becomes a checklist item. */
const toggleTask: StateCommand = ({ state, dispatch }) => {
  const lines = new Map<number, { from: number; text: string }>();
  for (const range of state.selection.ranges) {
    for (let pos = range.from; pos <= range.to;) {
      const line = state.doc.lineAt(pos);
      lines.set(line.number, line);
      pos = line.to + 1;
    }
  }
  const changes = [...lines.values()].flatMap((line) => {
    const match = LIST_LINE.exec(line.text);
    if (match && match[2] !== undefined) {
      const at = line.from + line.text.indexOf("[", match[1]!.length) + 1;
      return [{ from: at, to: at + 1, insert: match[2] === " " || match[2] === "/" ? "x" : " " }];
    }
    if (!line.text.trim()) return [];
    if (match) return [{ from: line.from + match[0].length, insert: "[ ] " }];
    const indent = /^\s*/.exec(line.text)![0].length;
    return [{ from: line.from + indent, insert: "- [ ] " }];
  });
  if (changes.length === 0) return false;
  dispatch(state.update({ changes, userEvent: "input.toggle" }));
  return true;
};

export const formatKeymap: readonly KeyBinding[] = [
  { key: "Mod-b", run: toggleWrap("**") },
  { key: "Mod-i", run: toggleWrap("*") },
  { key: "Mod-e", run: toggleWrap("`") },
  { key: "Mod-Shift-x", run: toggleWrap("~~") },
  { key: "Mod-Enter", run: toggleTask },
];

// ── completions ──────────────────────────────────────────────────────────────

function insideCode(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  let fenced = false;
  for (let number = 1; number < line.number; number += 1) if (/^ {0,3}(`{3,}|~{3,})/.test(state.doc.line(number).text)) fenced = !fenced;
  return fenced;
}

interface Block {
  title: string;
  detail: string;
  /** Extra words that find it. */
  words?: string;
  text: string;
  /** Where the cursor goes, counted back from the end of the inserted text. */
  back?: number;
  /** Open a completion list straight after inserting. */
  complete?: boolean;
}

const BLOCKS: readonly Block[] = [
  { title: "Heading 1", detail: "#", words: "h1 title", text: "# " },
  { title: "Heading 2", detail: "##", words: "h2 section", text: "## " },
  { title: "Heading 3", detail: "###", words: "h3", text: "### " },
  { title: "Checklist", detail: "- [ ]", words: "todo task checkbox done when", text: "- [ ] " },
  { title: "Bullet list", detail: "-", words: "unordered", text: "- " },
  { title: "Numbered list", detail: "1.", words: "ordered steps", text: "1. " },
  { title: "Quote", detail: ">", words: "blockquote", text: "> " },
  { title: "Callout", detail: "> [!note]", words: "note warning tip box", text: "> [!note] " },
  { title: "Code", detail: "```", words: "luau script block", text: "```lua\n\n```", back: 4 },
  { title: "Table", detail: "| |", words: "grid columns", text: "| Item | Notes |\n| --- | --- |\n|  |  |", back: 6 },
  { title: "Divider", detail: "---", words: "rule line separator", text: "---\n" },
  { title: "Link to a note", detail: "[[", words: "wikilink reference", text: "[[", complete: true },
  { title: "Something in Studio", detail: "@", words: "instance reference mention", text: "@", complete: true },
  { title: "System", detail: "Design", words: "game loop dependencies", text: "## System\n\nPlayer decision: \n\nWhat it owns: \n\nInputs and outputs: \n\nSubsystems and links: \n\nShared rules: \n\nOutside scope: \n\nOpen decisions: \n" },
  { title: "Subsystem", detail: "Design", words: "mechanic behavior states", text: "## Subsystem\n\nPart of: \n\nTrigger and prerequisites: \n\nState transitions: \n\nRules, units and limits: \n\nWorked example: \n\nPlayer feedback: \n\nFailure and recovery: \n\nAffects: \n\nDone when: \n" },
  { title: "Rule", detail: "Design", words: "formula balance tuning", text: "## Rule\n\nAgreed: \n\nProposed values: \n\nFormula and units: \n\nAt the boundary: \n\nExample before and after: \n\nOther systems affected: \n\nStill open: \n" },
  { title: "Feature", detail: "Design", words: "mechanic", text: "## Feature\n\nPlayer flow: \n\nRules and numbers: \n\nEdge cases: \n\nDepends on: \n\nDone when: \n" },
  { title: "Screen", detail: "Design", words: "ui menu hud", text: "## Screen\n\nOpens from: \n\nActions and states: \n\nPhone and desktop: \n\nStyle and exclusions: \n\nDone when: \n" },
  { title: "Decision", detail: "Design", words: "choice constraint", text: "## Decision\n\nAgreed: \n\nWhy: \n\nAffects: \n\nStill open: \n" },
  { title: "Style reference", detail: "Design", words: "art visual image", text: "## Style reference\n\nApplies to: \n\nReferences: \n\nUse: \n\nAvoid: \n\nStill open: \n" },
];

/** "/" at the start of a line lists the blocks a note can hold. */
const slashSource: CompletionSource = (context) => {
  const line = context.state.doc.lineAt(context.pos);
  const match = /^(\s*)\/([\w ]*)$/.exec(line.text.slice(0, context.pos - line.from));
  if (!match || insideCode(context.state, context.pos)) return null;
  const from = line.from + match[1]!.length;
  return {
    from,
    validFor: /^\/[\w ]*$/,
    options: BLOCKS.map((block, index): Completion => ({
      // The label is what the typed text is matched against; it carries the search words.
      label: `/${block.title} ${block.words ?? ""}`.trim(),
      displayLabel: block.title,
      detail: block.detail,
      boost: BLOCKS.length - index,
      type: "plan-block",
      apply: (view, _completion, start, end) => {
        const cursor = start + (block.detail === "Design" ? block.text.indexOf(": ") + 2 : block.text.length - (block.back ?? 0));
        view.dispatch({ changes: { from: start, to: end, insert: block.text }, selection: { anchor: cursor }, scrollIntoView: true, userEvent: "input.complete" });
        if (block.complete) startCompletion(view);
      },
    })),
  };
};

function wikiSource(commands: CommandContext): CompletionSource {
  return (context) => {
    const open = context.matchBefore(/\[\[[^\]\n|#]*$/);
    if (!open || insideCode(context.state, context.pos)) return null;
    const notes = commands.notes().map((path) => ({ path }));
    return {
      from: open.from + 2,
      validFor: /^[^\]\n|#]*$/,
      options: notes.map((note): Completion => {
        const text = linkTextFor(notes, note.path);
        return {
          label: note.path,
          displayLabel: noteLabel(note.path),
          detail: noteFolder(note.path),
          type: "plan-note",
          apply: (view, _completion, start, end) => {
            // Brackets typed in pairs are already closed; otherwise the link is closed here.
            const closed = view.state.sliceDoc(end, end + 2) === "]]";
            view.dispatch({
              changes: { from: start, to: end, insert: closed ? text : `${text}]]` },
              selection: { anchor: start + text.length + 2 },
              scrollIntoView: true,
              userEvent: "input.complete",
            });
          },
        };
      }),
    };
  };
}

/** The Markdown a Studio instance is written as: the form Wright's own replies use, with the class as the link's title. */
export function studioLink(reference: Pick<StudioReference, "name" | "path" | "className">): string {
  const name = reference.name.replace(/([\\[\]])/g, "\\$1");
  const className = /^[A-Za-z0-9]+$/.test(reference.className) ? ` "${reference.className}"` : "";
  return `[@${name}](studio:${encodeURIComponent(reference.path)}${className})`;
}

function mentionSource(commands: CommandContext): CompletionSource {
  return async (context: CompletionContext): Promise<CompletionResult | null> => {
    const typed = context.matchBefore(/@[\w.-]{0,40}$/);
    if (!typed || !commands.studioConnected() || insideCode(context.state, context.pos)) return null;
    // An address like name@example.com is not a reference.
    if (typed.from > 0 && /[\w.]/.test(context.state.sliceDoc(typed.from - 1, typed.from))) return null;
    const query = typed.text.slice(1);
    await new Promise((resolve) => window.setTimeout(resolve, query ? 110 : 0));
    if (context.aborted) return null;
    try {
      const ack = await hostClient.request({ type: "get_studio_references", projectId: commands.projectId, query, limit: 20 });
      const items = (ack.data as { items?: StudioReference[] } | undefined)?.items;
      if (!ack.ok || !Array.isArray(items) || context.aborted) return null;
      return {
        from: typed.from,
        filter: false,
        options: items.map((item): Completion => ({
          label: `@${item.name}`,
          displayLabel: item.name,
          detail: item.parentPath || item.className,
          type: "plan-studio",
          apply: studioLink(item),
        })),
      };
    } catch {
      return null;
    }
  };
}

export function noteCompletions(commands: CommandContext): CompletionSource[] {
  return [slashSource, wikiSource(commands), mentionSource(commands)];
}

// ── pictures ─────────────────────────────────────────────────────────────────

/** The plan keeps pictures small enough to send to a model; the composer's own preparation does that. */
async function uploadPicture(projectId: string, file: File): Promise<{ path: string; name: string }> {
  const prepared = await prepareImage(file);
  const ack = await hostClient.request({
    type: "stage_attachment", name: prepared.name, mediaType: prepared.mediaType, data: prepared.data,
    ...(prepared.width ? { width: prepared.width, height: prepared.height } : {}),
  }, 60_000);
  const attachment = ack.data as MessageAttachment | undefined;
  if (!ack.ok || !attachment?.id) throw new Error(ack.error ?? "Wright could not add that picture.");
  return { path: await claimPlanAsset(projectId, attachment), name: prepared.name };
}

const altText = (name: string): string => name.replace(/\.[a-z0-9]+$/i, "").replace(/[[\]\n]/g, " ").trim() || "Picture";

const uploads = new WeakMap<EditorView, Set<Promise<void>>>();

export async function waitForPictures(view: EditorView): Promise<void> {
  const pending = uploads.get(view);
  if (pending) await Promise.all(pending);
}

/**
 * Put pictures into the note at `pos`. A line saying "adding" stands in for
 * each while it uploads, and becomes the picture, wherever the text has moved
 * to by then.
 */
export function insertPictures(view: EditorView, files: readonly File[], pos: number, commands: CommandContext): void {
  const pictures = files.filter(isImage);
  if (pictures.length === 0) return;
  const line = view.state.doc.lineAt(pos);
  const entries = pictures.map((file) => ({ file, token: `adding:${Math.random().toString(36).slice(2, 10)}` }));
  const text = entries.map((entry) => `![Adding ${altText(entry.file.name)}…](${entry.token})`).join("\n\n");
  // A picture stands on a line of its own.
  const lead = line.text.slice(0, pos - line.from).trim() ? "\n\n" : "";
  const tail = line.text.slice(pos - line.from).trim() ? "\n\n" : "";
  view.dispatch({ changes: { from: pos, insert: lead + text + tail }, selection: { anchor: pos + lead.length + text.length }, scrollIntoView: true, userEvent: "input.paste" });
  for (const entry of entries) {
    const settle = (replacement: string) => {
      const doc = view.state.doc.toString();
      const end = doc.indexOf(`](${entry.token})`);
      const start = end < 0 ? -1 : doc.lastIndexOf("![", end);
      if (start < 0) return;
      view.dispatch({ changes: { from: start, to: end + entry.token.length + 3, insert: replacement } });
    };
    const pending = uploads.get(view) ?? new Set<Promise<void>>();
    uploads.set(view, pending);
    const task = uploadPicture(commands.projectId, entry.file).then(
      (added) => settle(`![${altText(added.name)}](${added.path})`),
      (error: unknown) => {
        settle("");
        commands.report(error instanceof Error ? error.message : "Wright could not add that picture.");
      },
    ).finally(() => pending.delete(task));
    pending.add(task);
  }
}

export function pictureHandlers(commands: CommandContext) {
  return EditorView.domEventHandlers({
    paste(event, view) {
      const files = [...(event.clipboardData?.files ?? [])].filter(isImage);
      if (files.length === 0) return false;
      event.preventDefault();
      insertPictures(view, files, view.state.selection.main.head, commands);
      return true;
    },
    drop(event, view) {
      const files = [...(event.dataTransfer?.files ?? [])].filter(isImage);
      if (files.length === 0) return false;
      event.preventDefault();
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
      insertPictures(view, files, pos, commands);
      return true;
    },
  });
}
