import type { Root } from "mdast";
import { studioReferenceHref, studioReferencePath } from "./studioReference";

export interface StudioMentionTarget {
  name: string;
  path: string;
}

interface MentionNode {
  type: string;
  value?: string;
  url?: string;
  children?: MentionNode[];
}

function escapePattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const CODE_LINK = /^\[([^\]\n]+)\]\((studio:[^\s)]+)(?:\s+"[^"]*")?\)$/;

/** Models sometimes wrap a whole `[@Name](studio:Path)` link in backticks.
 * Turn a code span that is exactly one Studio link back into that link. */
export function remarkStudioCodeLinks() {
  return (tree: Root): void => {
    const visit = (node: MentionNode): void => {
      if (!node.children || node.type === "link" || node.type === "linkReference") return;
      node.children = node.children.map((child) => {
        if (child.type !== "inlineCode") {
          visit(child);
          return child;
        }
        const match = CODE_LINK.exec(child.value?.trim() ?? "");
        if (!match || !studioReferencePath(match[2])) return child;
        return { type: "link", url: match[2], children: [{ type: "text", value: match[1] }] };
      });
    };
    visit(tree as unknown as MentionNode);
  };
}

/** Link names only when they identify one selected Studio instance. */
export function remarkStudioMentions({ references }: { references: readonly StudioMentionTarget[] }) {
  const byName = new Map<string, StudioMentionTarget | null>();
  for (const reference of references) {
    if (!reference.name || !reference.path) continue;
    const previous = byName.get(reference.name);
    if (previous === undefined) byName.set(reference.name, reference);
    else if (previous?.path !== reference.path) byName.set(reference.name, null);
  }

  const unique = [...byName.values()].filter((value): value is StudioMentionTarget => value !== null);
  const explicit = unique.map((reference) => reference.name).sort((a, b) => b.length - a.length);
  // Bare compound Roblox names are distinctive enough to link. Ordinary
  // names such as "Hand" require @ so common prose is left untouched.
  const bare = explicit.filter((name) => /[a-z0-9][A-Z]/.test(name));
  const alternatives = [
    explicit.length ? `@(?:${explicit.map(escapePattern).join("|")})` : "",
    bare.length ? `(?:${bare.map(escapePattern).join("|")})` : "",
  ].filter(Boolean);
  if (alternatives.length === 0) return (_tree: Root): void => {};
  const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_@])(${alternatives.join("|")})(?![\\p{L}\\p{N}_])`, "gu");

  return (tree: Root): void => {
    const visit = (node: MentionNode): void => {
      if (!node.children || node.type === "link" || node.type === "linkReference" || node.type === "code" || node.type === "inlineCode") return;
      node.children = node.children.flatMap((child) => {
        if (child.type !== "text" || !child.value) {
          visit(child);
          return [child];
        }
        const value = child.value;
        const parts: MentionNode[] = [];
        let end = 0;
        pattern.lastIndex = 0;
        for (const match of value.matchAll(pattern)) {
          const start = (match.index ?? 0) + match[1].length;
          const written = match[2];
          const name = written.startsWith("@") ? written.slice(1) : written;
          const target = byName.get(name);
          if (!target || start < end) continue;
          if (start > end) parts.push({ type: "text", value: value.slice(end, start) });
          parts.push({
            type: "link",
            url: studioReferenceHref(target.path),
            children: [{ type: "text", value: `@${target.name}` }],
          });
          end = start + written.length;
        }
        if (parts.length === 0) return [child];
        if (end < value.length) parts.push({ type: "text", value: value.slice(end) });
        return parts;
      });
    };
    visit(tree as unknown as MentionNode);
  };
}
