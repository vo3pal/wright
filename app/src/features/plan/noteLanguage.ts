/**
 * The Markdown a plan note is written in: CommonMark with tables,
 * strikethrough and bare links, checklists that also know "in progress"
 * (`- [/]`), and [[links]] between notes.
 */
import { commonmarkLanguage, markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { tags } from "@lezer/highlight";
import { Autolink, Strikethrough, Table, type BlockContext, type LeafBlock, type LeafBlockParser, type MarkdownConfig } from "@lezer/markdown";

/** GFM's task list, with `[/]` for an item being worked on. */
class TaskParser implements LeafBlockParser {
  nextLine(): boolean { return false; }
  finish(cx: BlockContext, leaf: LeafBlock): boolean {
    cx.addLeafElement(leaf, cx.elt("Task", leaf.start, leaf.start + leaf.content.length, [
      cx.elt("TaskMarker", leaf.start, leaf.start + 3),
      ...cx.parser.parseInline(leaf.content.slice(3), leaf.start + 3),
    ]));
    return true;
  }
}

const PlanTaskList: MarkdownConfig = {
  defineNodes: [
    { name: "Task", block: true, style: tags.list },
    { name: "TaskMarker", style: tags.atom },
  ],
  parseBlock: [{
    name: "TaskList",
    leaf(cx, leaf) {
      return /^\[[ xX/]\][ \t]/.test(leaf.content) && cx.parentType().name === "ListItem" ? new TaskParser() : null;
    },
    after: "SetextHeading",
  }],
};

const OPEN_BRACKET = 91;
const CLOSE_BRACKET = 93;
const NEWLINE = 10;

/** [[Note]], [[Note#Heading]] and [[Note|shown text]]. */
const WikiLink: MarkdownConfig = {
  defineNodes: [
    { name: "WikiLink", style: tags.link },
    { name: "WikiLinkMark", style: tags.processingInstruction },
  ],
  parseInline: [{
    name: "WikiLink",
    parse(cx, next, pos) {
      if (next !== OPEN_BRACKET || cx.char(pos + 1) !== OPEN_BRACKET) return -1;
      for (let at = pos + 2; at < cx.end - 1; at += 1) {
        const char = cx.char(at);
        if (char === NEWLINE || char === OPEN_BRACKET) return -1;
        if (char !== CLOSE_BRACKET) continue;
        if (cx.char(at + 1) !== CLOSE_BRACKET || at === pos + 2) return -1;
        return cx.addElement(cx.elt("WikiLink", pos, at + 2, [cx.elt("WikiLinkMark", pos, pos + 2), cx.elt("WikiLinkMark", at, at + 2)]));
      }
      return -1;
    },
    before: "Link",
  }],
};

/** Classes, not colours: plan.css decides how each kind of text looks in both themes. */
const noteHighlight = HighlightStyle.define([
  { tag: tags.strong, class: "cm-plan-strong" },
  { tag: tags.emphasis, class: "cm-plan-em" },
  { tag: tags.strikethrough, class: "cm-plan-strike" },
  { tag: tags.link, class: "cm-plan-link-text" },
  { tag: tags.url, class: "cm-plan-url" },
  { tag: tags.monospace, class: "cm-plan-mono" },
  { tag: [tags.processingInstruction, tags.meta, tags.atom, tags.labelName, tags.contentSeparator], class: "cm-plan-mark" },
  { tag: tags.comment, class: "cm-plan-comment" },
]);

export function noteLanguage(): Extension {
  return [
    markdown({ base: commonmarkLanguage, extensions: [Table, Strikethrough, Autolink, PlanTaskList, WikiLink], completeHTMLTags: false }),
    syntaxHighlighting(noteHighlight),
  ];
}

/** The parts of a [[link]] as written between the brackets. */
export function parseWikiLink(inner: string): { target: string; heading: string; label: string } {
  const pipe = inner.indexOf("|");
  const address = pipe < 0 ? inner : inner.slice(0, pipe);
  const hash = address.indexOf("#");
  return {
    target: (hash < 0 ? address : address.slice(0, hash)).trim(),
    heading: hash < 0 ? "" : address.slice(hash + 1).trim(),
    label: pipe < 0 ? "" : inner.slice(pipe + 1).trim(),
  };
}
