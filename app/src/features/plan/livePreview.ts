/**
 * Live Preview: the note is Markdown text and stays Markdown text, but it is
 * drawn as what it means. Marks (#, **, [ ], links' addresses) are hidden
 * until the cursor reaches them, checkboxes can be clicked, pictures and
 * tables are shown in place. Nothing here changes the document; every bit of
 * it is decoration over the syntax tree, so what Wright reads is exactly what
 * the user sees when they put the cursor there.
 *
 * Two layers, because CodeMirror requires it: decorations inside a line come
 * from a view plugin (only for what is on screen); ones that replace whole
 * lines or add a block (pictures, tables) come from a state field.
 */
import { syntaxTree } from "@codemirror/language";
import { Facet, StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { parseWikiLink } from "./noteLanguage";
import { isPlanAsset, isSourceImage, resolveLink } from "./planModel";

export interface PreviewContext {
  projectId: string;
  planKey: string;
  /** Follow a [[link]]: the note it names, and the heading in it if any. */
  openNote: (target: string, heading: string) => void;
  /** Follow an ordinary link. */
  openUrl: (url: string) => void;
  /** Select a Studio instance a note refers to. */
  selectInstance: (path: string) => void;
  /** Show a picture large. */
  openImage: (path: string, alt: string) => void;
  /** An address the window can show for a picture kept in the plan. */
  assetUrl: (path: string) => Promise<string>;
}

export const previewContext = Facet.define<PreviewContext, PreviewContext | null>({ combine: (values) => values[0] ?? null });

/** The plan's notes, so a link to one that does not exist can be drawn as such. */
export const setPlanNotes = StateEffect.define<readonly string[]>();
export const setSourceImages = StateEffect.define<readonly string[]>();
const sourceImages = StateField.define<readonly string[]>({
  create: () => [],
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setSourceImages)) return effect.value;
    return value;
  },
});
const planNotes = StateField.define<readonly string[]>({
  create: () => [],
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setPlanNotes)) return effect.value;
    return value;
  },
});

/** Whether the keyboard is in the editor: syntax is only revealed around a cursor the user is using. */
export const setFocused = StateEffect.define<boolean>();
const focused = StateField.define<boolean>({
  create: () => false,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(setFocused)) return effect.value;
    return value;
  },
});

/** True when a cursor or selection reaches into [from, to]. */
function toucher(state: EditorState): (from: number, to: number) => boolean {
  if (!state.field(focused)) return () => false;
  const ranges = state.selection.ranges;
  return (from, to) => ranges.some((range) => range.from <= to && range.to >= from);
}

// ── widgets ──────────────────────────────────────────────────────────────────

type TaskState = "open" | "doing" | "done";

class CheckboxWidget extends WidgetType {
  constructor(readonly status: TaskState) { super(); }
  eq(other: CheckboxWidget): boolean { return other.status === this.status; }
  toDOM(view: EditorView): HTMLElement {
    const box = document.createElement("span");
    box.className = `cm-plan-checkbox is-${this.status}`;
    box.setAttribute("role", "checkbox");
    box.setAttribute("aria-checked", this.status === "done" ? "true" : this.status === "doing" ? "mixed" : "false");
    box.setAttribute("aria-label", this.status === "done" ? "Done. Click to reopen" : this.status === "doing" ? "In progress. Click to mark done" : "Not done. Click to mark done");
    box.addEventListener("mousedown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      // Found again at click time: the note may have changed since this box was drawn.
      const line = view.state.doc.lineAt(view.posAtDOM(box));
      const marker = /\[([ xX/])\]/.exec(line.text);
      if (!marker) return;
      const at = line.from + marker.index + 1;
      view.dispatch({ changes: { from: at, to: at + 1, insert: marker[1] === "x" || marker[1] === "X" ? " " : "x" }, userEvent: "input.toggle" });
    });
    return box;
  }
  ignoreEvent(): boolean { return true; }
}

class RuleWidget extends WidgetType {
  eq(): boolean { return true; }
  toDOM(): HTMLElement {
    const rule = document.createElement("span");
    rule.className = "cm-plan-hr";
    return rule;
  }
}

