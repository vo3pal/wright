import { diffLines } from "diff";

export interface DiffRowData {
  kind: "add" | "del" | "ctx" | "pending";
  text: string;
  oldLine?: number;
  newLine?: number;
}

/** Keep every source line, including empty lines and lines made only of spaces. */
export function computeDiffRows(before: string, after: string, incomplete = false): DiffRowData[] {
  const rows: DiffRowData[] = [];
  let oldLine = 1;
  let newLine = 1;

  // Creating or replacing a script streams with no old source. Avoid running
  // the diff algorithm again for every incoming character of a long draft.
  if (before === "") {
    if (after === "") return rows;
    const lines = after.split("\n");
    if (after.endsWith("\n")) lines.pop();
    return lines.map((text) => ({ kind: "add", text, newLine: newLine++ }));
  }

  const parts = diffLines(before, after);
  let lastAnchor = -1;
  if (incomplete) {
    for (let index = 0; index < parts.length; index += 1) {
      if (!parts[index]!.added && !parts[index]!.removed) lastAnchor = index;
    }
  }
  // The suffix has not arrived yet. Pair newly written lines with the old
  // lines they are replacing, while keeping the untouched old tail neutral.
  // Once a following context line arrives, the entire hunk becomes certain.
  let provisionalDeletes = incomplete
    ? parts.slice(lastAnchor + 1).filter((part) => part.added).reduce((count, part) => {
      const lines = part.value.split("\n");
      return count + lines.length - (part.value.endsWith("\n") ? 1 : 0);
    }, 0)
    : 0;
  for (const [index, part] of parts.entries()) {
    // A final newline ends the preceding line; it is not another empty line.
    const lines = part.value.split("\n");
    if (part.value.endsWith("\n")) lines.pop();
    for (const text of lines) {
      if (part.added) rows.push({ kind: "add", text, newLine: newLine++ });
      else if (part.removed) {
        const uncertainTail = incomplete && index > lastAnchor;
        const kind = uncertainTail && provisionalDeletes-- <= 0 ? "pending" : "del";
        rows.push({ kind, text, oldLine: oldLine++ });
      }
      else rows.push({ kind: "ctx", text, oldLine: oldLine++, newLine: newLine++ });
    }
  }

  return rows;
}
