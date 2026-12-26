import type { PlanReference, StudioReference } from "../../protocol/messages";
import type { ComposerDraft } from "../../state/composerStore";

export interface MentionQuery {
  start: number;
  end: number;
  query: string;
}

export function orderedReferences(draft: ComposerDraft) {
  return [...draft.references]
    .filter((reference) =>
      reference.start >= 0 &&
      reference.end <= draft.text.length &&
      reference.start < reference.end &&
      draft.text.slice(reference.start, reference.end) === `@${reference.name}`,
    )
    .sort((a, b) => a.start - b.start);
}

/** A waiting question takes plain text, not the reference records a run takes. */
export function questionAnswerText(draft: ComposerDraft): string {
  let text = draft.text;
  for (const ref of orderedReferences(draft).reverse()) {
    if (ref.kind !== "plan" || !ref.path) continue;
    text = `${text.slice(0, ref.start)}[[${ref.path}]]${text.slice(ref.end)}`;
  }
  return text;
}

export function activeMention(draft: ComposerDraft, caret: number | null): MentionQuery | null {
  if (caret === null) return null;
  if (draft.references.some((reference) => caret > reference.start && caret <= reference.end)) return null;
  const before = draft.text.slice(0, caret);
  const match = /(?:^|[\s([{,;:])@([^@\n]{0,80})$/u.exec(before);
  if (!match) return null;
  const query = match[1] ?? "";
  const start = caret - query.length - 1;

  // An inline reference still contains its original `@` in the plain-text
  // draft. Once the caret moves beyond the pill, the mention regex can see
  // that `@` again and mistake everything typed after it for a live search.
  // Only a newly typed `@` may begin a mention; an atomic reference may not.
  if (draft.references.some((reference) => reference.start === start)) return null;

  return { start, end: caret, query };
}

export function insertReference(
  draft: ComposerDraft,
  mention: MentionQuery,
  reference: StudioReference | PlanReference,
): { draft: ComposerDraft; caret: number } {
  const label = `@${reference.name}`;
  const hasFollowingSpace = draft.text.slice(mention.end).startsWith(" ");
  const suffix = hasFollowingSpace ? "" : " ";
  const inserted = label + suffix;
  const delta = inserted.length - (mention.end - mention.start);
  const references = draft.references.flatMap((existing) => {
    if (existing.end <= mention.start) return [existing];
    if (existing.start >= mention.end) {
      return [{ ...existing, start: existing.start + delta, end: existing.end + delta }];
    }
    return [];
  });
  references.push({ ...reference, start: mention.start, end: mention.start + label.length });
  return {
    draft: {
      text: draft.text.slice(0, mention.start) + inserted + draft.text.slice(mention.end),
      references: references.sort((a, b) => a.start - b.start),
    },
    caret: mention.start + inserted.length + (hasFollowingSpace ? 1 : 0),
  };
}

function removeDraftRange(
  draft: ComposerDraft,
  start: number,
  end: number,
): { draft: ComposerDraft; caret: number } {
  const removed = Math.max(0, end - start);
  const references = draft.references.flatMap((reference) => {
    if (reference.end <= start) return [reference];
    if (reference.start >= end) {
      return [{ ...reference, start: reference.start - removed, end: reference.end - removed }];
    }
    return [];
  });
  return {
    draft: {
      text: draft.text.slice(0, start) + draft.text.slice(end),
      references,
    },
    caret: start,
  };
}

/** Put `text` in place of a range of the draft; references after it move with their words, and any inside it go. */
export function replaceDraftRange(
  draft: ComposerDraft,
  start: number,
  end: number,
  text: string,
): { draft: ComposerDraft; caret: number } {
  const delta = text.length - (end - start);
  const references = draft.references.flatMap((reference) => {
    if (reference.end <= start) return [reference];
    if (reference.start >= end) return [{ ...reference, start: reference.start + delta, end: reference.end + delta }];
    return [];
  });
  return {
    draft: { text: draft.text.slice(0, start) + text + draft.text.slice(end), references },
    caret: start + text.length,
  };
}

/** Only the pill is atomic; the editor handles its trailing space as ordinary text. */
export function removeReferenceBeforeCaret(
  draft: ComposerDraft,
  caret: number | null,
): { draft: ComposerDraft; caret: number } | null {
  if (caret === null) return null;
  const reference = orderedReferences(draft).find((candidate) => candidate.end === caret);
  if (!reference) return null;
  return removeDraftRange(draft, reference.start, caret);
}

export function referenceIsStale(reference: StudioReference | PlanReference, dataModelId: string | null): boolean {
  return reference.kind !== "plan" && reference.dataModelId !== dataModelId;
}