const CALLOUT_KINDS: Record<string, string> = {
  note: "info", info: "info", tip: "info", idea: "info", question: "info", todo: "info", abstract: "info", summary: "info", example: "info", quote: "info",
  success: "pass", done: "pass", check: "pass",
  warning: "warn", caution: "warn", attention: "warn", important: "warn",
  danger: "fail", error: "fail", bug: "fail", failure: "fail", fail: "fail",
};

class CalloutLabel extends WidgetType {
  constructor(readonly name: string) { super(); }
  eq(other: CalloutLabel): boolean { return other.name === this.name; }
  toDOM(): HTMLElement {
    const label = document.createElement("span");
    label.className = "cm-plan-callout-label";
    label.textContent = this.name.charAt(0).toUpperCase() + this.name.slice(1).toLowerCase();
    return label;
  }
}

class StudioPill extends WidgetType {
  constructor(readonly label: string, readonly path: string, readonly className: string) { super(); }
  eq(other: StudioPill): boolean { return other.label === this.label && other.path === this.path && other.className === this.className; }
  toDOM(view: EditorView): HTMLElement {
    const pill = document.createElement("span");
    pill.className = "cm-plan-studio";
    pill.dataset.tooltip = this.path;
    if (/^[A-Za-z0-9]+$/.test(this.className) && this.className !== "Instance") {
      const icon = document.createElement("img");
      icon.className = "class-icon";
      icon.src = `/class-icons/${this.className}.png`;
      icon.width = icon.height = 14;
      icon.alt = "";
      icon.draggable = false;
      icon.addEventListener("error", () => icon.remove());
      pill.append(icon);
    }
    pill.append(this.label.replace(/^@/, ""));
    pill.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || event.altKey) return;
      event.preventDefault();
      view.state.facet(previewContext)?.selectInstance(this.path);
    });
    return pill;
  }
  ignoreEvent(event: Event): boolean { return !(event as MouseEvent).altKey; }
}

class ImageWidget extends WidgetType {
  constructor(readonly src: string, readonly alt: string, readonly block: boolean, readonly planKey: string, readonly available: boolean) { super(); }
  eq(other: ImageWidget): boolean {
    return other.src === this.src && other.alt === this.alt && other.block === this.block && other.planKey === this.planKey && other.available === this.available;
  }
  toDOM(view: EditorView): HTMLElement {
    const frame: HTMLElement = document.createElement(this.block ? "div" : "span");
    frame.className = "cm-plan-image";
    if (!this.available) {
      frame.classList.add("is-missing");
      frame.textContent = `Reference off or missing: ${this.alt || "Picture"}`;
      return frame;
    }
    const image = document.createElement("img");
    image.alt = this.alt;
    image.draggable = false;
    image.addEventListener("load", () => view.requestMeasure());
    frame.append(image);
    (view.state.facet(previewContext)?.assetUrl(this.src) ?? Promise.reject(new Error("no plan"))).then(
      (url) => { image.src = url; },
      () => {
        frame.classList.add("is-missing");
        frame.textContent = this.alt ? `Picture not found: ${this.alt}` : "Picture not found";
        view.requestMeasure();
      },
    );
    frame.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || event.altKey || frame.classList.contains("is-missing")) return;
      event.preventDefault();
      view.state.facet(previewContext)?.openImage(this.src, this.alt);
    });
    return frame;
  }
  ignoreEvent(event: Event): boolean { return !(event as MouseEvent).altKey; }
}

/** One table row's cells: split at bars that are not escaped and not inside code. */
function tableCells(row: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let inCode = false;
  const text = row.trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "\\" && text[index + 1] === "|") { cell += "|"; index += 1; continue; }
    if (char === "`") inCode = !inCode;
    if (char === "|" && !inCode) { cells.push(cell.trim()); cell = ""; continue; }
    cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|~~[^~]+~~|\*[^*\s][^*]*\*|\[\[[^\]]+\]\]|\[[^\]]+\]\([^)]+\))/g;

