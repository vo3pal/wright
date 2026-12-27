interface ReasoningChunk {
  text: string;
  fenced: boolean;
}

/** Track line fences instead of pairing arbitrary triple-backtick substrings.
 * Closing fences glued to prose need a block boundary before Markdown parses
 * them; otherwise the prose is swallowed by the preceding code block. */
function reasoningChunks(text: string): ReasoningChunk[] {
  const chunks: ReasoningChunk[] = [];
  let start = 0;
  let fence: { marker: string; length: number; indent: number; quotes: number } | null = null;
  // Include list indentation and blockquote prefixes so their code is also
  // protected from the paragraph repairs below.
  const lines = /^((?:[ \t]*>[ \t]?)*[ \t]*)(`{3,}|~{3,})([^\n]*)$/gm;
  for (const match of text.matchAll(lines)) {
    const line = match[0];
    const indent = match[1]!;
    const marker = match[2]!;
    const suffix = match[3]!;
    const at = match.index!;
    const quotes = indent.match(/>/g)?.length ?? 0;
    const column = indent.slice(indent.lastIndexOf(">") + 1).replace(/\t/g, "    ").length;
    const trailing = suffix.trimStart();
    const proseAt = at + indent.length + marker.length + suffix.length - trailing.length;
    if (fence) {
      if (marker[0] !== fence.marker || marker.length < fence.length || quotes !== fence.quotes || column > fence.indent + 3) continue;
      // A language tag alone can be literal Markdown inside a code sample.
      // Only split a malformed closer when its suffix looks like actual prose.
      const gluedProse = /^(?:\*\*|#{1,6}(?:[ \t]|$)|[A-Za-z][\w'’-]*(?:[,.!?:](?:[ \t]|$)|[ \t]+(?:=|[A-Za-z][\w'’-]*(?:[ \t]|[,.!?:]|$))))/.test(trailing);
      if (trailing && !gluedProse) continue;
      chunks.push({ text: text.slice(start, at) + indent + marker + (trailing ? "\n\n" + indent : suffix), fenced: true });
      start = trailing ? proseAt : at + line.length;
      fence = null;
      continue;
    }
    // Backticks in an info string make this an inline span, not a fence.
    if (marker[0] === "`" && suffix.includes("`")) continue;
    // Some traces omit the opener of a directory tree and start the next
    // paragraph with an orphan ` ```Actually, ...`. Remove only clear prose
    // prefixes, retaining language tags and arbitrary opening-fence metadata.
    if (/^(?:\*\*|#{1,6}[ \t]|[A-Z][\w'’-]*[,!?](?:[ \t]|$))/.test(trailing)) {
      chunks.push({ text: text.slice(start, at) + indent, fenced: false });
      start = proseAt;
      continue;
    }
    chunks.push({ text: text.slice(start, at), fenced: false });
    start = at;
    fence = { marker: marker[0]!, length: marker.length, indent: column, quotes };
  }
  chunks.push({ text: text.slice(start), fenced: fence !== null });
  return chunks;
}

/** Repair provider formatting glitches in reasoning only. Valid fenced code
 * keeps its contents, including while its closing fence is still streaming. */
export function normalizeReasoningText(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  return reasoningChunks(normalized).map(({ text: chunk, fenced }) => {
    if (fenced) return chunk;
    const paragraphs = chunk.split(/\n\s*\n/);
    // A few providers send each word as its own paragraph. Repair only long
    // runs of tiny plain-text fragments; keep lists and deliberate Markdown.
    const tinyPlain = (part: string) => {
      const value = part.trim();
      return value.length > 0 && value.length <= 24 && value.split(/\s+/).length <= 3 &&
        !/[\n`*_#>|]/.test(value) && !/^([-+]|\d+[.)])\s/.test(value);
    };
    // Keep empty edge paragraphs: they carry the blank-line boundary between
    // a protected fence and the following prose.
    const repaired: string[] = [];
    for (let i = 0; i < paragraphs.length;) {
      let end = i;
      while (end < paragraphs.length && tinyPlain(paragraphs[end]!)) end++;
      if (end - i >= 4) {
        const joined = paragraphs.slice(i, end).map((part) => part.trim()).join(" ")
          .replace(/\s+([.,!?;:])/g, "$1");
        repaired.push(joined);
        i = end;
      } else {
        repaired.push(paragraphs[i]!);
        i++;
      }
    }
    return repaired.join("\n\n")
      // Some reasoning providers escape formatting punctuation even though the
      // payload is already Markdown.
      .replace(/\\([*_`#>~-])/g, "$1")
      // Adjacent bold summary headings can arrive as separate chunks without
      // a separator: `**First****Second**`. Restore their block boundary.
      .replace(/([^*\s])\*{4}(?=[A-Za-z])/g, "$1**\n\n**")
      // Turn glued section labels into real Markdown blocks.
      .replace(/([^\n])(?=\*\*[A-Za-z][^*\n]{0,80}:\*\*)/g, "$1\n\n")
      .replace(/(\*\*[^*\n]+:\*\*)(?=\S)/g, "$1\n")
      // Providers sometimes stream a numbered inventory as `Script)2. Next`.
      // A newline plus a marker space makes it a real ordered list again.
      .replace(/([)\]])(?=(?:[1-9]|[1-9]\d)\.\s*[A-Z@])/g, "$1\n")
      .replace(/(^|\n)(\s*)(\d+)\.(?=\S)/g, "$1$2$3. ")
      .replace(/([^\n])\n(\d+\.\s)/g, "$1\n\n$2");
  }).join("");
}
