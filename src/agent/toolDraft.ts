/**
 * UI-safe projections of incomplete tool-call JSON.
 *
 * Provider tool arguments are an append-only JSON stream. The desktop should
 * never render that transport format, but script source is itself the artifact
 * the user asked to watch being authored. This tolerant parser exposes only
 * the explicitly allowlisted create_script / patch_script fields and keeps all
 * other tool arguments private.
 */

export interface ScriptPatchDraft {
  id?: string;
  old: string;
  new: string;
  oldComplete?: boolean;
  newStarted?: boolean;
  newComplete?: boolean;
}

export interface ScriptToolDraft {
  kind: "script";
  operation: "create" | "patch" | "write";
  /** Monotonic snapshot version derived from the cumulative argument stream. */
  revision: number;
  /** True only when the projected artifact has finished arriving. */
  complete: boolean;
  parentPath?: string;
  name?: string;
  scriptType?: string;
  path?: string;
  source?: string;
  patches?: ScriptPatchDraft[];
}

type PartialJsonNode =
  | { kind: "string"; value: string; complete: boolean }
  | { kind: "array"; value: PartialJsonNode[]; complete: boolean }
  | { kind: "object"; value: Map<string, PartialJsonNode>; complete: boolean }
  | { kind: "primitive"; value: unknown; complete: boolean };

class PartialJsonParser {
  private index = 0;

  constructor(private readonly text: string) {}

  parse(): PartialJsonNode | undefined {
    this.skipWhitespace();
    return this.parseValue();
  }

  private parseValue(): PartialJsonNode | undefined {
    this.skipWhitespace();
    const char = this.text[this.index];
    if (char === '"') return this.parseString();
    if (char === "{") return this.parseObject();
    if (char === "[") return this.parseArray();
    if (char === undefined) return undefined;
    return this.parsePrimitive();
  }

  private parseString(): Extract<PartialJsonNode, { kind: "string" }> {
    this.index += 1;
    let value = "";
    while (this.index < this.text.length) {
      const char = this.text[this.index++]!;
      if (char === '"') return { kind: "string", value, complete: true };
      if (char !== "\\") {
        value += char;
        continue;
      }

      if (this.index >= this.text.length) break;
      const escaped = this.text[this.index++]!;
      if (escaped === "u") {
        const hex = this.text.slice(this.index, this.index + 4);
        if (hex.length < 4 || !/^[0-9a-fA-F]{4}$/u.test(hex)) break;
        value += String.fromCharCode(Number.parseInt(hex, 16));
        this.index += 4;
        continue;
      }
      const decoded: Record<string, string> = {
        '"': '"',
        "\\": "\\",
        "/": "/",
        b: "\b",
        f: "\f",
        n: "\n",
        r: "\r",
        t: "\t",
      };
      value += decoded[escaped] ?? escaped;
    }
    return { kind: "string", value, complete: false };
  }

  private parseObject(): Extract<PartialJsonNode, { kind: "object" }> {
    this.index += 1;
    const value = new Map<string, PartialJsonNode>();
    while (this.index < this.text.length) {
      this.skipWhitespace();
      if (this.text[this.index] === "}") {
        this.index += 1;
        return { kind: "object", value, complete: true };
      }
      if (this.text[this.index] !== '"') break;
      const key = this.parseString();
      if (!key.complete) break;
      this.skipWhitespace();
      if (this.text[this.index] !== ":") break;
      this.index += 1;
      const child = this.parseValue();
      if (!child) break;
      value.set(key.value, child);
      if (!child.complete) break;
      this.skipWhitespace();
      if (this.text[this.index] === ",") {
        this.index += 1;
        continue;
      }
      if (this.text[this.index] === "}") {
        this.index += 1;
        return { kind: "object", value, complete: true };
      }
      break;
    }
    return { kind: "object", value, complete: false };
  }