/** A table cell's text with its emphasis, code and links drawn. Built from text nodes only. */
function renderInline(parent: HTMLElement, text: string): void {
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const token = match[0];
    parent.append(text.slice(last, match.index));
    last = match.index + token.length;
    const add = (tag: string, content: string, className?: string) => {
      const element = document.createElement(tag);
      if (className) element.className = className;
      element.textContent = content;
      parent.append(element);
    };
    if (token.startsWith("**")) add("strong", token.slice(2, -2));
    else if (token.startsWith("`")) add("code", token.slice(1, -1), "cm-plan-inline-code");
    else if (token.startsWith("~~")) add("s", token.slice(2, -2));
    else if (token.startsWith("[[")) {
      const link = parseWikiLink(token.slice(2, -2));
      add("span", link.label || link.target, "cm-plan-wikilink");
    } else if (token.startsWith("[")) add("span", token.slice(1, token.indexOf("](")), "cm-plan-link");
    else add("em", token.slice(1, -1));
  }
  parent.append(text.slice(last));
}

class TableWidget extends WidgetType {
  constructor(readonly source: string) { super(); }
  eq(other: TableWidget): boolean { return other.source === this.source; }
  toDOM(): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "cm-plan-table";
    const table = document.createElement("table");
    const rows = this.source.split("\n").filter((row) => row.trim());
    const aligns = tableCells(rows[1] ?? "").map((cell) => /^:-+:$/.test(cell) ? "center" : /-+:$/.test(cell) ? "right" : "");
    const addRow = (parent: HTMLElement, cells: string[], tag: "th" | "td") => {
      const row = document.createElement("tr");
      cells.forEach((cell, index) => {
        const element = document.createElement(tag);
        if (aligns[index]) element.style.textAlign = aligns[index]!;
        if (cell.length > 30) element.className = "is-prose";
        renderInline(element, cell);
        row.append(element);
      });
      parent.append(row);
    };
    const head = document.createElement("thead");
    addRow(head, tableCells(rows[0] ?? ""), "th");
    const body = document.createElement("tbody");
    for (const row of rows.slice(2)) addRow(body, tableCells(row), "td");
    table.append(head, body);
    wrap.append(table);
    return wrap;
  }
  // A click lands the cursor in the table, which shows its source for editing.
  ignoreEvent(event: Event): boolean {
    const target = event.target as HTMLElement;
    return event instanceof MouseEvent && target.classList.contains("cm-plan-table") && event.offsetY >= target.clientHeight;
  }
}

// ── decorations inside lines ─────────────────────────────────────────────────

const hidden = Decoration.replace({});
const bulletMark = Decoration.mark({ class: "cm-plan-bullet" });
const numberMark = Decoration.mark({ class: "cm-plan-number" });
const inlineCodeMark = Decoration.mark({ class: "cm-plan-inline-code" });
const ruleWidget = Decoration.replace({ widget: new RuleWidget() });

