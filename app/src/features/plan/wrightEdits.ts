/**
 * Where Wright has just written in a note: its text flashes once, and the
 * lines keep a quiet mark in the margin until the edit is undone or dismissed.
 * The marks move with the text as the user goes on typing.
 */
import { StateEffect, StateField, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";

export const markWrightEdit = StateEffect.define<{ id: string; ranges: ReadonlyArray<{ from: number; to: number }> }>();
/** Remove one edit's marks, or with null, all of them. */
export const clearWrightEdits = StateEffect.define<string | null>();

const marks = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    let next = value.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(markWrightEdit)) {
        const { id, ranges } = effect.value;
        const { doc } = transaction.state;
        const add: Range<Decoration>[] = [];
        const lines = new Set<number>();
        for (const range of ranges) {
          const from = Math.min(range.from, doc.length);
          const to = Math.min(range.to, doc.length);
          if (to > from) add.push(Decoration.mark({ class: "cm-plan-wright", editId: id }).range(from, to));
          // Text that was only removed still marks the line it was taken from.
          for (let pos = from; pos <= to;) {
            const line = doc.lineAt(pos);
            if (!lines.has(line.from)) {
              lines.add(line.from);
              add.push(Decoration.line({ class: "cm-plan-wright-line", editId: id }).range(line.from));
            }
            pos = line.to + 1;
          }
        }
        next = next.update({ add, sort: true });
      } else if (effect.is(clearWrightEdits)) {
        const id = effect.value;
        next = id === null ? Decoration.none : next.update({ filter: (_from, _to, decoration) => decoration.spec.editId !== id });
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

export const wrightEdits: Extension = marks;
