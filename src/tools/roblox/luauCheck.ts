import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Real Luau analysis on the host with luau-lsp. The
 * plugin's own syntax check relies on loadstring, which Studio plugins
 * usually cannot call. Without Roblox type definitions only syntax errors and
 * lints that do not depend on Roblox globals are reported.
 */
export interface LuauIssue { kind: string; line: number; message: string }

const KEPT_LINTS = new Set([
  "SyntaxError", "UnreachableCode", "DuplicateLocal", "DuplicateFunction", "DuplicateCondition",
  "UninitializedLocal", "LocalShadow", "SameLineStatement", "MisleadingAndOr", "ComparisonPrecedence",
  "FormatString", "TableLiteral", "IntegerParsing", "UnbalancedAssignment",
]);

let cachedBinary: string | null | undefined;

export function findLuauLsp(): string | null {
  if (cachedBinary !== undefined) return cachedBinary;
  const fromEnv = process.env.LUAU_LSP_PATH;
  if (fromEnv && existsSync(fromEnv)) return (cachedBinary = fromEnv);
  // aftman's shim refuses to run outside a project listing it, so prefer the
  // stored binary directly.
  const storage = join(homedir(), ".aftman", "tool-storage", "JohnnyMorganz", "luau-lsp");
  try {
    const versions = readdirSync(storage).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const version of versions) {
      for (const name of ["luau-lsp.exe", "luau-lsp"]) {
        const candidate = join(storage, version, name);
        if (existsSync(candidate)) return (cachedBinary = candidate);
      }
    }
  } catch { /* not installed through aftman */ }
  return (cachedBinary = null);
}

export function parseAnalyzeOutput(output: string): LuauIssue[] {
  const issues: LuauIssue[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /\((\d+),\d+\):\s*([A-Za-z]+):\s*(.+)$/.exec(line);
    if (!match || !KEPT_LINTS.has(match[2]!)) continue;
    issues.push({ kind: match[2] === "SyntaxError" ? "syntax" : `lint:${match[2]}`, line: Number(match[1]), message: match[3]!.trim() });
  }
  return issues;
}

/** Analyze Luau source; resolves to [] when luau-lsp is unavailable or slow. */
export function checkLuau(source: string, timeoutMs = 5_000): Promise<LuauIssue[]> {
  const binary = findLuauLsp();
  if (!binary) return Promise.resolve([]);
  const dir = mkdtempSync(join(tmpdir(), "wright-luau-"));
  const file = join(dir, "snippet.luau");
  writeFileSync(file, source);
  return new Promise((resolve) => {
    execFile(binary, ["analyze", "--platform=standard", file], { timeout: timeoutMs, windowsHide: true }, (_error, stdout, stderr) => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp cleanup */ }
      resolve(parseAnalyzeOutput(`${stdout}\n${stderr}`));
    });
  });
}