/** The decorations inside lines, for the parts of the note in `visibleRanges`. */
export function inlineDecorations(state: EditorState, visibleRanges: ReadonlyArray<{ from: number; to: number }>): DecorationSet {
  const touches = toucher(state);
  const lineTouched = (pos: number): boolean => {
    const line = state.doc.lineAt(pos);
    return touches(line.from, line.to);
  };
  const notes = state.field(planNotes).map((path) => ({ path }));
  const out: Range<Decoration>[] = [];
  const hide = (from: number, to: number): void => { if (to > from) out.push(hidden.range(from, to)); };
  const lineClass = (pos: number, name: string): void => { out.push(Decoration.line({ class: name }).range(state.doc.lineAt(pos).from)); };
  // A node that spans two visible ranges is decorated once.
  const seen = new Set<string>();
  const tree = syntaxTree(state);

  for (const visible of visibleRanges) {
    /** Every line of [from, to] that is on screen. */
    const eachLine = (from: number, to: number, add: (line: { from: number; number: number }) => void): void => {
      for (let pos = Math.max(from, visible.from); pos <= Math.min(to, visible.to);) {
        const line = state.doc.lineAt(pos);
        add(line);
        pos = line.to + 1;
      }
    };
    tree.iterate({
      from: visible.from,
      to: visible.to,
      enter: (node) => {
        const { name } = node;
        if (name === "Document" || name === "Paragraph") return;
        const id = `${name}:${node.from}`;
        const multiLine = name === "Blockquote" || name === "FencedCode" || name === "CodeBlock" || name === "Table";
        if (!multiLine) {
          if (seen.has(id)) return false;
          seen.add(id);
        }

        if (name.startsWith("ATXHeading")) {
          lineClass(node.from, `cm-plan-h cm-plan-h${name.slice(10)}`);
          const mark = node.node.firstChild;
          if (mark?.name === "HeaderMark" && !lineTouched(node.from)) {
            hide(mark.from, Math.min(mark.to + (state.sliceDoc(mark.to, mark.to + 1) === " " ? 1 : 0), node.to));
          }
          return;
        }
        if (name === "SetextHeading1" || name === "SetextHeading2") {
          lineClass(node.from, `cm-plan-h cm-plan-h${name.slice(-1)}`);
          return;
        }
        if (name === "Blockquote") {
          const first = state.doc.lineAt(node.from);
          const callout = /^\s*>\s*\[!([A-Za-z]+)\][+-]?/.exec(first.text);
          const kind = callout ? CALLOUT_KINDS[callout[1]!.toLowerCase()] ?? "info" : null;
          eachLine(node.from, node.to, (line) => {
            out.push(Decoration.line({ class: kind ? `cm-plan-callout is-${kind}${line.number === first.number ? " is-title" : ""}` : "cm-plan-quote" }).range(line.from));
          });
          if (callout && !seen.has(id) && !touches(first.from, first.to)) {
            const at = first.from + first.text.indexOf("[!");
            const end = first.from + callout[0].length;
            out.push(Decoration.replace({ widget: new CalloutLabel(callout[1]!) }).range(at, end));
          }
          seen.add(id);
          return;
        }
        if (name === "QuoteMark") {
          if (!lineTouched(node.from)) hide(node.from, node.to + (state.sliceDoc(node.to, node.to + 1) === " " ? 1 : 0));
          return false;
        }
        if (name === "FencedCode" || name === "CodeBlock") {
          const first = state.doc.lineAt(node.from).number;
          const last = state.doc.lineAt(node.to).number;
          const end = node.node.lastChild;
          const closed = name === "FencedCode" && end?.name === "CodeMark" && state.doc.lineAt(end.from).number === last && last > first;
          eachLine(node.from, node.to, (line) => {
            const fence = name === "FencedCode" && (line.number === first || (closed && line.number === last));
            out.push(Decoration.line({
              class: `cm-plan-code-line${line.number === first ? " is-first" : ""}${line.number === last ? " is-last" : ""}${fence ? " is-fence" : ""}`,
            }).range(line.from));
          });
          return false;
        }
        if (name === "Table") {
          eachLine(node.from, node.to, (line) => { out.push(Decoration.line({ class: "cm-plan-table-line" }).range(line.from)); });
          return false;
        }
        if (name === "InlineCode") {
          out.push(inlineCodeMark.range(node.from, node.to));
          if (!touches(node.from, node.to)) for (const mark of node.node.getChildren("CodeMark")) hide(mark.from, mark.to);
          return false;
        }
        if (name === "Emphasis" || name === "StrongEmphasis" || name === "Strikethrough") {
          if (!touches(node.from, node.to)) {
            for (const mark of node.node.getChildren(name === "Strikethrough" ? "StrikethroughMark" : "EmphasisMark")) hide(mark.from, mark.to);
          }
          return;
        }
        if (name === "Link") {
          const marks = node.node.getChildren("LinkMark");
          const url = node.node.getChild("URL");
          if (!url || marks.length < 4) return;
          const textFrom = marks[0]!.to;
          const textTo = marks[1]!.from;
          if (textTo <= textFrom || touches(node.from, node.to)) return;
          const href = state.sliceDoc(url.from, url.to);
          if (href.startsWith("studio:")) {
            const title = node.node.getChild("LinkTitle");
            let path = href.slice(7);
            try { path = decodeURIComponent(path); } catch { /* shown as written */ }
            out.push(Decoration.replace({
              widget: new StudioPill(state.sliceDoc(textFrom, textTo), path, title ? state.sliceDoc(title.from + 1, title.to - 1) : ""),
            }).range(node.from, node.to));
            return false;
          }
          hide(node.from, textFrom);
          hide(textTo, node.to);
          out.push(Decoration.mark({ class: "cm-plan-link", attributes: { "data-plan-href": href } }).range(textFrom, textTo));
          return;
        }
        if (name === "Image") return false;
        if (name === "WikiLink") {
          const inner = state.sliceDoc(node.from + 2, node.to - 2);
          const link = parseWikiLink(inner);
          const missing = !resolveLink(notes, link.target);
          const attributes = { "data-plan-note": link.target, "data-plan-heading": link.heading };
          if (touches(node.from, node.to)) {
            out.push(Decoration.mark({ class: `cm-plan-wikilink is-raw${missing ? " is-missing" : ""}`, attributes }).range(node.from + 2, node.to - 2));
            return false;
          }
          const pipe = inner.indexOf("|");
          // "[[Shop|the shop]]" shows its label; with no label it shows what it points at.
          const shownFrom = link.label ? node.from + 2 + pipe + 1 : node.from + 2;
          const shownTo = link.label || pipe < 0 ? node.to - 2 : node.from + 2 + pipe;
          hide(node.from, shownFrom);
          hide(shownTo, node.to);
          if (shownTo > shownFrom) out.push(Decoration.mark({ class: `cm-plan-wikilink${missing ? " is-missing" : ""}`, attributes }).range(shownFrom, shownTo));
          return false;
        }
        if (name === "HorizontalRule") {
          if (lineTouched(node.from)) lineClass(node.from, "cm-plan-hr-raw");
          else out.push(ruleWidget.range(node.from, node.to));
          return false;
        }
        if (name === "ListItem") {
          const mark = node.node.getChild("ListMark");
          if (!mark) return;
          const ordered = node.node.parent?.name === "OrderedList";
          const task = node.node.getChild("Task");
          const marker = task?.getChild("TaskMarker");
          // A wrapped item hangs under its own text, not under its mark. The widths are the note font's:
          // a space is 0.222em, a digit 0.621em, and the bullet and the checkbox are given fixed ones.
          const itemLine = state.doc.lineAt(mark.from);
          const lead = itemLine.text.slice(0, mark.from - itemLine.from).replace(/\t/g, "    ").length * 0.222;
          const markWidth = ordered ? (mark.to - mark.from - 1) * 0.621 + 0.221 : 0.6;
          const hang = (width: string, space = 0.222): void => {
            out.push(Decoration.line({ class: "cm-plan-item", attributes: { style: `--plan-hang: calc(${(lead + space).toFixed(3)}em + ${width})` } }).range(itemLine.from));
          };
          if (!task || !marker) {
            out.push((ordered ? numberMark : bulletMark).range(mark.from, mark.to));
            hang(`${markWidth.toFixed(3)}em`);
            return;
          }
          const char = state.sliceDoc(marker.from + 1, marker.from + 2);
          const status: TaskState = char === " " ? "open" : char === "/" ? "doing" : "done";
          lineClass(mark.from, `cm-plan-task is-${status}`);
          // A numbered checklist keeps its numbers; a bulleted one shows only the boxes.
          const from = ordered ? marker.from : mark.from;
          if (ordered) out.push(numberMark.range(mark.from, mark.to));
          const boxed = !touches(from, marker.to);
          if (boxed) out.push(Decoration.replace({ widget: new CheckboxWidget(status) }).range(from, marker.to + (state.sliceDoc(marker.to, marker.to + 1) === " " ? 1 : 0)));
          // The box is 23px wide with its gap; a numbered checklist keeps its number and a space before it.
          if (boxed) hang(ordered ? `${(markWidth + 0.222).toFixed(3)}em + 23px` : "23px", 0);
          return;
        }
        return;
      },
    });
  }
  return Decoration.set(out, true);
}

