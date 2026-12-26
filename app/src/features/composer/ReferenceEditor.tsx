import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useId,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Check, LoaderCircle, NotebookText, Unplug } from "lucide-react";
import { openPlanReference } from "@/features/plan/planLinks";
import { planMentions } from "@/features/plan/planModel";
import { usePlanStore } from "@/features/plan/planStore";
import { hostClient } from "@/bridge/client";
import { ClassIcon } from "@/lib/classIcon";
import type { MessageReference, PlanReference, StudioReference } from "@/protocol/messages";
import type { ComposerDraft } from "@/state/composerStore";
import {
  activeMention,
  insertReference,
  orderedReferences,
  referenceIsStale,
  removeReferenceBeforeCaret,
  replaceDraftRange,
  type MentionQuery,
} from "./referenceModel";
import { dictationInsert } from "@/features/voice/voiceModel";
import { SlashMenu } from "./SlashMenu";
import { activeSlash, commandTokenEnd, defaultSlashIndex, slashItems, type SlashCommandInfo, type SlashItem, type SlashState } from "./slashModel";
import { enterAction } from "./submissionState";

interface SearchReference extends StudioReference {
  selected?: boolean;
}

function selectReferenceInStudio(reference: StudioReference): void {
  void hostClient
    .request({
      type: "select_instance",
      path: reference.path,
      dataModelId: reference.dataModelId,
      debugId: reference.debugId,
    })
    .then((ack) => {
      if (!ack.ok) console.error("[wright] Studio reference selection failed", ack.error);
    })
    .catch((error) => console.error("[wright] Studio reference selection failed", error));
}

function MatchText({ text, query }: { text: string; query: string }) {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return text;
  const start = text.toLowerCase().indexOf(normalizedQuery);
  if (start < 0) return text;
  const end = start + normalizedQuery.length;
  return (
    <>
      {text.slice(0, start)}
      <span className="reference-query-match">{text.slice(start, end)}</span>
      {text.slice(end)}
    </>
  );
}

interface ReferenceCacheEntry {
  projectId: string;
  dataModelId: string | null;
  query: string;
  items: SearchReference[];
  cachedAt: number;
}

const referenceCache = new Map<string, ReferenceCacheEntry>();
const referenceCacheTtlMs = 5_000;
const referenceCacheLimit = 80;

function normalizedReferenceQuery(query: string): string {
  return query.trim().toLowerCase();
}

function referenceCacheKey(projectId: string, dataModelId: string | null, query: string): string {
  return `${projectId}\u0000${dataModelId ?? ""}\u0000${normalizedReferenceQuery(query)}`;
}

function cacheReferenceResults(
  projectId: string,
  dataModelId: string | null,
  query: string,
  items: SearchReference[],
): void {
  const key = referenceCacheKey(projectId, dataModelId, query);
  referenceCache.delete(key);
  referenceCache.set(key, {
    projectId,
    dataModelId,
    query: normalizedReferenceQuery(query),
    items,
    cachedAt: Date.now(),
  });
  while (referenceCache.size > referenceCacheLimit) {
    const oldest = referenceCache.keys().next().value;
    if (oldest === undefined) break;
    referenceCache.delete(oldest);
  }
}

function cachedReferenceResults(
  projectId: string,
  dataModelId: string | null,
  query: string,
): { items: SearchReference[]; fresh: boolean; exact: boolean } | null {
  const normalized = normalizedReferenceQuery(query);
  const exact = referenceCache.get(referenceCacheKey(projectId, dataModelId, normalized));
  if (exact) {
    return { items: exact.items, fresh: Date.now() - exact.cachedAt < referenceCacheTtlMs, exact: true };
  }

  let closest: ReferenceCacheEntry | null = null;
  for (const entry of referenceCache.values()) {
    if (
      entry.projectId === projectId &&
      entry.dataModelId === dataModelId &&
      normalized.startsWith(entry.query) &&
      (!closest || entry.query.length > closest.query.length)
    ) {
      closest = entry;
    }
  }
  if (!closest) return null;
  const items = closest.items.filter((item) =>
    `${item.name}\n${item.className}\n${item.path}\n${item.parentPath}`.toLowerCase().includes(normalized)
  );
  return { items, fresh: false, exact: false };
}

export interface ReferenceEditorHandle {
  focus: () => void;
  /** Take the keyboard back with the caret where it was. */
  focusAtCaret: () => void;
  /** Take the keyboard with the caret after the last character. */
  focusEnd: () => void;
  rememberCaret: () => void;
  openReferences: () => void;
  /** Start a command in an empty message. */
  openCommands: () => void;
  /** Put dictated words at the caret, or where the caret last was. */
  insertDictation: (spoken: string) => void;
}

