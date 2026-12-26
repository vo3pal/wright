/**
 * Shared unified-diff rows, in the style of desktop code review tools: a
 * coloured edge bar (hatched for removals, solid for additions), separate
 * old and new line numbers, tinted rows with the exact changed words marked,
 * and folded "N unmodified lines" gaps. Used by script cards and the Changes
 * pane so every diff in Wright looks the same.
 */
import { memo, type CSSProperties } from "react";
import { ChevronsUpDown } from "lucide-react";
import { HighlightedCode } from "@/lib/syntaxHighlight";
import type { ScriptDiffRow } from "./scriptDiff";

/** Gutter width for the widest line number in a diff. */
export function diffGutterStyle(rows: readonly ScriptDiffRow[]): CSSProperties {
  const max = rows.reduce((value, row) => Math.max(value, row.oldLine ?? 0, row.newLine ?? 0, row.line ?? 0), 0);
  return { "--diff-num": `${Math.max(2, String(max).length) + 1}ch` } as CSSProperties;
}

export const DiffRowView = memo(function DiffRowView({ row }: { row: ScriptDiffRow }) {
  // Streaming rows only know one position; show it in the column it belongs to.
  const oldLine = row.oldLine ?? (row.kind === "del" ? row.line : row.kind === "ctx" ? row.line : undefined);
  const newLine = row.newLine ?? (row.kind === "del" ? undefined : row.line);
  return (
    <div className={`diff-row is-${row.kind}`} data-line-key={row.id}>
      <span className="diff-bar" aria-hidden="true" />
      <span className="diff-num" aria-label={oldLine === undefined ? undefined : `Old line ${oldLine}`}>{oldLine}</span>
      <span className="diff-num" aria-label={newLine === undefined ? undefined : `New line ${newLine}`}>{newLine}</span>
      <span className="diff-code">
        {row.segments
          ? row.segments.map((segment, index) => segment.changed
            ? <span key={index} className="diff-word"><HighlightedCode code={segment.text} language="luau" /></span>
            : <HighlightedCode key={index} code={segment.text} language="luau" />)
          : <HighlightedCode code={row.text || " "} language="luau" />}
        {row.ending && <span className="diff-ending"> {row.ending}</span>}
      </span>
    </div>
  );
});

export function DiffGap({ count, onReveal }: { count: number; onReveal: () => void }) {
  const label = `${count} unmodified line${count === 1 ? "" : "s"}`;
  return (
    <button type="button" className="diff-gap" aria-label={`Show ${label}`} onClick={onReveal}>
      <ChevronsUpDown size={12} strokeWidth={1.75} aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}