const inlinePreview = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = inlineDecorations(view.state, view.visibleRanges); }
  update(update: ViewUpdate): void {
    const changed = update.docChanged || update.viewportChanged || update.selectionSet ||
      syntaxTree(update.startState) !== syntaxTree(update.state) ||
      update.startState.field(focused) !== update.state.field(focused) ||
      update.startState.field(planNotes) !== update.state.field(planNotes) ||
      update.startState.facet(previewContext) !== update.state.facet(previewContext);
    if (changed) this.decorations = inlineDecorations(update.state, update.view.visibleRanges);
  }
}, { decorations: (plugin) => plugin.decorations });

// ── pictures and tables ──────────────────────────────────────────────────────

const BLOCK_CONTAINERS = new Set(["Document", "BulletList", "OrderedList", "ListItem", "Blockquote", "Paragraph", "Task"]);

/** Pictures and tables: the decorations that take whole lines. */
export function blockDecorations(state: EditorState): DecorationSet {
  const touches = toucher(state);
  const context = state.facet(previewContext);
  const out: Range<Decoration>[] = [];
  syntaxTree(state).iterate({
    enter: (node) => {
      if (node.name === "Table") {
        const start = state.doc.lineAt(node.from);
        const end = state.doc.lineAt(node.to);
        // A table inside a list or a quote is left as text: replacing whole lines would take the list's marks with it.
        if (node.from === start.from && node.node.parent?.name === "Document" && !touches(start.from, end.to)) {
          out.push(Decoration.replace({ widget: new TableWidget(state.sliceDoc(start.from, end.to)), block: true }).range(start.from, end.to));
        }
        return false;
      }
      if (node.name === "Image") {
        const url = node.node.getChild("URL");
        const src = url ? state.sliceDoc(url.from, url.to) : "";
        // Only pictures kept in the plan are drawn; an address elsewhere stays an address.
        const reference = isSourceImage(src);
        if (!context || (!reference && !isPlanAsset(src))) return false;
        const marks = node.node.getChildren("LinkMark");
        const alt = marks.length >= 2 ? state.sliceDoc(marks[0]!.to, marks[1]!.from) : "";
        const line = state.doc.lineAt(node.from);
        const alone = line.text.trim() === state.sliceDoc(node.from, node.to);
        const enabled = !reference || state.field(sourceImages).includes(src.slice(7));
        const widget = (block: boolean) => new ImageWidget(src, alt, block, context.planKey, enabled);
        if (!touches(alone ? line.from : node.from, alone ? line.to : node.to)) out.push(Decoration.replace({ widget: widget(false) }).range(node.from, node.to));
        // While its source is being edited the picture stays in view, under the line.
        else out.push(Decoration.widget({ widget: widget(true), side: 1, block: true }).range(line.to));
        return false;
      }
      return BLOCK_CONTAINERS.has(node.name);
    },
  });
  return Decoration.set(out, true);
}

