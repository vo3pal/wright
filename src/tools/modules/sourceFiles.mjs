// Which files of a Luau package become instances in Studio. Shared by the
// catalog script (Node, no TypeScript) and the installer, so both agree.

/** Luau source files, mapped by Rojo's naming rules. */
export function isSourcePath(path) {
  return /\.luau?$/i.test(path);
}

/** Tests, stories, benchmarks and tooling that are not part of the module. */
export function isExcludedPath(path) {
  const parts = path.split("/");
  const file = parts.at(-1) ?? "";
  if (parts.slice(0, -1).some((dir) => /^(?:__tests__|tests?|specs?|benchmarks?|examples?|docs|\.lune|\.vscode|\.github|\.moonwave|node_modules)$/i.test(dir))) return true;
  return /\.(?:spec|test|story|stories|bench)\.luau?$/i.test(file) || /^(?:jest\.config|\.luaurc)\b/i.test(file);
}

/** Files that describe instances Wright cannot rebuild from text. */
export function isUnsupportedInstanceFile(path) {
  return /\.(?:rbxm|rbxmx|model\.json)$/i.test(path);
}