function genericReferenceIcon(plan = false): SVGSVGElement {
  const namespace = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(namespace, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("fill", "none");
  icon.setAttribute("stroke", "currentColor");
  icon.setAttribute("stroke-width", "1.8");
  icon.setAttribute("stroke-linejoin", "round");
  icon.setAttribute("aria-hidden", "true");
  icon.classList.add("reference-pill__icon");
  const path = document.createElementNS(namespace, "path");
  path.setAttribute("d", plan ? "M5 3h15v18H5zM2 7h5M2 12h5M2 17h5M10 8h7M10 12h5" : "M12 2 3 7v10l9 5 9-5V7l-9-5ZM3 7l9 5 9-5M12 12v10");
  icon.append(path);
  return icon;
}

function appendEditorPill(
  editor: HTMLElement,
  reference: MessageReference,
  currentDataModelId: string | null,
): void {
  const pill = document.createElement("span");
  pill.contentEditable = "false";
  pill.dataset.referenceId = reference.id;
  pill.className = "reference-pill";
  const stale = referenceIsStale(reference, currentDataModelId);
  if (stale) pill.classList.add("reference-pill--stale");
  pill.title = reference.kind === "plan" ? `Open ${reference.path || "game plan"}` : stale
    ? `${reference.path}\nStudio changed; remove this stale reference and choose it again.`
    : `${reference.className}\n${reference.path}\nClick to select in Studio`;

  if (!stale) {
    const activate = () => reference.kind === "plan" ? openPlanReference(reference.path) : selectReferenceInStudio(reference);
    pill.classList.add("reference-pill--actionable");
    pill.setAttribute("role", "button");
    pill.setAttribute("aria-label", reference.kind === "plan" ? pill.title : `Select ${reference.name} in Studio`);
    pill.tabIndex = 0;
    pill.addEventListener("click", (event) => {
      event.stopPropagation();
      activate();
    });
    pill.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      event.stopPropagation();
      activate();
    });
  }

  if (reference.kind === "plan") {
    pill.append(genericReferenceIcon(true));
  } else if (reference.className && reference.className !== "Instance") {
    const icon = document.createElement("img");
    icon.src = `/class-icons/${encodeURIComponent(reference.className)}.png`;
    icon.alt = "";
    icon.draggable = false;
    icon.className = "class-icon reference-pill__icon";
    icon.addEventListener("error", () => icon.replaceWith(genericReferenceIcon()), { once: true });
    pill.append(icon);
  } else {
    pill.append(genericReferenceIcon());
  }
  pill.append(document.createTextNode(`@${reference.name}`));
  if (stale) {
    const marker = document.createElement("span");
    marker.setAttribute("aria-hidden", "true");
    marker.className = "reference-pill__stale-marker";
    pill.append(marker);
  }
  editor.append(pill);
}

/** `commandEnd`: the message's first word is a known command ending there, drawn in the command colour. */
function renderDraft(
  editor: HTMLElement,
  draft: ComposerDraft,
  currentDataModelId: string | null,
  commandEnd: number | null,
): void {
  editor.replaceChildren();
  const appendText = (start: number, end: number) => {
    if (commandEnd !== null && start === 0 && commandEnd <= end) {
      const token = document.createElement("span");
      token.dataset.slashCommand = "";
      token.className = "slash-command-token";
      token.textContent = draft.text.slice(0, commandEnd);
      editor.append(token);
      start = commandEnd;
    }
    if (end > start) editor.append(document.createTextNode(draft.text.slice(start, end)));
  };
  let offset = 0;
  for (const reference of orderedReferences(draft)) {
    if (reference.start > offset) appendText(offset, reference.start);
    appendEditorPill(editor, reference, currentDataModelId);
    offset = reference.end;
  }
  if (offset < draft.text.length) appendText(offset, draft.text.length);
  if (editor.childNodes.length === 0) editor.append(document.createTextNode(""));
  editor.dataset.empty = String(draft.text.length === 0);
}

