/**
 * Claude Code as a model provider: Wright runs the Claude Code program the
 * user installed and signed in to, so a Claude subscription can drive Studio.
 *
 * Wright never reads, stores or forwards Claude's credentials. Claude Code
 * keeps them and talks to Anthropic itself. Wright only starts the program
 * with its built-in tools switched off, a settings-free configuration, and
 * one MCP server: Wright's own tool server for that run.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { ReasoningEffort } from "../../agent/types.js";

/** A program and the arguments that always precede Wright's own. */
export interface CliCommand {
  program: string;
  args: string[];
}

export type CliInstallMethod = "native" | "npm" | "winget" | "scoop" | "other";

export interface CliUpdateResult {
  ok: boolean;
  previousVersion?: string;
  version?: string;
  message: string;
  manualCommand: string;
}

export const CLAUDE_TOOL_SERVER = "wright";
export const CLAUDE_TOOL_PREFIX = `mcp__${CLAUDE_TOOL_SERVER}__`;
/** The version these flags and stream shapes were checked against. */
export const CLAUDE_TESTED_VERSION = "2.1.259";
export const CLAUDE_MINIMUM_VERSION = "2.0.0";
const CLAUDE_LATEST_URL = "https://downloads.claude.ai/claude-code-releases/latest";
const LATEST_CACHE_TTL_MS = 15 * 60_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, "");
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function cleanPathEntry(raw: string): string {
  return raw.trim().replace(/^"+|"+$/g, "").trim();
}

/**
 * Read live PATH directories on Windows, including User/System registry PATH when
 * called with the real `process.env`. Installing a CLI in PowerShell while Wright
 * is already open updates the registry without mutating Wright's inherited PATH.
 */
export function pathSearchDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const dirs: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = cleanPathEntry(raw);
    if (!cleaned) return;
    const key = platform === "win32" ? cleaned.toLowerCase().replace(/[\\/]+$/, "") : cleaned;
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(cleaned);
  };
  for (const piece of (env.PATH ?? env.Path ?? "").split(delimiter)) add(piece);
  if (platform !== "win32" || env !== process.env) return dirs;
  const expand = (raw: string) =>
    raw.replace(/%([^%]+)%/g, (_, key: string) => {
      const hit = Object.entries(env).find(([k]) => k.toLowerCase() === key.toLowerCase());
      return hit?.[1] ?? `%${key}%`;
    });
  for (const key of [
    "HKCU\\Environment",
    "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
  ]) {
    try {
      const out = execFileSync("reg.exe", ["query", key, "/v", "Path"], {
        encoding: "utf8",
        timeout: 1_500,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const match = /REG_(?:EXPAND_)?SZ\s+(.+)/i.exec(out);
      if (!match?.[1]) continue;
      for (const piece of expand(match[1].trim()).split(";")) add(piece);
    } catch { /* registry key absent or unavailable */ }
  }
  return dirs;
}

export function detectClaudeInstallMethod(programPath: string): CliInstallMethod {
  const normalized = programPath.replaceAll("\\", "/").toLowerCase();
  if (normalized.includes("/node_modules/@anthropic-ai/claude-code/")) return "npm";
  if (normalized.includes("/microsoft/winget/")) return "winget";
  if (normalized.includes("/scoop/")) return "scoop";
  if (normalized.includes("/.local/bin/") || normalized.includes("/.claude/local/") || normalized.includes("/programs/claude-code/")) return "native";
  return "other";
}

export function claudeUpdateCommand(method: CliInstallMethod): string {
  switch (method) {
    case "npm": return "npm install -g @anthropic-ai/claude-code@latest";
    case "winget": return "winget upgrade Anthropic.ClaudeCode";
    case "scoop": return "scoop update claude-code";
    default: return "claude update";
  }
}

/**
 * Find the Claude Code executable. On Windows the npm install leaves a `.cmd`
 * shim on PATH; the shim is never run (that would need a shell). The native
 * program it points at is used directly instead.
 */
export function findClaudeCode(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): CliCommand | null {
  const windows = platform === "win32";
  const home = env.USERPROFILE ?? env.HOME ?? "";
  const packaged = (root: string) => join(root, "node_modules", "@anthropic-ai", "claude-code", "bin", windows ? "claude.exe" : "claude");
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    const key = windows ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };
  for (const dir of pathSearchDirs(env, platform)) {
    if (windows) {
      add(join(dir, "claude.exe"));
      if (existsSync(join(dir, "claude.cmd"))) add(packaged(dir));
    } else {
      add(join(dir, "claude"));
    }
  }
  if (home) {
    add(join(home, ".local", "bin", windows ? "claude.exe" : "claude"));
    add(join(home, ".claude", "local", windows ? "claude.exe" : "claude"));
    if (windows) {
      add(join(home, ".claude", "local", "node_modules", ".bin", "claude.exe"));
      add(join(home, ".bun", "bin", "claude.exe"));
      add(join(home, "scoop", "shims", "claude.exe"));
      add(join(home, "scoop", "apps", "claude-code", "current", "claude.exe"));
    }
  }
  if (windows) {
    if (env.APPDATA) add(packaged(join(env.APPDATA, "npm")));
    if (env.NVM_SYMLINK) {
      add(join(env.NVM_SYMLINK, "claude.exe"));
      add(packaged(env.NVM_SYMLINK));
    }
    if (env.PNPM_HOME) add(join(env.PNPM_HOME, "claude.exe"));
    if (env.BUN_INSTALL) add(join(env.BUN_INSTALL, "bin", "claude.exe"));
    if (env.LOCALAPPDATA) {
      add(join(env.LOCALAPPDATA, "Programs", "claude-code", "claude.exe"));
      add(join(env.LOCALAPPDATA, "pnpm", "claude.exe"));
      add(join(env.LOCALAPPDATA, "Volta", "bin", "claude.exe"));
      add(join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "claude.exe"));
      const wingetPackages = join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Packages");
      try {
        for (const entry of readdirSync(wingetPackages)) {
          if (/^Anthropic\.ClaudeCode/i.test(entry)) add(join(wingetPackages, entry, "claude.exe"));
        }
      } catch { /* WinGet packages dir absent */ }
    }
  } else {
    add("/usr/local/bin/claude");
    add("/opt/homebrew/bin/claude");
  }
  const found = candidates.find(isFile);
  return found ? { program: found, args: [] } : null;
}

