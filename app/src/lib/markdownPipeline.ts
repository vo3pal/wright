import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkRehype from "remark-rehype";
import rehypeKatex from "rehype-katex";
import { urlAttributes } from "html-url-attributes";
import type { Root, RootContent } from "hast";
import { normalizeReasoningText } from "./reasoningText";
import { remarkStreamWordFade } from "./streamWordFade";
import { remarkStudioCodeLinks, remarkStudioMentions, type StudioMentionTarget } from "./studioMentions";
import { safeMarkdownUrl } from "./markdownUrl";

export interface MarkdownParseRequest {
  id: number;
  revision: number;
  text: string;
  reasoning?: boolean;
  fadeFrom?: number;
  references?: readonly StudioMentionTarget[];
}
export interface MarkdownParseResult {
  id: number;
  revision: number;
  /** null reuses the preceding result's node at the same index. */
  blocks: (RootContent | null)[];
  textLength: number;
}

function createProcessor({ references, fadeFrom }: Pick<MarkdownParseRequest, "references" | "fadeFrom">) {
  const processor = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkStudioCodeLinks);
  if (references?.length) processor.use(remarkStudioMentions, { references });
  if (fadeFrom !== undefined) processor.use(remarkStreamWordFade, { fadeFrom });
  return processor.use(remarkRehype, { allowDangerousHtml: true })
    .use(rehypeKatex, { trust: false, strict: "ignore" }).freeze();
}

const defaultProcessor = createProcessor({});

/** Later text can change earlier blocks, e.g. a reference definition at the end. */
export function parseMarkdown(request: MarkdownParseRequest): { tree: Root; textLength: number } {
  const text = request.reasoning ? normalizeReasoningText(request.text) : request.text;
  const processor = request.references?.length || request.fadeFrom !== undefined ? createProcessor(request) : defaultProcessor;
  const tree = processor.runSync(processor.parse(text)) as Root;
  const clean = (node: Root | RootContent): void => {
    delete node.position;
    if (node.type === "element") {
      for (const key of Object.keys(node.properties)) {
        const tags = urlAttributes[key];
        if (tags === null || (Array.isArray(tags) && tags.includes(node.tagName))) {
          node.properties[key] = safeMarkdownUrl(String(node.properties[key] ?? ""));
        }
      }
    }
    if ("children" in node) {
      // Drop raw HTML after conversion so surrounding block separators stay intact.
      node.children = node.children.filter((child) => child.type !== "raw");
      node.children.forEach(clean);
    }
  };
  clean(tree);
  return { tree, textLength: text.length };
}

/** Send only changed blocks. Unchanged blocks keep their React and DOM trees. */
export class MarkdownBlockCache {
  private signatures: string[] = [];
  update(request: MarkdownParseRequest): MarkdownParseResult {
    const { tree, textLength } = parseMarkdown(request);
    const signatures = tree.children.map((node) => JSON.stringify(node));
    const blocks = tree.children.map((node, index) => signatures[index] === this.signatures[index] ? null : node);
    this.signatures = signatures;
    return { id: request.id, revision: request.revision, blocks, textLength };
  }
}