/** The editor already shows the command word as it should: coloured exactly when the first word is a command. */
function commandTokenInStep(editor: HTMLElement, text: string, commandEnd: number | null): boolean {
  // Chrome carries the colour of a deleted command word onto what is typed next, as a <font> or styled <span>.
  const carried = [...editor.children].some((node) => node instanceof HTMLElement && !["BR", "DIV", "P"].includes(node.tagName)
    && node.dataset.referenceId === undefined && node.dataset.slashCommand === undefined);
  if (carried) return false;
  const tokens = editor.querySelectorAll("[data-slash-command]");
  if (commandEnd === null) return tokens.length === 0;
  return tokens.length === 1 && editor.firstChild === tokens[0] && tokens[0]!.textContent === text.slice(0, commandEnd);
}

function readEditor(editor: HTMLElement, known: MessageReference[]): ComposerDraft {
  let text = "";
  const references: MessageReference[] = [];
  const byId = new Map(known.map((reference) => [reference.id, reference]));
  let hasTextChars = false;
  let brCount = 0;
  let blockCount = 0;

  const visit = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.textContent ?? "";
      if (value.length > 0) hasTextChars = true;
      text += value;
      return;
    }
    if (!(node instanceof HTMLElement)) {
      for (const child of node.childNodes) visit(child);
      return;
    }
    const referenceId = node.dataset.referenceId;
    if (referenceId) {
      const reference = byId.get(referenceId);
      if (!reference) return;
      const start = text.length;
      text += `@${reference.name}`;
      references.push({ ...reference, start, end: text.length });
      return;
    }
    if (node.tagName === "BR") {
      brCount += 1;
      text += "\n";
      return;
    }
    const block = node.tagName === "DIV" || node.tagName === "P";
    if (block) {
      blockCount += 1;
      if (text && !text.endsWith("\n")) text += "\n";
    }
    for (const child of node.childNodes) visit(child);
  };

  for (const child of editor.childNodes) visit(child);
  // Deleting all text in a contentEditable leaves a single sentinel <br> (or <div><br></div>).
  if (references.length === 0 && !hasTextChars && brCount <= 1 && blockCount <= 1) {
    return { text: "", references: [] };
  }
  return { text: text.replaceAll("\u00a0", " "), references };
}

function pointOffset(editor: HTMLElement, container: Node, offset: number, references: MessageReference[]): number | null {
  if (!editor.contains(container)) return null;
  const before = document.createRange();
  before.selectNodeContents(editor);
  before.setEnd(container, offset);
  const fragment = document.createElement("div");
  fragment.append(before.cloneContents());
  return readEditor(fragment, references).text.length;
}

function selectionOffsets(editor: HTMLElement, references: MessageReference[]): { start: number; end: number } | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const start = pointOffset(editor, range.startContainer, range.startOffset, references);
  if (start === null) return null;
  if (range.collapsed) return { start, end: start };
  const end = pointOffset(editor, range.endContainer, range.endOffset, references);
  return end === null ? null : { start, end };
}

function caretOffset(editor: HTMLElement, references: MessageReference[]): number | null {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  return pointOffset(editor, range.startContainer, range.startOffset, references);
}

function resolveEditorPoint(editor: HTMLElement, target: number): { container: Node; offset: number } {
  let offset = 0;
  let index = 0;
  for (const node of editor.childNodes) {
    if (node instanceof HTMLElement && node.dataset.referenceId) {
      const length = node.textContent?.replace(/!$/u, "").length ?? 0;
      if (target <= offset) return { container: editor, offset: index };
      if (target <= offset + length) return { container: editor, offset: index + 1 };
      offset += length;
      index += 1;
      continue;
    }
    // The coloured command word holds one text node of its own.
    const text = node instanceof HTMLElement && node.dataset.slashCommand !== undefined ? node.firstChild : node;
    if (text?.nodeType === Node.TEXT_NODE) {
      const length = text.textContent?.length ?? 0;
      if (target <= offset + length) return { container: text, offset: Math.max(0, target - offset) };
      offset += length;
    }
    index += 1;
  }
  return { container: editor, offset: editor.childNodes.length };
}

function restoreSelection(editor: HTMLElement, start: number, end: number): void {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  const startPoint = resolveEditorPoint(editor, start);
  const endPoint = start === end ? startPoint : resolveEditorPoint(editor, end);
  range.setStart(startPoint.container, startPoint.offset);
  range.setEnd(endPoint.container, endPoint.offset);
  selection.removeAllRanges();
  selection.addRange(range);
}

function restoreCaret(editor: HTMLElement, target: number): void {
  restoreSelection(editor, target, target);
}