/** Variables Claude Code needs to start, find the user's profile and reach the network. */
const ENV_ALLOWED = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES",
  "PROGRAMFILES(X86)", "COMMONPROGRAMFILES", "USERNAME", "USERDOMAIN", "COMPUTERNAME", "USER", "LOGNAME",
  "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "SHELL",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  // The user's own choices about where Claude Code keeps its state and how it signs in to their subscription.
  "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN",
]);

/**
 * The environment a Claude Code child gets: an allow-list, not the host's own.
 * That keeps API keys, base-URL overrides and model overrides (ANTHROPIC_*,
 * Bedrock and Vertex switches) from redirecting a subscription run to another
 * endpoint, and keeps every other secret in the host's environment out.
 */
export function cliEnvironment(base: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && ENV_ALLOWED.has(name.toUpperCase())) env[name] = value;
  }
  return { ...env, ...extra };
}

/** Settings for a run: nothing of the user's Claude Code setup may leak in, and no call may time out on an approval. */
export const CLAUDE_RUN_ENV: Record<string, string> = {
  // A tool call can wait on the user's approval for as long as they take.
  MCP_TOOL_TIMEOUT: "86400000",
  CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
  CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0",
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  // No memory files, sub-agents or self-updates inside a Wright run.
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
  MAX_MCP_OUTPUT_TOKENS: "50000",
  // Every Wright tool is declared up front. Tool search would hold MCP tools back behind a search tool, and the run has no built-in tools.
  ENABLE_TOOL_SEARCH: "false",
};

export interface CliRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