  private parseArray(): Extract<PartialJsonNode, { kind: "array" }> {
    this.index += 1;
    const value: PartialJsonNode[] = [];
    while (this.index < this.text.length) {
      this.skipWhitespace();
      if (this.text[this.index] === "]") {
        this.index += 1;
        return { kind: "array", value, complete: true };
      }
      const child = this.parseValue();
      if (!child) break;
      value.push(child);
      if (!child.complete) break;
      this.skipWhitespace();
      if (this.text[this.index] === ",") {
        this.index += 1;
        continue;
      }
      if (this.text[this.index] === "]") {
        this.index += 1;
        return { kind: "array", value, complete: true };
      }
      break;
    }
    return { kind: "array", value, complete: false };
  }

  private parsePrimitive(): Extract<PartialJsonNode, { kind: "primitive" }> {
    const start = this.index;
    while (this.index < this.text.length && !/[\s,\]}]/u.test(this.text[this.index]!)) {
      this.index += 1;
    }
    const token = this.text.slice(start, this.index);
    const terminated = this.index < this.text.length;
    try {
      return { kind: "primitive", value: JSON.parse(token), complete: terminated };
    } catch {
      return { kind: "primitive", value: undefined, complete: false };
    }
  }

  private skipWhitespace(): void {
    while (/\s/u.test(this.text[this.index] ?? "")) this.index += 1;
  }
}

function objectNode(node: PartialJsonNode | undefined): Map<string, PartialJsonNode> | undefined {
  return node?.kind === "object" ? node.value : undefined;
}

function completedString(node: PartialJsonNode | undefined): string | undefined {
  return node?.kind === "string" && node.complete ? node.value : undefined;
}

function streamedString(node: PartialJsonNode | undefined): string | undefined {
  return node?.kind === "string" ? node.value : undefined;
}

/** Project only script artifacts that have a dedicated live Change card. */
export function projectScriptToolDraft(
  toolName: string,
  argumentsText: string,
): ScriptToolDraft | undefined {
  if (toolName !== "create_script" && toolName !== "patch_script" && toolName !== "write_script") {
    return undefined;
  }
  const parsed = new PartialJsonParser(argumentsText).parse();
  const root = objectNode(parsed);
  const revision = argumentsText.length;
  if (!root) return {
    kind: "script",
    operation: toolName === "create_script" ? "create" : toolName === "patch_script" ? "patch" : "write",
    revision,
    complete: false,
  };

  if (toolName === "create_script") {
    return {
      kind: "script",
      operation: "create",
      revision,
      complete: root.get("source")?.complete === true,
      parentPath: completedString(root.get("parentPath")),
      name: completedString(root.get("name")),
      scriptType: completedString(root.get("scriptType")),
      source: streamedString(root.get("source")),
    };
  }

  if (toolName === "write_script") {
    return {
      kind: "script",
      operation: "write",
      revision,
      complete: root.get("source")?.complete === true,
      path: completedString(root.get("path")),
      source: streamedString(root.get("source")),
    };
  }

  const patchesNode = root.get("patches");
  const singleOld = root.get("old");
  const singleNew = root.get("new");
  const singlePatches: ScriptPatchDraft[] | undefined = singleOld || singleNew
    ? [{
      id: "0",
      old: streamedString(singleOld) ?? "",
      new: streamedString(singleNew) ?? "",
      oldComplete: singleOld?.complete === true,
      newStarted: singleNew !== undefined,
      newComplete: singleNew?.complete === true,
    }]
    : undefined;
  const patches = singlePatches ?? (patchesNode?.kind === "array"
    ? patchesNode.value.flatMap((node, index): ScriptPatchDraft[] => {
      const patch = objectNode(node);
      if (!patch) return [];
      const oldNode = patch.get("old");
      const newNode = patch.get("new");
      const old = streamedString(oldNode);
      const replacement = streamedString(newNode);
      if (old === undefined && replacement === undefined) return [];
      return [{ id: String(index), old: old ?? "", new: replacement ?? "", oldComplete: oldNode?.complete === true, newStarted: newNode !== undefined, newComplete: newNode?.complete === true }];
    })
    : undefined);
  return {
    kind: "script",
    operation: "patch",
    revision,
    complete: singlePatches ? singleNew?.complete === true : patchesNode?.complete === true,
    path: completedString(root.get("path")),
    patches,
  };
}