/** True only when a Studio reference pill in the editor changed stale/live state. */
function hasStaleStateMismatch(editor: HTMLElement, draft: ComposerDraft, currentDataModelId: string | null): boolean {
  const studioRefs = orderedReferences(draft).filter((ref) => ref.kind !== "plan");
  if (studioRefs.length === 0) return false;
  for (const ref of studioRefs) {
    const pill = editor.querySelector<HTMLElement>(`[data-reference-id="${CSS.escape(ref.id)}"]`);
    if (!pill) return true;
    if (pill.classList.contains("reference-pill--stale") !== referenceIsStale(ref, currentDataModelId)) return true;
  }
  return false;
}

function insertPlainText(text: string): void {
  if (document.execCommand("insertText", false, text)) return;
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return;
  const range = selection.getRangeAt(0);
  range.deleteContents();
  const node = document.createTextNode(text);
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
  node.parentElement?.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
}

export const ReferenceEditor = forwardRef<ReferenceEditorHandle, {
  draft: ComposerDraft;
  draftKey: string;
  projectId?: string;
  planKey?: string;
  currentDataModelId: string | null;
  connected: boolean;
  placeholder: string;
  placeholderContent?: ReactNode;
  centered: boolean;
  autoFocus: boolean;
  ariaLabel?: string;
  readOnly?: boolean;
  sendKey: "enter" | "mod-enter";
  describedBy?: string;
  onChange: (draft: ComposerDraft) => void;
  /** Send. The draft is passed as typed: the parent may not have rendered the last keystroke yet. */
  onSubmit: (draft?: ComposerDraft, mode?: "queue" | "redirect") => void;
  /** Files pasted into the editor (a screenshot, a copied file). */
  onPasteFiles?: (files: File[]) => void;
  /** Commands offered while the message starts with "/". */
  slashCommands?: readonly SlashCommandInfo[];
  /** The command list opened: the moment to refresh what it offers. */
  onSlashOpen?: () => void;
}>(function ReferenceEditor(
  {
    draft,
    draftKey,
    projectId,
    planKey,
    currentDataModelId,
    connected,
    placeholder,
    placeholderContent,
    centered,
    autoFocus,
    ariaLabel = "Message Wright",
    readOnly = false,
    sendKey,
    describedBy,
    onChange,
    onSubmit,
    onPasteFiles,
    slashCommands,
    onSlashOpen,
  },
  forwardedRef,
) {
  const editorRef = useRef<HTMLDivElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const draftRef = useRef(draft);
  const searchSequence = useRef(0);
  const savedCaret = useRef(0);
  const blurTimer = useRef<number | null>(null);
  const listboxId = useId();
  const dismissedMentionStart = useRef<number | null>(null);
  const [mention, setMention] = useState<MentionQuery | null>(null);
  const [studioResults, setResults] = useState<SearchReference[]>([]);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const activeKey = mention ? planKey : undefined;
  const plan = usePlanStore((s) => activeKey ? s.indexes[activeKey] : undefined);
  const planStatus = usePlanStore((s) => activeKey ? s.status[activeKey] : undefined);
  const results = useMemo<Array<SearchReference | PlanReference>>(() => {
    if (!mention || !projectId) return [];
    const notes = planMentions(projectId, plan?.notes ?? [], mention.query);
    const studio = connected ? studioResults : [];
    if (!notes.length) return studio;
    const query = normalizedReferenceQuery(mention.query);
    if (/^plan(?:\s|:|\/|$)/.test(query)) return [...notes, ...studio];
    const first = query && !studio.some((item) => item.name.toLowerCase() === query) ? 0 : query ? 1 : 3;
    return [...studio.slice(0, first), ...notes.slice(0, 4), ...studio.slice(first), ...notes.slice(4)];
  }, [mention, projectId, plan, connected, studioResults]);
  const selectedIndex = results.length ? Math.max(0, results.findIndex((row) => row.id === pickedId)) : null;
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [menuBelow, setMenuBelow] = useState(false);
  const slashListId = `${listboxId}-commands`;
  const slashDismissed = useRef(false);
  const [slash, setSlash] = useState<SlashState | null>(null);
  // The highlighted row belongs to what was typed when it was picked; more letters start from the default again.
  const [slashPick, setSlashPick] = useState<{ typed: string; index: number | null } | null>(null);
  const slashActive = slash !== null;
  const slashRows = slash && slashCommands ? slashItems(slash, slashCommands) : [];
  const slashOpen = slashRows.length > 0;
  const slashTyped = slash ? `${slash.stage} ${slash.name} ${slash.query}` : "";
  const slashIndex = !slash || !slashOpen ? null : slashPick?.typed === slashTyped ? slashPick.index : defaultSlashIndex(slash, slashRows);

  const commandsRef = useRef(slashCommands ?? []);
  commandsRef.current = slashCommands ?? [];
  const dataModelIdRef = useRef(currentDataModelId);
  dataModelIdRef.current = currentDataModelId;
  const commandEndOf = (text: string) => commandTokenEnd(text, commandsRef.current);

  const commit = (next: ComposerDraft) => {
    draftRef.current = next;
    editorRef.current?.setAttribute("data-empty", String(next.text.length === 0));
    onChange(next);
  };

  const updateMention = (next: MentionQuery | null) => {
    if (!next) dismissedMentionStart.current = null;
    setMention(next && next.start !== dismissedMentionStart.current ? next : null);
  };

  const updateSlash = (next: SlashState | null) => {
    if (!next) slashDismissed.current = false;
    setSlash(next && !slashDismissed.current ? next : null);
  };

  const refreshMention = () => {
    const editor = editorRef.current;
    const caret = editor ? caretOffset(editor, draftRef.current.references) : null;
    if (caret !== null) savedCaret.current = caret;
    updateMention(editor ? activeMention(draftRef.current, caret) : null);
    updateSlash(editor ? activeSlash(draftRef.current.text, caret) : null);
  };

  const rememberCaret = () => {
    const editor = editorRef.current;
    const caret = editor ? caretOffset(editor, draftRef.current.references) : null;
    if (caret !== null) savedCaret.current = caret;
  };

  const renderAndPlace = (next: ComposerDraft, caret: number) => {
    const editor = editorRef.current;
    if (!editor) return;
    savedCaret.current = caret;
    renderDraft(editor, next, dataModelIdRef.current, commandEndOf(next.text));
    editor.focus();
    restoreCaret(editor, caret);
  };

  const openReferences = () => {
    const editor = editorRef.current;
    if (!editor || !projectId) return;
    if (blurTimer.current !== null) {
      window.clearTimeout(blurTimer.current);
      blurTimer.current = null;
    }
    let caret = caretOffset(editor, draftRef.current.references);
    if (caret === null) caret = Math.min(savedCaret.current, draftRef.current.text.length);
    editor.focus();
    restoreCaret(editor, caret);
    const before = draftRef.current.text.slice(0, caret);
    const prefix = before.length > 0 && !/[\s([{,;:]$/u.test(before) ? " @" : "@";
    insertPlainText(prefix);
    window.setTimeout(refreshMention, 0);
  };

  const openCommands = () => {
    const editor = editorRef.current;
    // A command starts the message, so there is nowhere to put one in a message already begun.
    if (!editor || draftRef.current.text.length > 0) return;
    if (blurTimer.current !== null) {
      window.clearTimeout(blurTimer.current);
      blurTimer.current = null;
    }
    editor.focus();
    restoreCaret(editor, 0);
    insertPlainText("/");
    window.setTimeout(refreshMention, 0);
  };

  const insertDictation = (spoken: string) => {
    const editor = editorRef.current;
    if (!editor) return;
    if (blurTimer.current !== null) {
      window.clearTimeout(blurTimer.current);
      blurTimer.current = null;
    }
    const current = draftRef.current;
    let caret = caretOffset(editor, current.references) ?? Math.min(savedCaret.current, current.text.length);
    // Never into the middle of a reference: after it.
    const pill = current.references.find((reference) => caret > reference.start && caret < reference.end);
    if (pill) caret = pill.end;
    const words = dictationInsert(current.text.slice(0, caret), current.text.slice(caret), spoken);
    if (!words) return;
    const replaced = replaceDraftRange(current, caret, caret, words);
    commit(replaced.draft);
    renderAndPlace(replaced.draft, replaced.caret);
  };

  useImperativeHandle(forwardedRef, () => ({
    focus: () => editorRef.current?.focus(),
    focusAtCaret: () => {
      const editor = editorRef.current;
      if (!editor || document.activeElement === editor) return;
      editor.focus();
      restoreCaret(editor, Math.min(savedCaret.current, draftRef.current.text.length));
    },
    focusEnd: () => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.focus();
      restoreCaret(editor, draftRef.current.text.length);
    },
    rememberCaret,
    openReferences,
    openCommands,
    insertDictation,
  }));

  useLayoutEffect(() => {
    draftRef.current = draft;
    savedCaret.current = draft.text.length;
    const editor = editorRef.current;
    if (editor) renderDraft(editor, draft, dataModelIdRef.current, commandEndOf(draft.text));
    slashDismissed.current = false;
    setSlash(null);
  }, [draftKey]);

  // Studio switches DataModels on every playtest start/stop. Only touch the DOM
  // when a Studio reference pill actually changed stale state, and keep the
  // user's caret/selection intact when we do.
  useLayoutEffect(() => {
    const editor = editorRef.current;
    const current = draftRef.current;
    if (!editor || !hasStaleStateMismatch(editor, current, currentDataModelId)) return;
    const focused = document.activeElement === editor;
    const selection = focused ? selectionOffsets(editor, current.references) : null;
    renderDraft(editor, current, currentDataModelId, commandEndOf(current.text));
    if (focused && selection) restoreSelection(editor, selection.start, selection.end);
  }, [currentDataModelId]);

  useLayoutEffect(() => {
    if (draft === draftRef.current) return;
    draftRef.current = draft;
    const editor = editorRef.current;
    if (editor) renderDraft(editor, draft, dataModelIdRef.current, commandEndOf(draft.text));
    // The draft was replaced from outside (sent, cleared): no command is being typed any more.
    slashDismissed.current = false;
    setSlash(null);
  }, [draft]);

  useEffect(() => {
    if (slashActive) onSlashOpen?.();
  }, [slashActive]);

  // A prompt command the host reports after it was typed is coloured as soon as it is known.
  useEffect(() => {
    const editor = editorRef.current;
    if (editor) syncCommandToken(editor, draftRef.current.text, selectionOffsets(editor, draftRef.current.references));
  }, [slashCommands]);

  useEffect(() => {
    if (!autoFocus) return;
    const editor = editorRef.current;
    if (!editor || document.activeElement === editor) return;
    editor.focus();
    restoreCaret(editor, Math.min(savedCaret.current, draftRef.current.text.length));
  }, [autoFocus, draftKey, centered]);

  useEffect(() => () => {
    if (blurTimer.current !== null) window.clearTimeout(blurTimer.current);
  }, []);

  useEffect(() => {
    if (projectId && mention && (connected || planKey)) return;
    searchSequence.current += 1;
    setMention(null);
    setResults([]);
    setSearching(false);
    setSearchError(null);
  }, [connected, projectId, mention, planKey]);

  useEffect(() => {
    if (activeKey && projectId) void usePlanStore.getState().load(projectId, activeKey);
  }, [activeKey, projectId]);

  useEffect(() => {
    setPickedId(null);
    if (!mention || !connected || !projectId) return;
    const sequence = ++searchSequence.current;
    const cached = cachedReferenceResults(projectId, currentDataModelId, mention.query);
    setSearching(!cached?.fresh || !cached.exact);
    setSearchError(null);
    setResults(cached?.items ?? []);
    if (cached?.fresh && cached.exact) return;

    const timer = window.setTimeout(() => {
      void hostClient
        .request({ type: "get_studio_references", projectId, query: mention.query, limit: 24 })
        .then((ack) => {
          if (!ack.ok) throw new Error(ack.error ?? "Studio instance search failed.");
          const data = ack.data as { items?: SearchReference[] } | undefined;
          const items = Array.isArray(data?.items) ? data.items : [];
          cacheReferenceResults(projectId, currentDataModelId, mention.query, items);
          if (sequence !== searchSequence.current) return;
          setResults(items);
        })
        .catch((error) => {
          if (sequence !== searchSequence.current) return;
          if (!cached) setResults([]);
          setSearchError(error instanceof Error ? error.message : "Studio instance search failed.");
        })
        .finally(() => {
          if (sequence === searchSequence.current) setSearching(false);
        });
    }, mention.query ? 110 : 0);
    return () => window.clearTimeout(timer);
  }, [connected, currentDataModelId, mention, projectId]);

  useLayoutEffect(() => {
    if ((!mention && !slashActive) || !editorRef.current) return;
    const updatePlacement = () => {
      const rect = editorRef.current!.getBoundingClientRect();
      const above = rect.top - 12;
      const below = window.innerHeight - rect.bottom - 12;
      setMenuBelow(above < 220 && below > above);
    };
    updatePlacement();
    window.addEventListener("resize", updatePlacement);
    return () => window.removeEventListener("resize", updatePlacement);
  }, [mention, slashActive]);

  useEffect(() => {
    if (selectedIndex === null) return;
    const selected = resultsRef.current?.querySelector<HTMLElement>(`[data-reference-index="${selectedIndex}"]`);
    selected?.scrollIntoView({ block: "nearest" });
  }, [results, selectedIndex]);

  const choose = (reference: SearchReference | PlanReference) => {
    if (!mention) return;
    const inserted = insertReference(draftRef.current, mention, reference);
    commit(inserted.draft);
    dismissedMentionStart.current = null;
    setMention(null);
    setResults([]);
    renderAndPlace(inserted.draft, inserted.caret);
  };

  /** Colour the first word, or stop colouring it, once it does or no longer names a command. The caret stays where it was. */
  const syncCommandToken = (editor: HTMLElement, text: string, selection: { start: number; end: number } | null) => {
    const commandEnd = commandEndOf(text);
    if (commandTokenInStep(editor, text, commandEnd)) return;
    renderDraft(editor, draftRef.current, dataModelIdRef.current, commandEnd);
    if (selection !== null && document.activeElement === editor) restoreSelection(editor, selection.start, selection.end);
  };

  const handleInput = (event: FormEvent<HTMLDivElement>) => {
    const editor = editorRef.current;
    if (!editor) return;
    const composing = (event.nativeEvent as InputEvent).isComposing;
    const next = readEditor(editor, draftRef.current.references);
    commit(next);
    if (next.text.length === 0 && editor.firstElementChild !== null && !composing) {
      renderAndPlace(next, 0);
    }
    const caret = caretOffset(editor, next.references);
    if (caret !== null) savedCaret.current = caret;
    // Rebuilding the text mid-composition would break an input method's word.
    if (!composing) syncCommandToken(editor, next.text, selectionOffsets(editor, next.references));
    updateMention(activeMention(next, caret));
    updateSlash(activeSlash(next.text, caret));
  };

  /** Put a chosen row into the message. `run` (Enter) also sends it when it needs nothing more typed; a click only fills it in. */
  const chooseSlash = (item: SlashItem, run: boolean) => {
    if (!slash || item.disabled) return;
    const submit = run && item.submit;
    const insert = submit ? item.insert.trimEnd() : item.insert;
    // A space already after the typed range is reused, not doubled.
    const reuseSpace = insert.endsWith(" ") && draftRef.current.text.slice(slash.end).startsWith(" ");
    const replaced = replaceDraftRange(draftRef.current, slash.start, slash.end, reuseSpace ? insert.slice(0, -1) : insert);
    const caret = replaced.caret + (reuseSpace ? 1 : 0);
    commit(replaced.draft);
    renderAndPlace(replaced.draft, caret);
    setSlashPick(null);
    if (submit) {
      setSlash(null);
      onSubmit(replaced.draft);
      return;
    }
    updateSlash(activeSlash(replaced.draft.text, caret));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (mention) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        if (selectedIndex !== null) setPickedId(results[(selectedIndex + direction + results.length) % results.length]!.id);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const candidate = results[selectedIndex ?? 0];
        if (candidate) choose(candidate);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        dismissedMentionStart.current = mention.start;
        setMention(null);
        setResults([]);
        return;
      }
    }

    if (!mention && slashOpen) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        const index = slashIndex === null
          ? (direction > 0 ? 0 : slashRows.length - 1)
          : (slashIndex + direction + slashRows.length) % slashRows.length;
        setSlashPick({ typed: slashTyped, index });
        return;
      }
      // With no row highlighted, Enter sends what was typed and Tab moves on as usual.
      const picked = slashIndex === null ? undefined : slashRows[slashIndex];
      if (picked && (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey))) {
        event.preventDefault();
        chooseSlash(picked, event.key === "Enter");
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        slashDismissed.current = true;
        setSlash(null);
        return;
      }
    }

    if (event.key === "Backspace") {
      const editor = editorRef.current;
      const caret = editor ? caretOffset(editor, draftRef.current.references) : null;
      const removed = removeReferenceBeforeCaret(draftRef.current, caret);
      if (removed) {
        event.preventDefault();
        commit(removed.draft);
        renderAndPlace(removed.draft, removed.caret);
        return;
      }
    }

    if (event.key === "Enter") {
      event.preventDefault();
      const action = enterAction(sendKey, event);
      if (action === "newline") insertPlainText("\n");
      else onSubmit(draftRef.current, action);
    }
  };

  return (
    <div className="relative">
      {mention && (
        <div
          id={listboxId}
          className={`reference-menu mention-menu ${menuBelow ? "is-below" : ""}`}
          role="listbox"
          aria-label="Studio instances and game plan"
        >
          <div className="composer-menu-heading" aria-hidden="true">{connected ? "Studio and plan" : "Game plan"}</div>
          <div ref={resultsRef} className="mention-list">
            {results.map((reference, index) => (
              <button
                key={reference.id}
                data-reference-index={index}
                type="button"
                role="option"
                id={`${listboxId}-${index}`}
                aria-selected={index === selectedIndex}
                title={reference.kind === "plan" ? reference.path || "Game plan" : `${reference.className}\n${reference.path}`}
                onMouseEnter={() => setPickedId(reference.id)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(reference)}
                className={`mention-option ${index === selectedIndex ? "is-active" : ""}`}
              >
                {reference.kind === "plan" ? <NotebookText className="shrink-0" size={14} /> : <ClassIcon className={reference.className} size={14} />}
                <span className="mention-option-name"><MatchText text={reference.name} query={mention.query} /></span>
                {reference.parentPath && <span className="mention-option-path"><MatchText text={reference.parentPath} query={mention.query} /></span>}
                {reference.kind !== "plan" && reference.selected && <Check size={12} className="mention-option-selected" aria-label="Selected in Studio" />}
              </button>
            ))}
            {(searching || planStatus === "loading") && results.length === 0 && (
              <div className="flex items-center justify-center gap-2 px-3 py-5 text-[11px] text-muted">
                <LoaderCircle size={12} className="animate-spin" /> <span className="shimmer-text">Searching</span>
              </div>
            )}
            {!searching && planStatus !== "loading" && planStatus !== "error" && results.length === 0 && !searchError && (
              <div className="px-3 py-5 text-center text-[11px] text-muted">
                {connected ? "No matching instances or plan notes." : "No matching plan notes."}
              </div>
            )}
            {planStatus === "error" && <div role="alert" className="px-3 py-2 text-xs text-fail">Could not load the plan. Reopen @ to retry.</div>}
            {searchError && (
              <div className="flex items-start gap-2 px-3 py-4 text-[11px] text-fail" role="alert">
                <Unplug size={12} className="mt-0.5 shrink-0" />
                <span>{searchError}</span>
              </div>
            )}
          </div>
        </div>
      )}
      {!mention && slashOpen && (
        <SlashMenu
          id={slashListId}
          heading={slash?.stage === "argument" ? `/${slash.name}` : "Commands"}
          items={slashRows}
          selectedIndex={slashIndex}
          below={menuBelow}
          onHover={(index) => setSlashPick({ typed: slashTyped, index })}
          onChoose={(item) => chooseSlash(item, false)}
        />
      )}
      <div className="reference-editor-field">
        <div
          ref={editorRef}
          contentEditable={!readOnly}
          aria-readonly={readOnly || undefined}
          spellCheck
          autoCorrect="on"
          suppressContentEditableWarning
          role="textbox"
          aria-label={ariaLabel}
          aria-multiline="true"
          aria-autocomplete="list"
          aria-expanded={mention !== null || slashOpen}
          aria-controls={mention ? listboxId : slashOpen ? slashListId : undefined}
          aria-activedescendant={mention
            ? (selectedIndex !== null && results[selectedIndex] ? `${listboxId}-${selectedIndex}` : undefined)
            : slashOpen && slashIndex !== null && slashRows[slashIndex] ? `${slashListId}-${slashIndex}` : undefined}
          aria-describedby={describedBy}
          data-placeholder={placeholderContent ? "" : placeholder}
          data-empty={draft.text.length === 0}
          onInput={handleInput}
          onCompositionEnd={() => {
            const editor = editorRef.current;
            if (editor) syncCommandToken(editor, draftRef.current.text, selectionOffsets(editor, draftRef.current.references));
          }}
          onKeyDown={handleKeyDown}
          onKeyUp={(event) => {
            if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(event.key)) {
              refreshMention();
            }
          }}
          onClick={refreshMention}
          onPaste={(event) => {
            event.preventDefault();
            const files = [...event.clipboardData.files];
            // A copied file or screenshot attaches; its file name is not typed in.
            if (files.length > 0 && onPasteFiles) { onPasteFiles(files); return; }
            insertPlainText(event.clipboardData.getData("text/plain"));
          }}
          onDrop={(event) => event.preventDefault()}
          onBlur={() => {
            rememberCaret();
            blurTimer.current = window.setTimeout(() => {
              setMention(null);
              setSlash(null);
              blurTimer.current = null;
            }, 120);
          }}
          className={`reference-editor selectable ${centered ? "is-centered" : "is-docked"}`}
        />
        {placeholderContent && draft.text.length === 0 && (
          <div className="reference-placeholder" aria-hidden="true">{placeholderContent}</div>
        )}
      </div>
    </div>
  );
});