/** Run the program to completion with bounded output. No shell is involved. */
export function runCli(
  command: CliCommand,
  args: string[],
  options: { input?: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string>; cwd?: string } = {},
): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error("Cancelled."));
      return;
    }
    const child = spawn(command.program, [...command.args, ...args], {
      cwd: options.cwd,
      env: options.env ?? cliEnvironment(),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let exitCode: number | null = null;
    let forceTimer: NodeJS.Timeout | null = null;
    const collect = (current: string, chunk: Buffer) => current.length < MAX_OUTPUT_BYTES ? current + chunk.toString("utf8") : current;
    child.stdout.on("data", (chunk: Buffer) => { stdout = collect(stdout, chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr = collect(stderr, chunk); });

    const cleanup = () => {
      clearTimeout(timer);
      if (forceTimer) { clearTimeout(forceTimer); forceTimer = null; }
      options.signal?.removeEventListener("abort", abort);
    };
    const settle = (code: number | null, error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve({ code, stdout, stderr, timedOut });
    };
    const forceClose = (code: number | null) => {
      if (settled || forceTimer) return;
      forceTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
        try { child.stdout.destroy(); } catch { /* ignore */ }
        try { child.stderr.destroy(); } catch { /* ignore */ }
        try { child.stdin.destroy(); } catch { /* ignore */ }
        settle(code);
      }, 500);
      forceTimer.unref?.();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* already gone */ }
      // On Windows a grandchild can inherit stdout/stderr handles and delay `close` forever.
      forceClose(null);
    }, options.timeoutMs ?? 20_000);
    timer.unref?.();
    const abort = () => {
      try { child.kill(); } catch { /* already gone */ }
      forceClose(null);
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    child.once("error", (error) => settle(null, error));
    child.once("exit", (code) => {
      exitCode = code;
      // Give pipes a brief moment to flush; if a detached grandchild holds them open, settle anyway.
      forceClose(code);
    });
    child.once("close", (code) => settle(code ?? exitCode));
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
  });
}

