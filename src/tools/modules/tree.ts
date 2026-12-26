/**
 * Turns a Luau package's files into the instance tree Studio needs, by
 * Rojo's rules: `Name.lua(u)` is a ModuleScript, `.server` a Script,
 * `.client` a LocalScript, a folder with an `init` file becomes that script
 * with the folder's other files as children, and any other folder a Folder.
 */
import { isExcludedPath, isSourcePath, isUnsupportedInstanceFile } from "./sourceFiles.mjs";

export type ModuleClass = "Folder" | "ModuleScript" | "Script" | "LocalScript";
export interface ModuleNode { name: string; className: ModuleClass; source?: string; children: ModuleNode[] }
export interface SourceFile { path: string; text: string }

const SCRIPT_FILE = /^(.+?)(?:\.(server|client))?\.luau?$/i;

function classify(file: string): { name: string; className: ModuleClass } | null {
  const match = SCRIPT_FILE.exec(file);
  if (!match) return null;
  const kind = match[2]?.toLowerCase();
  return { name: match[1]!, className: kind === "server" ? "Script" : kind === "client" ? "LocalScript" : "ModuleScript" };
}

/** The files of a folder that belong in the game: Luau sources, without tests and tooling. */
export function moduleFiles(paths: readonly string[]): { files: string[]; unsupported: string[] } {
  const kept = paths.filter((path) => !isExcludedPath(path));
  return { files: kept.filter(isSourcePath).sort(), unsupported: kept.filter(isUnsupportedInstanceFile) };
}

/**
 * Build the tree for a module. `single` means the module is one file, so the
 * root is that script; otherwise the paths are relative to the module's folder.
 */
export function buildModuleTree(rootName: string, files: readonly SourceFile[], single: boolean): ModuleNode {
  if (!files.length) throw new Error("The module has no Luau files.");
  if (single) {
    const kind = classify(files[0]!.path.split("/").at(-1)!);
    if (!kind) throw new Error(`${files[0]!.path} is not a Luau file.`);
    return { name: rootName, className: kind.className, source: files[0]!.text, children: [] };
  }
  interface Dir { dirs: Map<string, Dir>; files: Map<string, string> }
  const top: Dir = { dirs: new Map(), files: new Map() };
  for (const file of files) {
    const parts = file.path.split("/");
    let dir = top;
    for (const part of parts.slice(0, -1)) {
      if (!dir.dirs.has(part)) dir.dirs.set(part, { dirs: new Map(), files: new Map() });
      dir = dir.dirs.get(part)!;
    }
    dir.files.set(parts.at(-1)!, file.text);
  }
  const toNode = (name: string, dir: Dir): ModuleNode => {
    const children: ModuleNode[] = [];
    let self: ModuleNode = { name, className: "Folder", children };
    for (const [file, text] of dir.files) {
      const kind = classify(file);
      if (!kind) continue;
      if (kind.name.toLowerCase() === "init") {
        if (self.className !== "Folder") throw new Error(`${name} has more than one init file.`);
        self = { name, className: kind.className, source: text, children };
        continue;
      }
      children.push({ name: kind.name, className: kind.className, source: text, children: [] });
    }
    for (const [childName, child] of dir.dirs) children.push(toNode(childName, child));
    const seen = new Set<string>();
    for (const child of children) {
      if (seen.has(child.name)) throw new Error(`${name} has two children named ${child.name} (a file and a folder).`);
      seen.add(child.name);
    }
    children.sort((a, b) => a.name.localeCompare(b.name));
    return self;
  };
  return toNode(rootName, top);
}

export function countScripts(node: ModuleNode): number {
  return (node.className === "Folder" ? 0 : 1) + node.children.reduce((sum, child) => sum + countScripts(child), 0);
}