const blockPreview = StateField.define<DecorationSet>({
  create: (state) => blockDecorations(state),
  update(value, transaction) {
    const changed = transaction.docChanged || !!transaction.selection || transaction.effects.some((e) => e.is(setSourceImages)) ||
      syntaxTree(transaction.startState) !== syntaxTree(transaction.state) ||
      transaction.startState.field(focused) !== transaction.state.field(focused);
    return changed ? blockDecorations(transaction.state) : value;
  },
  provide: (field) => EditorView.decorations.from(field),
});

// ── following links ──────────────────────────────────────────────────────────

const linkClicks = EditorView.domEventHandlers({
  mousedown(event, view) {
    if (event.button !== 0 || event.altKey) return false;
    const target = event.target instanceof Element ? event.target : null;
    const context = view.state.facet(previewContext);
    if (!target || !context) return false;
    const following = event.ctrlKey || event.metaKey;
    const note = target.closest<HTMLElement>("[data-plan-note]");
    // A link the cursor is in is being edited: it is followed only with Ctrl.
    if (note && (following || !note.classList.contains("is-raw"))) {
      event.preventDefault();
      context.openNote(note.dataset.planNote ?? "", note.dataset.planHeading ?? "");
      return true;
    }
    const link = target.closest<HTMLElement>("[data-plan-href]");
    if (link) {
      event.preventDefault();
      context.openUrl(link.dataset.planHref ?? "");
      return true;
    }
    return false;
  },
});

/** State every note editor needs whether or not it is drawn as Live Preview. */
export const previewState: Extension = [planNotes, sourceImages, focused, EditorView.focusChangeEffect.of((_state, focusing) => setFocused.of(focusing))];

/** The Live Preview layer itself. Leaving it out shows the note as its source. */
export const livePreview: Extension = [inlinePreview, blockPreview, linkClicks];