export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] || 0) - (right[index] || 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

let claudeLatestCache: { version: string; at: number } | null = null;

export function clearClaudeVersionCache(): void {
  claudeLatestCache = null;
}

/** Ask Anthropic's release pointer for the newest Claude Code version. Never throws or blocks status checks. */
export async function fetchLatestClaudeVersion(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<string | undefined> {
  if (!options.force && claudeLatestCache && Date.now() - claudeLatestCache.at < LATEST_CACHE_TTL_MS) {
    return claudeLatestCache.version;
  }
  try {
    const timeout = AbortSignal.timeout(3_500);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await fetch(CLAUDE_LATEST_URL, { signal, headers: { Accept: "text/plain" } });
    if (!response.ok) return undefined;
    const version = /(\d+\.\d+\.\d+)/.exec((await response.text()).trim())?.[1];
    if (version) claudeLatestCache = { version, at: Date.now() };
    return version;
  } catch {
    return undefined;
  }
}

export interface ClaudeCodeStatus {
  installed: boolean;
  /** Where the program was found. Shown in Settings. */
  path?: string;
  version?: string;
  /** Newest published Claude Code version, when reachable. */
  latestVersion?: string;
  /** A newer published version is available to install. */
  updateAvailable?: boolean;
  /** Below the minimum version Wright requires; must update before use. */
  tooOld?: boolean;
  /** Older than the version Wright was checked against; runs may still work. */
  outdated?: boolean;
  installMethod?: CliInstallMethod;
  updateCommand?: string;
  loggedIn: boolean;
  /** How Claude Code is signed in: "claude.ai" for a subscription. */
  authMethod?: string;
  email?: string;
  /** Subscription name as Claude Code reports it, e.g. "max". */
  plan?: string;
  /** Why it cannot be used, in plain language. */
  problem?: string;
}

const CLAUDE_STATUS_ENV: Record<string, string> = {
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
};

/**
 * Installed, version, and whether the user is signed in. The check ignores the
 * user's Claude Code settings files on purpose: a key or endpoint set there is
 * not a subscription sign-in, and Wright's runs ignore those files too.
 */
export async function claudeCodeStatus(
  command: CliCommand | null,
  optionsOrSignal?: AbortSignal | { signal?: AbortSignal; checkLatest?: boolean; forceLatest?: boolean },
): Promise<ClaudeCodeStatus> {
  if (!command) return { installed: false, loggedIn: false, problem: "Claude Code is not installed on this computer." };
  const opts = optionsOrSignal instanceof AbortSignal ? { signal: optionsOrSignal } : (optionsOrSignal ?? {});
  const checkLatest = opts.checkLatest ?? command.args.length === 0;
  const installMethod = detectClaudeInstallMethod(command.program);
  const updateCommand = claudeUpdateCommand(installMethod);
  const status: ClaudeCodeStatus = { installed: true, path: command.program, installMethod, updateCommand, loggedIn: false };
  const env = cliEnvironment(process.env, CLAUDE_STATUS_ENV);
  const latestPromise = checkLatest ? fetchLatestClaudeVersion({ force: opts.forceLatest, signal: opts.signal }) : Promise.resolve(undefined);
  try {
    const version = await runCli(command, ["--version"], { timeoutMs: 10_000, signal: opts.signal, env });
    if (version.timedOut) {
      return { ...status, problem: "Claude Code took too long to respond. Try checking again or updating it." };
    }
    status.version = /(\d+\.\d+\.\d+)/.exec(`${version.stdout} ${version.stderr}`)?.[1];
    if (!status.version) return { ...status, installed: false, problem: "The program found does not answer like Claude Code." };
    const latestVersion = await latestPromise;
    if (latestVersion) {
      status.latestVersion = latestVersion;
      status.updateAvailable = compareVersions(status.version, latestVersion) < 0;
    }
    if (compareVersions(status.version, CLAUDE_MINIMUM_VERSION) < 0) {
      return { ...status, tooOld: true, outdated: true, problem: `Claude Code ${status.version} is too old. Update it with "${updateCommand}".` };
    }
    status.outdated = compareVersions(status.version, CLAUDE_TESTED_VERSION) < 0;
    const auth = await runCli(command, ["--setting-sources", "", "auth", "status", "--json"], { timeoutMs: 15_000, signal: opts.signal, env });
    if (auth.timedOut) {
      return { ...status, problem: "Claude Code did not finish checking sign-in status in time." };
    }
    const brace = auth.stdout.indexOf("{");
    if (brace < 0) {
      const detail = stripAnsi((auth.stderr || auth.stdout).trim()).slice(0, 220);
      return { ...status, problem: detail ? `Claude Code could not check sign-in status: ${detail}` : "Claude Code did not report its sign-in status." };
    }
    const parsed = JSON.parse(auth.stdout.slice(brace)) as Record<string, unknown>;
    const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : undefined;
    status.loggedIn = parsed.loggedIn === true;
    status.authMethod = text(parsed.authMethod);
    status.email = text(parsed.email);
    status.plan = text(parsed.subscriptionType);
    if (!status.loggedIn) status.problem = "Claude Code is not signed in.";
    return status;
  } catch (error) {
    return { ...status, problem: `Claude Code could not be checked: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) };
  }
}

function findNpmCli(programPath: string): { node: string; npmCli: string } | null {
  const normalized = programPath.replaceAll("\\", "/");
  const idx = normalized.toLowerCase().indexOf("/node_modules/@anthropic-ai/claude-code/");
  if (idx < 0) return null;
  const root = programPath.slice(0, idx);
  const npmCandidates = [
    join(root, "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const npmCli = npmCandidates.find(isFile);
  if (!npmCli) return null;
  const siblingNode = join(root, process.platform === "win32" ? "node.exe" : "node");
  return { node: isFile(siblingNode) ? siblingNode : process.execPath, npmCli };
}

function findWinget(env: NodeJS.ProcessEnv = process.env): string | null {
  if (process.platform !== "win32") return null;
  const candidates = [
    ...pathSearchDirs(env, "win32").map((dir) => join(dir, "winget.exe")),
    ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "winget.exe")] : []),
  ];
  return candidates.find(isFile) ?? null;
}

/** Update Claude Code using the method that matches how it was installed. No shell window is opened. */
export async function updateClaudeCode(command: CliCommand, options: { signal?: AbortSignal; env?: Record<string, string> } = {}): Promise<CliUpdateResult> {
  const installMethod = detectClaudeInstallMethod(command.program);
  const manualCommand = claudeUpdateCommand(installMethod);
  const env = options.env ?? cliEnvironment();
  const statusEnv = { ...env, ...CLAUDE_STATUS_ENV };
  let previousVersion: string | undefined;
  try {
    const before = await runCli(command, ["--version"], { timeoutMs: 10_000, signal: options.signal, env: statusEnv });
    previousVersion = /(\d+\.\d+\.\d+)/.exec(`${before.stdout} ${before.stderr}`)?.[1];
  } catch { /* ignore */ }

  let updateCmd: CliCommand = command;
  let updateArgs: string[] = ["update"];
  if (command.args.length === 0) {
    if (installMethod === "npm") {
      const npm = findNpmCli(command.program);
      if (npm) {
        updateCmd = { program: npm.node, args: [npm.npmCli] };
        updateArgs = ["install", "-g", "@anthropic-ai/claude-code@latest", "--no-fund", "--no-audit"];
      }
    } else if (installMethod === "winget") {
      const winget = findWinget();
      if (winget) {
        updateCmd = { program: winget, args: [] };
        updateArgs = ["upgrade", "--id", "Anthropic.ClaudeCode", "--silent", "--accept-source-agreements", "--accept-package-agreements"];
      }
    }
  }

  const result = await runCli(updateCmd, updateArgs, { timeoutMs: 120_000, signal: options.signal, env });
  clearClaudeVersionCache();
  const output = stripAnsi(`${result.stdout}\n${result.stderr}`).trim();
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  if (result.timedOut) {
    return { ok: false, previousVersion, message: `Claude Code update timed out. You can update manually in PowerShell with "${manualCommand}".`, manualCommand };
  }
  if (result.code !== 0) {
    const detail = lines.slice(-2).join(" ").slice(0, 240);
    return {
      ok: false,
      previousVersion,
      message: detail ? `Couldn’t update Claude Code: ${detail}` : `Claude Code update failed (exit code ${result.code ?? "unknown"}). Run "${manualCommand}" in PowerShell.`,
      manualCommand,
    };
  }

  const nextCommand = command.args.length === 0 ? (findClaudeCode() ?? command) : command;
  let version = previousVersion;
  try {
    const after = await runCli(nextCommand, ["--version"], { timeoutMs: 10_000, signal: options.signal, env: statusEnv });
    version = /(\d+\.\d+\.\d+)/.exec(`${after.stdout} ${after.stderr}`)?.[1] ?? version;
  } catch { /* keep previous */ }

  const upgraded = previousVersion && version && compareVersions(version, previousVersion) > 0;
  const message = upgraded
    ? `Updated Claude Code from v${previousVersion} to v${version}.`
    : version
      ? `Claude Code is up to date (v${version}).`
      : "Claude Code update finished.";
  return { ok: true, previousVersion, version, message, manualCommand };
}

export interface ClaudeModel {
  /** What `--model` takes: "default", "sonnet", "opus[1m]". */
  value: string;
  resolvedModel?: string;
  displayName: string;
  description?: string;
  efforts: ReasoningEffort[];
  fastMode?: boolean;
  fastModeUnavailable?: string;
}

function fastModeProblem(state: unknown, reason: unknown): string | undefined {
  if (state === "cooldown") return "Fast is cooling down. Refresh models later.";
  switch (reason) {
    case "free": return "Fast requires a paid Claude plan and usage credits.";
    case "extra_usage_disabled": return "Turn on usage credits in Claude to use Fast.";
    case "preference": return "Your organization disabled Fast.";
    case "model_not_allowed": return "Claude Code does not allow Fast for this model.";
    case "pending": return "Claude is still checking Fast availability. Refresh models to retry.";
    case "disabled_by_env": case "not_first_party": return "Fast is unavailable in this Claude Code session.";
    case "network_error": case "unknown": return "Claude could not verify Fast. Refresh models to retry.";
  }
}

const CLAUDE_EFFORTS = new Set<ReasoningEffort>(["low", "medium", "high", "xhigh", "max"]);

type ClaudeSelection = { model: string; effort?: ReasoningEffort; fastMode?: boolean };

export function claudeSwitchRequests(from: ClaudeSelection, to: ClaudeSelection): Array<Record<string, unknown>> {
  return [
    ...(from.fastMode && !to.fastMode ? [{ subtype: "apply_flag_settings", settings: { fastMode: false } }] : []),
    ...(to.model !== from.model ? [{ subtype: "set_model", model: to.model }] : []),
    ...(to.effort && to.effort !== from.effort && CLAUDE_EFFORTS.has(to.effort) ? [{ subtype: "apply_flag_settings", settings: { effortLevel: to.effort } }] : []),
    ...(to.fastMode && !from.fastMode ? [{ subtype: "apply_flag_settings", settings: { fastMode: true } }] : []),
  ];
}

/**
 * The models this sign-in may use, asked of Claude Code itself over its
 * control channel. No model request is made.
 */
export async function claudeCodeModels(command: CliCommand, signal?: AbortSignal): Promise<ClaudeModel[]> {
  const result = await runCli(command, [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
    "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence",
  ], {
    input: `${JSON.stringify({ type: "control_request", request_id: "wright-models", request: { subtype: "initialize" } })}\n`,
    timeoutMs: 30_000,
    signal,
    env: cliEnvironment(process.env, CLAUDE_RUN_ENV),
  });
  for (const line of result.stdout.split("\n")) {
    if (!line.includes("control_response")) continue;
    try {
      const message = JSON.parse(line) as { response?: { response?: Record<string, unknown> } };
      const init = message.response?.response;
      if (!init || !Array.isArray(init.models)) continue;
      const models = init.models;
      return models.flatMap((entry): ClaudeModel[] => {
        const model = entry as Record<string, unknown>;
        if (typeof model.value !== "string" || !model.value || model.value.length > 100) return [];
        const efforts = Array.isArray(model.supportedEffortLevels)
          ? model.supportedEffortLevels.filter((effort): effort is ReasoningEffort => CLAUDE_EFFORTS.has(effort as ReasoningEffort)) : [];
        const fastMode = model.supportsFastMode === true;
        return [{
          value: model.value,
          resolvedModel: typeof model.resolvedModel === "string" ? model.resolvedModel : undefined,
          displayName: typeof model.displayName === "string" ? model.displayName.slice(0, 80) : model.value,
          description: typeof model.description === "string" ? model.description.slice(0, 240) : undefined,
          efforts,
          fastMode,
          fastModeUnavailable: fastMode ? fastModeProblem(init.fast_mode_state, init.fast_mode_disabled_reason) : undefined,
        }];
      });
    } catch {
      // Not the line we want.
    }
  }
  throw new Error("Claude Code did not list its models.");
}

/**
 * Start Claude Code's own sign-in in a console window the user can see. It
 * opens the browser and, where needed, asks for a code there; Wright takes no
 * part in the exchange. The returned child ends when the user finishes.
 */
export function claudeCodeLogin(command: CliCommand): ChildProcess {
  return spawn(command.program, [...command.args, "--setting-sources", "", "auth", "login", "--claudeai"], {
    env: cliEnvironment(),
    // Detached gives the child its own console on Windows, which the sign-in needs for its prompts.
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
}

export async function claudeCodeLogout(command: CliCommand): Promise<void> {
  const result = await runCli(command, ["--setting-sources", "", "auth", "logout"], { timeoutMs: 20_000 });
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Claude Code could not sign out.").trim().slice(0, 300));
}

export interface ClaudeRunPlan extends ClaudeSelection {
  systemPromptFile: string;
  mcpConfigFile: string;
  /** Continue this Claude Code session, or start one under `sessionId`. */
  resume?: string;
  sessionId?: string;
}

/** Arguments for one run. Every one narrows what Claude Code may do or load. */
export function claudeRunArgs(plan: ClaudeRunPlan): string[] {
  return [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    "--model", plan.model,
    ...(plan.fastMode ? ["--settings", JSON.stringify({ fastMode: true })] : []),
    ...(plan.effort && CLAUDE_EFFORTS.has(plan.effort) ? ["--effort", plan.effort] : []),
    // No built-in tools: no shell, no file access, no web. Only Wright's tool server.
    "--tools", "",
    "--mcp-config", plan.mcpConfigFile, "--strict-mcp-config",
    "--allowedTools", `mcp__${CLAUDE_TOOL_SERVER}`,
    // Nothing may ask on a terminal nobody sees; what is not allowed above is refused.
    "--permission-prompts", "none",
    // The user's settings, hooks, plugins, skills and commands do not apply to a Wright run.
    "--setting-sources", "",
    "--disable-slash-commands",
    "--system-prompt-file", plan.systemPromptFile,
    ...(plan.resume ? ["--resume", plan.resume] : plan.sessionId ? ["--session-id", plan.sessionId] : []),
  ];
}

/** Arguments for a tool-free, ephemeral one-shot prompt (e.g. chat title generation). */
export function claudeTextArgs(plan: { model?: string; effort?: ReasoningEffort; system?: string }): string[] {
  return [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    ...(plan.model ? ["--model", plan.model] : []),
    ...(plan.effort && CLAUDE_EFFORTS.has(plan.effort) ? ["--effort", plan.effort] : []),
    "--tools", "",
    "--strict-mcp-config",
    "--permission-prompts", "none",
    "--setting-sources", "",
    "--disable-slash-commands",
    "--no-session-persistence",
    ...(plan.system ? ["--system-prompt", plan.system] : []),
  ];
}

/**
 * One tool-free, non-persisted prompt through Claude Code (e.g. chat title
 * generation). Leaves no session or temp files behind.
 */
export function claudeCodePrompt(
  command: CliCommand,
  options: { model?: string; effort?: ReasoningEffort; system?: string; prompt: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string> },
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) { reject(new Error("Cancelled.")); return; }
    const child = spawn(command.program, [...command.args, ...claudeTextArgs(options)], {
      env: options.env ?? cliEnvironment(process.env, CLAUDE_RUN_ENV),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let streamed = "";
    let finalResult: string | null = null;
    let failed: string | null = null;
    let settled = false;
    const finish = (error: Error | null, text = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      lines.close();
      if (error) reject(error);
      else resolve(text);
    };
    const abort = () => { child.kill(); finish(new Error("Cancelled.")); };
    const timer = setTimeout(() => { child.kill(); finish(new Error("Claude Code did not answer in time.")); }, options.timeoutMs ?? 45_000);
    timer.unref?.();
    options.signal?.addEventListener("abort", abort, { once: true });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      for (const event of translateClaudeLine(line)) {
        if (event.type === "text_delta") streamed += event.text;
        else if (event.type === "result") {
          if (event.ok) finalResult = event.text.trim();
          else failed = event.text.trim() || "Claude Code returned an error.";
          child.stdin.end();
        }
      }
    });
    child.stderr.resume();
    child.once("error", (error) => finish(error));
    child.once("close", (code) => {
      if (failed) finish(new Error(failed));
      else if (finalResult !== null) finish(null, finalResult);
      else if (code === 0 && streamed.trim()) finish(null, streamed.trim());
      else finish(new Error(`Claude Code ended without a response${code === null ? "" : ` (exit code ${code})`}.`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: options.prompt }] } })}\n`);
  });
}

/** The file Claude Code reads to find Wright's tool server. It holds the run's token: delete it after the run. */
export function claudeMcpConfig(url: string, token: string): string {
  return JSON.stringify({
    mcpServers: {
      [CLAUDE_TOOL_SERVER]: { type: "http", url, headers: { Authorization: `Bearer ${token}` }, timeout: 86_400_000 },
    },
  });
}

// ─── Stream translation ───────────────────────────────────────────────────────

export interface CliUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
}

