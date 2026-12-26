import type { Root } from "mdast";

interface FadeNode {
  type: string;
  value?: string;
  children?: FadeNode[];
  position?: { start?: { offset?: number } };
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

/** Decorate Markdown text words without touching code, syntax, or whitespace. */
export function remarkStreamWordFade({ fadeFrom }: { fadeFrom: number }) {
  return (tree: Root): void => {
    let newWordIndex = 0;
    const visit = (node: FadeNode): void => {
      if (!node.children || node.type === "code" || node.type === "inlineCode") return;
      node.children = node.children.flatMap((child) => {
        if (child.type !== "text" || !child.value) {
          visit(child);
          return [child];
        }
        let offset = child.position?.start?.offset ?? 0;
        // Historical words stay a single text node. Splitting every old word
        // grew the DOM and React reconciliation work with the entire trace.
        if (offset + child.value.length <= fadeFrom) return [child];
        const tokens = child.value.match(/\s+|\S+/gu) ?? [];
        const decorated: FadeNode[] = [];
        let prefix = "";
        for (const token of tokens) {
          offset += token.length;
          if (offset <= fadeFrom || (/^\s+$/u.test(token) && decorated.length === 0)) { prefix += token; continue; }
          if (prefix) { decorated.push({ type: "text", value: prefix }); prefix = ""; }
          if (/^\s+$/u.test(token)) { decorated.push({ type: "text", value: token }); continue; }
          decorated.push({
            type: "text",
            value: token,
            data: {
              hName: "span",
              hProperties: {
                className: ["stream-word", "is-new", `delay-${Math.min(newWordIndex++, 8)}`],
              },
            },
          });
        }
        if (prefix) decorated.push({ type: "text", value: prefix });
        return decorated;
      });
    };
    visit(tree as unknown as FadeNode);
  };
}