export type CliContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

/** What a CLI's output means, free of that CLI's own format. */
export type CliEvent =
  | { type: "session"; sessionId: string; model: string; tools: string[]; toolServerConnected: boolean }
  | { type: "message_start" }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_start"; index: number; id: string; name: string }
  | { type: "tool_arguments_delta"; index: number; json: string }
  | { type: "block_stop"; index: number }
  /** `countsContext: false` when the usage is not one model call's (Antigravity reports a whole prompt). */
  | { type: "message_end"; usage: CliUsage; stopReason: string | null; countsContext?: boolean }
  /** How much of the context window the conversation uses, as the CLI measures it. */
  | { type: "context"; used: number; size: number }
  /** A complete assistant message, for the chat's saved history. */
  | { type: "assistant"; content: CliContentBlock[] }
  | { type: "result"; ok: boolean; text: string; errorStatus: number | null; reason: string; turns: number; usage: CliUsage; contextWindow: number | null; model: string | null; fastModeProblem?: string }
  /** The subscription's limits as Claude Code last saw them; the raw `rate_limit_info`. */
  | { type: "rate_limit"; info: Record<string, unknown> };

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function usageOf(raw: unknown): CliUsage {
  const usage = (raw ?? {}) as Record<string, unknown>;
  const details = (usage.output_tokens_details ?? {}) as Record<string, unknown>;
  return {
    inputTokens: number(usage.input_tokens),
    outputTokens: number(usage.output_tokens),
    cacheReadTokens: number(usage.cache_read_input_tokens),
    cacheWriteTokens: number(usage.cache_creation_input_tokens),
    reasoningTokens: number(details.thinking_tokens),
  };
}

/** Strip the MCP prefix Claude Code adds to Wright's tool names. */
export function wrightToolName(name: string): string {
  return name.startsWith(CLAUDE_TOOL_PREFIX) ? name.slice(CLAUDE_TOOL_PREFIX.length) : name;
}

/**
 * Translate one line of Claude Code's `stream-json` output. Unknown lines and
 * anything from a sub-agent produce nothing; malformed input never throws.
 */
export function translateClaudeLine(line: string): CliEvent[] {
  let message: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    message = parsed as Record<string, unknown>;
  } catch {
    return [];
  }
  if (message.parent_tool_use_id) return [];
  const text = (value: unknown) => typeof value === "string" ? value : "";

  if (message.type === "rate_limit_event") {
    const info = message.rate_limit_info;
    return info && typeof info === "object" && !Array.isArray(info) ? [{ type: "rate_limit", info: info as Record<string, unknown> }] : [];
  }

  if (message.type === "system" && message.subtype === "init") {
    const servers = Array.isArray(message.mcp_servers) ? message.mcp_servers as Array<Record<string, unknown>> : [];
    return [{
      type: "session",
      sessionId: text(message.session_id),
      model: text(message.model),
      tools: Array.isArray(message.tools) ? message.tools.filter((tool): tool is string => typeof tool === "string") : [],
      toolServerConnected: servers.some((server) => server.name === CLAUDE_TOOL_SERVER && server.status === "connected"),
    }];
  }

  if (message.type === "stream_event") {
    const event = (message.event ?? {}) as Record<string, unknown>;
    const index = typeof event.index === "number" ? event.index : 0;
    switch (event.type) {
      case "message_start":
        return [{ type: "message_start" }];
      case "content_block_start": {
        const block = (event.content_block ?? {}) as Record<string, unknown>;
        if (block.type === "tool_use") return [{ type: "tool_start", index, id: text(block.id), name: wrightToolName(text(block.name)) }];
        if (block.type === "text" && text(block.text)) return [{ type: "text_delta", text: text(block.text) }];
        return [];
      }
      case "content_block_delta": {
        const delta = (event.delta ?? {}) as Record<string, unknown>;
        if (delta.type === "text_delta" && text(delta.text)) return [{ type: "text_delta", text: text(delta.text) }];
        if (delta.type === "thinking_delta" && text(delta.thinking)) return [{ type: "thinking_delta", text: text(delta.thinking) }];
        if (delta.type === "input_json_delta" && text(delta.partial_json)) return [{ type: "tool_arguments_delta", index, json: text(delta.partial_json) }];
        return [];
      }
      case "content_block_stop":
        return [{ type: "block_stop", index }];
      case "message_delta": {
        const delta = (event.delta ?? {}) as Record<string, unknown>;
        return [{ type: "message_end", usage: usageOf(event.usage), stopReason: typeof delta.stop_reason === "string" ? delta.stop_reason : null }];
      }
      default:
        return [];
    }
  }

  if (message.type === "assistant") {
    const body = (message.message ?? {}) as Record<string, unknown>;
    const content: CliContentBlock[] = [];
    for (const raw of Array.isArray(body.content) ? body.content as Array<Record<string, unknown>> : []) {
      if (raw.type === "text" && text(raw.text)) content.push({ type: "text", text: text(raw.text) });
      if (raw.type === "tool_use" && text(raw.id)) {
        const input = raw.input && typeof raw.input === "object" && !Array.isArray(raw.input) ? raw.input as Record<string, unknown> : {};
        content.push({ type: "tool_use", id: text(raw.id), name: wrightToolName(text(raw.name)), input });
      }
    }
    return content.length ? [{ type: "assistant", content }] : [];
  }

  if (message.type === "result") {
    const models = message.modelUsage && typeof message.modelUsage === "object" ? Object.entries(message.modelUsage as Record<string, Record<string, unknown>>) : [];
    const main = models.sort((a, b) => number(b[1].outputTokens) - number(a[1].outputTokens))[0];
    return [{
      type: "result",
      fastModeProblem: fastModeProblem(message.fast_mode_state, message.fast_mode_disabled_reason) ??
        (message.fast_mode_state === "off" ? "Claude Code reported Fast off for this task." : undefined),
      ok: message.is_error !== true && message.subtype === "success",
      text: text(message.result),
      errorStatus: typeof message.api_error_status === "number" ? message.api_error_status : null,
      reason: text(message.terminal_reason) || text(message.subtype),
      turns: number(message.num_turns),
      usage: usageOf(message.usage),
      contextWindow: main ? number(main[1].contextWindow) || null : null,
      model: main ? main[0] : null,
    }];
  }
  return [];
}
