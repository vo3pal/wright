/**
 * Antigravity as a model provider: Wright runs the Antigravity CLI (`agy`)
 * the user installed and signed in to, so a Google AI subscription can drive
 * Studio with Gemini models.
 *
 * Google's terms allow the unmodified Antigravity harness behind a third-party
 * interface through the Agent Client Protocol (`agy acp`), and forbid using its
 * sign-in anywhere else. So Wright never reads, stores or forwards a Google
 * credential: `agy` keeps the sign-in in the system keyring and talks to Google
 * itself. Wright starts it with a profile folder of its own (no user rules,
 * skills or MCP servers), an agent definition whose only built-in tool is the
 * file viewer (for the pictures agy saves from tool results), and one MCP
 * server: Wright's own tool server for that run.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { ReasoningEffort } from "../../agent/types.js";
import { parseAntigravityUsage, type UsageReport } from "../usage.js";
import { cliEnvironment, compareVersions, pathSearchDirs, runCli, stripAnsi, type CliCommand, type CliContentBlock, type CliEvent, type CliUpdateResult, type CliUsage } from "./claudeCode.js";

export const AGY_TOOL_SERVER = "wright";
/** How `agy` names an MCP tool to its model: `mcp_<server>_<tool>`. */
export const AGY_TOOL_PREFIX = `mcp_${AGY_TOOL_SERVER}_`;
/**
 * What a Wright run tells agy's model about tool names, at the top of its instructions. Gemini at times calls a tool by
 * the bare name its guidance uses: agy refuses `update_plan` as "unknown tool" before Wright sees it, and the model
 * blamed a server restart and spent turns on it (2026-12-14). Every tool name the model reads is also written in full
 * (`withAgyToolNames`), so the bare name is not there to copy.
 */
export const AGY_TOOL_NAMES_NOTE = `# Tool names
Every tool of yours is named with the prefix ${AGY_TOOL_PREFIX}: update_plan is ${AGY_TOOL_PREFIX}update_plan, get_tree is ${AGY_TOOL_PREFIX}get_tree, and so on. Always call a tool by that full name. A call by the bare name is refused as "unknown tool": the prefix was left off, nothing restarted or broke, so call the same tool again with its full name. You have no other tools: no shell, no files, no web.`;

const nameRewriters = new Map<string, RegExp>();

/**
 * Text with each of these tool names written as agy publishes it, `mcp_wright_<name>`. A name with an underscore is
 * rewritten wherever it stands alone (not inside a longer word or a path); a one-word name (grep, wait, screenshot)
 * only as code (`grep`) or a call (`grep(`), so plain words stay as they are. A name already in full is left alone.
 */
export function withAgyToolNames(text: string, names: readonly string[]): string {
  const key = names.join(",");
  let pattern = nameRewriters.get(key);
  if (!pattern) {
    // Tool names are lowercase words and underscores, so they need no escaping in a pattern.
    const sorted = [...new Set(names)].filter((name) => /^[a-z][a-z0-9_]*$/.test(name)).sort((a, b) => b.length - a.length);
    const compound = sorted.filter((name) => name.includes("_"));
    const single = sorted.filter((name) => !name.includes("_"));
    const parts = [
      ...(compound.length ? [String.raw`(?<![\w./-])(?:${compound.join("|")})(?![\w-])`] : []),
      ...(single.length ? [String.raw`(?<=\x60)(?:${single.join("|")})(?=\x60)`, String.raw`(?<![\w./-])(?:${single.join("|")})(?=\()`] : []),
    ];
    if (parts.length === 0) return text;
    pattern = new RegExp(parts.join("|"), "g");
    if (nameRewriters.size > 16) nameRewriters.clear();
    nameRewriters.set(key, pattern);
  }
  return text.replace(pattern, (name) => `${AGY_TOOL_PREFIX}${name}`);
}

/** The custom agent every Wright run uses. Its definition lists one built-in tool, the file viewer. */
export const AGY_AGENT = "wright";
/** Tool-free custom agent for lightweight metadata tasks such as chat titles. */
export const AGY_TEXT_AGENT = "wright-text";
/** The version these flags and messages were checked against (2026-12-02). */
export const AGY_TESTED_VERSION = "1.5.22";
/** `agy acp` arrived in 1.5.0. */
export const AGY_MINIMUM_VERSION = "1.5.0";
const AGY_MANIFEST_BASE = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";
const LATEST_CACHE_TTL_MS = 15 * 60_000;
const ACP_PROTOCOL_VERSION = 1;
const STDERR_TAIL = 4_000;

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

/**
 * Find the `agy` executable: on PATH, or where Google's installer puts it
 * (`%LOCALAPPDATA%\agy\bin` on Windows, `~/.local/bin` elsewhere). A `.cmd` or
 * script shim is never run, because that would need a shell.
 */
export function findAntigravity(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): CliCommand | null {
  const windows = platform === "win32";
  const name = windows ? "agy.exe" : "agy";
  const home = env.USERPROFILE ?? env.HOME ?? "";
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    const key = windows ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };
  for (const dir of pathSearchDirs(env, platform)) add(join(dir, name));
  if (windows && env.LOCALAPPDATA) {
    add(join(env.LOCALAPPDATA, "agy", "bin", name));
    add(join(env.LOCALAPPDATA, "antigravity", "bin", name));
    add(join(env.LOCALAPPDATA, "Programs", "agy", name));
    add(join(env.LOCALAPPDATA, "Programs", "agy", "bin", name));
    add(join(env.LOCALAPPDATA, "Programs", "antigravity", "bin", name));
    add(join(env.LOCALAPPDATA, "Microsoft", "WinGet", "Links", name));
  }
  if (home) {
    add(join(home, ".local", "bin", name));
    add(join(home, ".agy", "bin", name));
    if (windows) {
      add(join(home, "scoop", "shims", name));
      add(join(home, "scoop", "apps", "agy", "current", name));
    }
  }
  if (!windows) {
    add("/usr/local/bin/agy");
    add("/opt/homebrew/bin/agy");
  }
  const found = candidates.find(isFile);
  return found ? { program: found, args: [] } : null;
}

/** Folders Wright keeps for Antigravity under its own data folder. */
export interface AntigravityPaths {
  /** Passed as `--gemini-dir`: Antigravity's settings, conversations and agents for Wright's runs. */
  home: string;
  /** The working folder of every run. It stays empty. */
  work: string;
}

export function antigravityPaths(dataDir: string): AntigravityPaths {
  return { home: join(dataDir, "home"), work: join(dataDir, "work") };
}

/** How the model sees agy's file viewer (`view_file` in an agent's `tools`). */
export const AGY_VIEW_TOOL = "read_file";

/**
 * The agent Wright's runs use. Its `tools` leave the model without
 * Antigravity's shell, file-writing, web and sub-agent tools: it has the MCP
 * server Wright passes for the run, and the file viewer. agy never hands the
 * model a picture an MCP tool returns: it saves it in the session's folder and
 * leaves `[Resource offloaded to file:///…]` in the result (agy 1.5.30), so
 * without the viewer no screenshot or thumbnail is ever seen. Wright allows
 * the viewer on those saved files only (`isSessionFile`).
 */
const AGENT_DEFINITION = `---
name: ${AGY_AGENT}
description: Wright's Roblox Studio agent. It works only through the tools of the wright MCP server.
tools: [view_file]
mainAgent: true
subagent: false
commandExecutionPolicy: off
---

You are the agent inside Wright, a Roblox Studio assistant. Your tools are those of the wright MCP server, published with the prefix ${AGY_TOOL_PREFIX}, and ${AGY_VIEW_TOOL}. Call a wright tool only by its full name, such as ${AGY_TOOL_PREFIX}update_plan: the bare name is refused as an unknown tool. You have no shell and no web access.

A picture a tool returns (a screenshot, an asset preview) is saved to a file, and the result ends with "[Resource offloaded to file:///...]". To see the picture, open that exact path with ${AGY_VIEW_TOOL} before you describe or judge it. ${AGY_VIEW_TOOL} is for those paths only: any other file is refused and ends the run.
`;

const TEXT_AGENT_DEFINITION = `---
name: ${AGY_TEXT_AGENT}
description: Wright's text-only assistant for short metadata tasks. It has no tools.
tools: []
mainAgent: true
subagent: false
commandExecutionPolicy: off
---

Follow the instructions and reply with text only. You have no tools.
`;

/**
 * A single file directly inside a session's generated step output or user-uploaded media folder.
 * Allows spaces and punctuation (such as `Screenshot (1).png`) while forbidding subdirectories,
 * control characters, and `.`/`..`.
 */
const SESSION_FILE = /^[\w-]+\/(?:\.system_generated\/steps\/\d+|\.user_uploaded)\/(?![.]{1,2}$)[^/\\\x00-\x1f]+$/;
const SESSION_PREFIX = /^[\w-]+\/(?:\.system_generated\/steps\/\d+|\.user_uploaded)\//;

export type SessionFileRejection =
  | "not_view_tool"
  | "missing_path"
  | "wrong_arg"
  | "outside_session"
  | "bad_session_path"
  | "bad_filename";

export type SessionFileCheck =
  | { ok: true }
  | { ok: false; reason: SessionFileRejection };

function decodeFileUri(raw: string): string {
  if (!/^file:\/\//i.test(raw)) return raw;
  try {
    return fileURLToPath(raw);
  } catch {
    const stripped = raw.replace(/^file:\/\//i, "").replace(/^\/(?=[A-Za-z]:)/, "");
    try { return decodeURIComponent(stripped); } catch { return stripped; }
  }
}

function stripOuterQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Checks whether a call is the file viewer opening something agy itself saved for a session: a tool result's
 * picture or text (`brain/<session>/.system_generated/steps/<n>/`) or a picture the user attached (`.user_uploaded/`).
 * Returns a safe, path-free rejection reason when disallowed.
 */
export function checkSessionFile(paths: AntigravityPaths, call: Record<string, unknown>): SessionFileCheck {
  if (call.name !== AGY_VIEW_TOOL) return { ok: false, reason: "not_view_tool" };
  const input = (call.rawInput ?? call.args) as Record<string, unknown> | null | undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, reason: "missing_path" };
  const rawValue = typeof input.Path === "string" ? stripOuterQuotes(input.Path) : "";
  if (!rawValue) {
    const wrongKey = ["path", "file_path", "filePath", "uri", "file"].some((key) => typeof input[key] === "string" && (input[key] as string).trim().length > 0);
    return { ok: false, reason: wrongKey ? "wrong_arg" : "missing_path" };
  }

  const brain = resolve(paths.home, "antigravity-cli", "brain");
  const primary = decodeFileUri(rawValue);
  const candidates = [primary];
  // Models occasionally strip `file:///` themselves while leaving `%20` / UTF-8 percent-encoding intact.
  if (!/^file:\/\//i.test(rawValue) && /%[0-9A-Fa-f]{2}/.test(rawValue)) {
    try {
      const decoded = decodeURIComponent(rawValue);
      if (decoded !== primary) candidates.push(decoded);
    } catch { /* invalid percent sequence: test raw only */ }
  }

  let realBrain: string | null | undefined;
  for (const candidate of candidates) {
    const target = resolve(candidate);
    const rel = relative(brain, target).replaceAll("\\", "/");
    if (SESSION_FILE.test(rel)) return { ok: true };
    // Handle Windows 8.3 short paths (e.g. `JOHNSM~1`) or profile junctions when both paths exist on disk.
    try {
      if (realBrain === undefined) realBrain = existsSync(brain) ? realpathSync.native(brain) : null;
      if (realBrain && existsSync(target)) {
        const realRel = relative(realBrain, realpathSync.native(target)).replaceAll("\\", "/");
        if (SESSION_FILE.test(realRel)) return { ok: true };
      }
    } catch { /* fall through to classification */ }
  }

  const rel = relative(brain, resolve(primary)).replaceAll("\\", "/");
  if (!rel || rel === ".." || rel.startsWith("../") || /^[A-Za-z]:/.test(rel) || rel.startsWith("/")) {
    return { ok: false, reason: "outside_session" };
  }
  return { ok: false, reason: SESSION_PREFIX.test(rel) ? "bad_filename" : "bad_session_path" };
}

/**
 * Whether a call is the file viewer opening something agy itself saved for a session: a tool result's picture or
 * text (`brain/<session>/.system_generated/steps/<n>/`) or a picture the user attached (`.user_uploaded/`).
 */
export function isSessionFile(paths: AntigravityPaths, call: Record<string, unknown>): boolean {
  return checkSessionFile(paths, call).ok;
}


/**
 * Write the profile folder Wright's runs use. It is Wright's own, so nothing
 * of the user's Antigravity rules, skills, plugins or MCP servers loads into a
 * run. The sign-in is not in it: `agy` reads that from the system keyring.
 */
export function prepareAntigravityHome(paths: AntigravityPaths): void {
  mkdirSync(paths.work, { recursive: true });
  const agents = join(paths.home, "config", "agents");
  mkdirSync(agents, { recursive: true });
  for (const [name, definition] of [[AGY_AGENT, AGENT_DEFINITION], [AGY_TEXT_AGENT, TEXT_AGENT_DEFINITION]] as const) {
    const agentFile = join(agents, `${name}.md`);
    let current = "";
    try { current = readFileSync(agentFile, "utf8"); } catch { /* not written yet */ }
    if (current !== definition) {
      const temporary = `${agentFile}.${process.pid}.tmp`;
      writeFileSync(temporary, definition);
      renameSync(temporary, agentFile);
    }
  }
  // Paid AI credits are spent only when this is on; a Wright run never turns it on.
  const cliDir = join(paths.home, "antigravity-cli");
  mkdirSync(cliDir, { recursive: true });
  const settingsFile = join(cliDir, "settings.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsFile)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(settingsFile, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      settings = parsed as Record<string, unknown>;
    } catch {
      // Not plain JSON (Antigravity also reads Hjson): leave the file as it is.
      return;
    }
  }
  if (settings.useG1Credits === false) return;
  const temporary = `${settingsFile}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ ...settings, useG1Credits: false }, null, 2));
  renameSync(temporary, settingsFile);
}

/** Arguments for `agy acp`. Every one narrows what Antigravity loads or may do. */
export function antigravityArgs(paths: AntigravityPaths, options: boolean | { imageSession?: boolean; agent?: string } = false): string[] {
  const imageSession = typeof options === "boolean" ? options : options.imageSession === true;
  const agent = typeof options === "boolean" ? AGY_AGENT : options.agent ?? AGY_AGENT;
  return [
    "acp",
    // HTTP MCP servers given by the client need one worker per session.
    "--process-per-session",
    // A normal chat has no built-ins. Only the disposable image session needs
    // the stock dispatcher and its built-in image-generator roster.
    ...(imageSession ? [] : ["--agent", agent, "--include-default-customizations=false"]),
    "--gemini-dir", paths.home,
  ];
}

// ─── A JSON-RPC connection to `agy acp` ──────────────────────────────────────

export class AcpError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
    this.name = "AcpError";
  }
}

export interface AcpHandlers {
  /** One `session/update` notification's `update`. */
  onUpdate?(update: Record<string, unknown>): void;
  /** Answer a `session/request_permission`: the option id to select, or null to cancel. */
  onPermission?(params: Record<string, unknown>): string | null;
}

/**
 * Agent Client Protocol over the child's stdin and stdout, one JSON message
 * per line. The client offers no file system, terminal or form support, so the
 * agent can never ask Wright to read a file or run a command.
 */
export class AcpConnection {
  private nextId = 0;
  private readonly waiting = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private stderrTail = "";
  readonly exited: Promise<number | null>;
  private closed = false;

  constructor(readonly child: ChildProcess, private readonly handlers: AcpHandlers = {}) {
    child.stdin?.on("error", () => undefined);
    child.stderr?.on("data", (chunk: Buffer) => { this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL); });
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    lines.on("line", (line) => this.receive(line));
    this.exited = new Promise<number | null>((resolve) => {
      let settled = false;
      const finish = (code: number | null, error?: Error) => {
        if (settled) return;
        settled = true;
        this.closed = true;
        lines.close();
        const failure = error ?? new AcpError(-32099, `Antigravity ended${code === null ? "" : ` (exit code ${code})`}.`);
        for (const pending of this.waiting.values()) pending.reject(failure);
        this.waiting.clear();
        resolve(code);
      };
      child.once("error", (error) => finish(null, error));
      child.once("close", (code) => finish(code));
    });
  }

  get stderr(): string {
    return this.stderrTail;
  }

  private write(message: Record<string, unknown>): void {
    const stdin = this.child.stdin;
    if (stdin && !stdin.destroyed && stdin.writable) stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let message: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const method = typeof message.method === "string" ? message.method : null;
    if (!method && typeof message.id === "number") {
      const pending = this.waiting.get(message.id);
      if (!pending) return;
      this.waiting.delete(message.id);
      const error = message.error as { code?: unknown; message?: unknown } | undefined;
      if (error) pending.reject(new AcpError(typeof error.code === "number" ? error.code : -32603, typeof error.message === "string" ? error.message.slice(0, 1_000) : "Antigravity reported an error."));
      else pending.resolve(message.result);
      return;
    }
    if (!method) return;
    const params = message.params && typeof message.params === "object" && !Array.isArray(message.params) ? message.params as Record<string, unknown> : {};
    if (message.id === undefined || message.id === null) {
      if (method === "session/update" && params.update && typeof params.update === "object") {
        try { this.handlers.onUpdate?.(params.update as Record<string, unknown>); } catch { /* one bad update must not end the run */ }
      }
      return;
    }
    if (method === "session/request_permission") {
      let optionId: string | null = null;
      try { optionId = this.handlers.onPermission?.(params) ?? null; } catch { optionId = null; }
      this.write({ id: message.id, result: { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } } });
      return;
    }
    // Files, terminals and forms are not offered: say so rather than leave the agent waiting.
    this.write({ id: message.id, error: { code: -32601, message: `Wright does not offer ${method}.` } });
  }

  request<T = Record<string, unknown>>(method: string, params: Record<string, unknown>, timeoutMs = 0): Promise<T> {
    if (this.closed) return Promise.reject(new AcpError(-32099, "Antigravity is not running."));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.waiting.delete(id);
        reject(new AcpError(-32098, `Antigravity did not answer ${method} in time.`));
      }, timeoutMs) : null;
      this.waiting.set(id, {
        resolve: (value) => { if (timer) clearTimeout(timer); resolve((value ?? {}) as T); },
        reject: (error) => { if (timer) clearTimeout(timer); reject(error); },
      });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.write({ method, params });
  }

  /** Close its input, which ends the program once it has saved the session; insist after `graceMs`. */
  async close(graceMs = 5_000): Promise<number | null> {
    this.child.stdin?.end();
    const timer = setTimeout(() => this.child.kill(), graceMs);
    try { return await this.exited; } finally { clearTimeout(timer); }
  }
}

export const ACP_CLIENT_INFO = { name: "wright", title: "Wright", version: "1" };

export function acpInitializeParams(): Record<string, unknown> {
  return {
    protocolVersion: ACP_PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: ACP_CLIENT_INFO,
  };
}

/**
 * The environment every `agy` Wright starts gets. Left on, agy's updater starts itself detached, with no console,
 * and runs `agy --version`, which Windows then shows in a console window of its own: the "random command windows"
 * users saw after a goal, a run or opening the usage breakdown (agy 1.5.30, seen 2026-12-14). Only `true` turns it
 * off; `1` does not. Updating agy stays the user's choice (`agy update`).
 */
export function agyEnvironment(env: Record<string, string> = cliEnvironment()): Record<string, string> {
  return { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
}

/** Start `agy acp` for Wright: its own profile folder, its working folder, an allow-listed environment. */
export function startAntigravity(command: CliCommand, paths: AntigravityPaths, options: { env?: Record<string, string>; handlers?: AcpHandlers; imageSession?: boolean; agent?: string } = {}): AcpConnection {
  prepareAntigravityHome(paths);
  const child = spawn(command.program, [...command.args, ...antigravityArgs(paths, { imageSession: options.imageSession, agent: options.agent })], {
    cwd: paths.work,
    env: agyEnvironment(options.env),
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  return new AcpConnection(child, options.handlers);
}

/** The MCP server entry for Wright's tool server, as `session/new` takes it. */
export function acpToolServer(url: string, token: string): Record<string, unknown> {
  return { type: "http", name: AGY_TOOL_SERVER, url, headers: [{ name: "Authorization", value: `Bearer ${token}` }] };
}

/**
 * Session metadata: Wright's instructions, added after Antigravity's own system prompt, and Wright's server marked eager.
 * From agy 1.5.26 an MCP server's tools are lazy unless named in `eagerMcpServers`: the model is given only a generic
 * `call_mcp_tool`, which Wright refuses as a tool it did not give (seen 2026-12-08).
 */
export function acpSessionMeta(systemPrompt: string): Record<string, unknown> {
  return { antigravity: { systemPrompt: { append: systemPrompt }, eagerMcpServers: [AGY_TOOL_SERVER] } };
}

/**
 * Bytes of tool declarations (name, description, schema) Wright lists to `agy`. Past some size agy 1.5.25 leaves the
 * largest tools out of what the model is given, with no way to load them: every tool was given at about 59 KB, and
 * the largest were left out from about 64 KB (2026-12-06). This keeps well under.
 */
export const AGY_TOOL_LISTING_BUDGET = 50_000;

export interface ListedTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface FittedToolListing {
  /** Shortened declarations by tool name; a tool not named keeps its own description. */
  descriptions: Map<string, string>;
  /** The full descriptions of the shortened tools, for the end of the instructions; empty when none was shortened. */
  notes: string;
}

const listedBytes = (tool: ListedTool, description = tool.description) =>
  Buffer.byteLength(tool.name) + Buffer.byteLength(description) + Buffer.byteLength(JSON.stringify(tool.parameters));

function shortDescription(tool: ListedTool, limit: number): string {
  const first = /^[\s\S]{20,}?[.!?](?=\s+[A-Z(`"]|\s*$)/.exec(tool.description)?.[0] ?? tool.description;
  const cut = first.length > limit ? `${first.slice(0, limit).replace(/\s+\S*$/, "")}…` : first;
  // The declaration and the heading in Tool notes already name the tool.
  // Repeating its fully qualified name here costs several KB across the catalog.
  return `${cut.trim()} See Tool notes.`;
}

/**
 * Fits Wright's tools under `budget` without losing anything: the longest descriptions move, whole, into the
 * instructions ("Tool notes"), and their declarations keep a lead-in and say where the rest is. Schemas
 * and parameter descriptions are never touched, and a listing already under the budget is left as it is.
 */
export function fitAgyToolListing(tools: ListedTool[], budget = AGY_TOOL_LISTING_BUDGET): FittedToolListing {
  let total = tools.reduce((sum, tool) => sum + listedBytes(tool), 0);
  const descriptions = new Map<string, string>();
  const longestFirst = [...tools].sort((a, b) => Buffer.byteLength(b.description) - Buffer.byteLength(a.description));
  // A large catalog can exceed the budget even after every description is down to one sentence.
  for (const limit of [200, 96, 48]) {
    if (total <= budget) break;
    for (const tool of longestFirst) {
      if (total <= budget) break;
      const short = shortDescription(tool, limit);
      const saved = listedBytes(tool, descriptions.get(tool.name)) - listedBytes(tool, short);
      if (saved <= 0) continue;
      descriptions.set(tool.name, short);
      total -= saved;
    }
  }
  const moved = tools.filter((tool) => descriptions.has(tool.name));
  const notes = moved.length
    ? `# Tool notes\nThese declarations are abbreviated. Here is each one's full description: read it before you first call the tool.\n\n${moved.map((tool) => `## ${AGY_TOOL_PREFIX}${tool.name}\n${tool.description}`).join("\n\n")}\n`
    : "";
  return { descriptions, notes };
}

// ─── Models, plan and sign-in ────────────────────────────────────────────────

const EFFORTS: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const isEffort = (value: unknown): value is ReasoningEffort => EFFORTS.includes(value as ReasoningEffort);

export interface AntigravityModel {
  /** What `session/set_config_option` takes for `model`, e.g. "gemini-4-neon". */
  value: string;
  displayName: string;
  efforts: ReasoningEffort[];
  defaultEffort: ReasoningEffort | null;
}

/**
 * The models a session offers. `configOptions` names each model once; the
 * thinking levels it supports come from `models.availableModels`, which lists
 * every pairing as `<model>-<level>`. Orchestrators are left out: they run
 * Antigravity's own multi-agent pipelines, which Wright's agent cannot use.
 */
export function antigravityModelsFrom(session: Record<string, unknown>): AntigravityModel[] {
  const options = Array.isArray(session.configOptions) ? session.configOptions as Array<Record<string, unknown>> : [];
  const modelOption = options.find((option) => option.id === "model" || option.category === "model");
  const thought = options.find((option) => option.id === "thought_level" || option.category === "thought_level");
  const pairings = ((session.models as { availableModels?: unknown } | undefined)?.availableModels);
  const pairingIds = Array.isArray(pairings) ? pairings.flatMap((entry) => typeof (entry as { modelId?: unknown }).modelId === "string" ? [(entry as { modelId: string }).modelId] : []) : [];
  const currentThought = isEffort(thought?.currentValue) ? thought.currentValue : null;
  const models: AntigravityModel[] = [];
  for (const raw of Array.isArray(modelOption?.options) ? modelOption.options as Array<Record<string, unknown>> : []) {
    const value = typeof raw.value === "string" ? raw.value.trim() : "";
    if (!value || value.length > 100 || /orchestrator/i.test(value) || models.some((model) => model.value === value)) continue;
    const efforts = EFFORTS.filter((effort) => pairingIds.includes(`${value}-${effort}`));
    models.push({
      value,
      displayName: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 80) : value,
      efforts,
      defaultEffort: efforts.includes("high") ? "high" : currentThought && efforts.includes(currentThought) ? currentThought : efforts.at(-1) ?? null,
    });
  }
  return models;
}

/** The plan name Antigravity reports for the account, e.g. "Google AI Pro". */
export function antigravityTier(result: Record<string, unknown>): string | undefined {
  const tier = ((result._meta as { antigravity?: { tier?: { name?: unknown } } } | undefined)?.antigravity?.tier?.name);
  return typeof tier === "string" && tier.trim() ? tier.trim().slice(0, 80) : undefined;
}

/**
 * The plan's quota, as `agy usage --json` prints it. The program asks Google
 * itself with its own sign-in; Wright reads only the numbers it prints.
 */
export async function antigravityUsage(command: CliCommand, paths: AntigravityPaths, options: { signal?: AbortSignal; env?: Record<string, string> } = {}): Promise<UsageReport | null> {
  prepareAntigravityHome(paths);
  const result = await runCli(command, ["usage", "--json"], { timeoutMs: 20_000, signal: options.signal, env: agyEnvironment(options.env), cwd: paths.work });
  const line = result.stdout.split(/\r?\n/).find((entry) => entry.trim().startsWith("{"));
  if (!line) return null;
  try { return parseAntigravityUsage(JSON.parse(line)); } catch { return null; }
}

/** Whether an error means the CLI has no usable sign-in. */
export function isAuthError(error: unknown): boolean {
  return error instanceof AcpError && (error.code === -32000 || /auth|sign[ -]?in|log ?in|credential/i.test(error.message));
}

export interface AntigravityStatus {
  installed: boolean;
  path?: string;
  version?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  tooOld?: boolean;
  outdated?: boolean;
  updateCommand?: string;
  loggedIn: boolean;
  email?: string;
  plan?: string;
  problem?: string;
  models?: AntigravityModel[];
}

const PROBE_FILE = "wright-probe.json";
let agyLatestCache: { version: string; at: number } | null = null;

export function clearAntigravityVersionCache(): void {
  agyLatestCache = null;
}

function agyManifestName(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const os = platform === "win32" ? "windows" : platform === "darwin" ? "darwin" : "linux";
  const cpu = arch === "arm64" ? "arm64" : "amd64";
  return `${os}_${cpu}.json`;
}

/** Ask Google's updater manifest for the newest Antigravity CLI version. Never throws or blocks status checks. */
export async function fetchLatestAntigravityVersion(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<string | undefined> {
  if (!options.force && agyLatestCache && Date.now() - agyLatestCache.at < LATEST_CACHE_TTL_MS) {
    return agyLatestCache.version;
  }
  try {
    const timeout = AbortSignal.timeout(3_500);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await fetch(`${AGY_MANIFEST_BASE}/${agyManifestName()}`, { signal, headers: { Accept: "application/json" } });
    if (!response.ok) return undefined;
    const data = await response.json() as { version?: unknown };
    const version = typeof data.version === "string" ? /(\d+\.\d+\.\d+)/.exec(data.version)?.[1] : undefined;
    if (version) agyLatestCache = { version, at: Date.now() };
    return version;
  } catch {
    return undefined;
  }
}

/**
 * Fast auth check via `agy login --status` (~400ms, exit 0 when signed in, 1 when signed out).
 * Avoids booting a full ACP language server session just to discover the user is signed out.
 */
async function checkAntigravityLoginFast(
  command: CliCommand,
  options: { signal?: AbortSignal; env?: Record<string, string> },
): Promise<{ supported: true; loggedIn: boolean; email?: string } | { supported: false }> {
  try {
    const result = await runCli(command, ["login", "--status"], { timeoutMs: 10_000, signal: options.signal, env: agyEnvironment(options.env) });
    if (result.timedOut) return { supported: false };
    const combined = stripAnsi(`${result.stdout}\n${result.stderr}`).trim();
    if (/unknown (command|flag)|flag provided but not defined|usage:/i.test(combined)) return { supported: false };
    if (result.code === 0) {
      const email = /signed in as\s+([^\s(]+@[^\s()]+)/i.exec(combined)?.[1]
        ?? /signed in as\s+([^\s(]+)/i.exec(combined)?.[1];
      return { supported: true, loggedIn: true, email: email?.slice(0, 200) };
    }
    if (result.code === 1) return { supported: true, loggedIn: false };
    return { supported: false };
  } catch {
    return { supported: false };
  }
}

/**
 * Open a session and read what it offers: the models and the plan. No model
 * request is made. The same session is reopened each time, so checking does not
 * leave a new conversation behind.
 */
export async function probeAntigravity(command: CliCommand, paths: AntigravityPaths, options: { timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal } = {}): Promise<{ models: AntigravityModel[]; plan?: string }> {
  const connection = startAntigravity(command, paths, { env: options.env });
  const timeoutMs = options.timeoutMs ?? 25_000;
  const onAbort = () => { try { connection.child.kill(); } catch { /* gone */ } };
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await connection.request("initialize", acpInitializeParams(), timeoutMs);
    const probeFile = join(paths.home, PROBE_FILE);
    let saved: string | undefined;
    try { saved = (JSON.parse(readFileSync(probeFile, "utf8")) as { sessionId?: unknown }).sessionId as string | undefined; } catch { /* none yet */ }
    let session: Record<string, unknown> | null = null;
    if (typeof saved === "string" && /^[A-Za-z0-9-]{8,64}$/.test(saved)) {
      session = await connection.request("session/resume", { sessionId: saved, cwd: paths.work, mcpServers: [] }, timeoutMs).catch((error: unknown) => {
        if (isAuthError(error)) throw error;
        return null;
      });
      if (session) session.sessionId ??= saved;
    }
    if (!session) {
      const created = await connection.request("session/new", { cwd: paths.work, mcpServers: [] }, timeoutMs);
      if (typeof created.sessionId === "string") {
        try { writeFileSync(probeFile, JSON.stringify({ sessionId: created.sessionId })); } catch { /* the next check opens another */ }
      }
      session = created;
    }
    const opened: Record<string, unknown> = session;
    if (typeof opened.sessionId === "string") await connection.request("session/close", { sessionId: opened.sessionId }, 5_000).catch(() => undefined);
    return { models: antigravityModelsFrom(opened), plan: antigravityTier(opened) };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    await connection.close(2_000);
  }
}

/** Installed, version, signed in, the plan and the models. A missing sign-in is a state, not an error. */
export async function antigravityStatus(
  command: CliCommand | null,
  paths: AntigravityPaths,
  options: { signal?: AbortSignal; env?: Record<string, string>; checkLatest?: boolean; forceLatest?: boolean } = {},
): Promise<AntigravityStatus> {
  if (!command) return { installed: false, loggedIn: false, problem: "The Antigravity CLI is not installed on this computer." };
  const checkLatest = options.checkLatest ?? command.args.length === 0;
  const status: AntigravityStatus = { installed: true, path: command.program, updateCommand: "agy update", loggedIn: false };
  const latestPromise = checkLatest ? fetchLatestAntigravityVersion({ force: options.forceLatest, signal: options.signal }) : Promise.resolve(undefined);
  try {
    const version = await runCli(command, ["--version"], { timeoutMs: 10_000, signal: options.signal, env: agyEnvironment(options.env) });
    if (version.timedOut) {
      return { ...status, problem: "The Antigravity CLI took too long to respond. Try checking again or updating it." };
    }
    status.version = /(\d+\.\d+\.\d+)/.exec(`${version.stdout} ${version.stderr}`)?.[1];
    if (!status.version) return { ...status, installed: false, problem: "The program found does not answer like the Antigravity CLI." };
    const latestVersion = await latestPromise;
    if (latestVersion) {
      status.latestVersion = latestVersion;
      status.updateAvailable = compareVersions(status.version, latestVersion) < 0;
    }
    if (compareVersions(status.version, AGY_MINIMUM_VERSION) < 0) {
      return { ...status, tooOld: true, outdated: true, problem: `Antigravity CLI ${status.version} is too old for Wright. Update it with "agy update".` };
    }
    status.outdated = compareVersions(status.version, AGY_TESTED_VERSION) < 0;

    // Fast keyring check first: avoids starting `agy acp` when signed out, and gives us the email when signed in.
    const fast = await checkAntigravityLoginFast(command, options);
    if (fast.supported && !fast.loggedIn) {
      return { ...status, loggedIn: false, problem: "The Antigravity CLI is not signed in." };
    }
    if (fast.supported && fast.email) status.email = fast.email;

    try {
      const probe = await probeAntigravity(command, paths, { timeoutMs: 20_000, env: options.env, signal: options.signal });
      return { ...status, loggedIn: true, plan: probe.plan, models: probe.models };
    } catch (error) {
      if (isAuthError(error)) return { ...status, loggedIn: false, problem: "The Antigravity CLI is not signed in." };
      // If `agy login --status` confirmed sign-in, don't fail detection just because the ACP probe was slow.
      if (fast.supported && fast.loggedIn) return { ...status, loggedIn: true };
      throw error;
    }
  } catch (error) {
    return { ...status, problem: `The Antigravity CLI could not be checked: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) };
  }
}

/** Run `agy update` in place without opening a console window. */
export async function updateAntigravity(
  command: CliCommand,
  options: { signal?: AbortSignal; env?: Record<string, string> } = {},
): Promise<CliUpdateResult> {
  const manualCommand = "agy update";
  let previousVersion: string | undefined;
  try {
    const before = await runCli(command, ["--version"], { timeoutMs: 10_000, signal: options.signal, env: agyEnvironment(options.env) });
    previousVersion = /(\d+\.\d+\.\d+)/.exec(`${before.stdout} ${before.stderr}`)?.[1];
  } catch { /* ignore */ }

  const result = await runCli(command, ["update"], { timeoutMs: 120_000, signal: options.signal, env: options.env ?? cliEnvironment() });
  clearAntigravityVersionCache();
  const output = stripAnsi(`${result.stdout}\n${result.stderr}`).trim();
  const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  if (result.timedOut) {
    return { ok: false, previousVersion, message: `Antigravity CLI update timed out. You can update manually in PowerShell with "${manualCommand}".`, manualCommand };
  }
  if (result.code !== 0) {
    const detail = lines.slice(-2).join(" ").slice(0, 240);
    return {
      ok: false,
      previousVersion,
      message: detail ? `Couldn’t update the Antigravity CLI: ${detail}` : `Antigravity CLI update failed (exit code ${result.code ?? "unknown"}). Run "${manualCommand}" in PowerShell.`,
      manualCommand,
    };
  }

  const nextCommand = command.args.length === 0 ? (findAntigravity() ?? command) : command;
  let version = previousVersion;
  try {
    const after = await runCli(nextCommand, ["--version"], { timeoutMs: 10_000, signal: options.signal, env: agyEnvironment(options.env) });
    version = /(\d+\.\d+\.\d+)/.exec(`${after.stdout} ${after.stderr}`)?.[1] ?? version;
  } catch { /* keep previous */ }

  const upgraded = previousVersion && version && compareVersions(version, previousVersion) > 0;
  const message = upgraded
    ? `Updated Antigravity CLI from v${previousVersion} to v${version}.`
    : version
      ? `Antigravity CLI is up to date (v${version}).`
      : "Antigravity CLI update finished.";
  return { ok: true, previousVersion, version, message, manualCommand };
}

/**
 * Start Antigravity's own Google sign-in. `agy` opens the browser and keeps
 * the result in the system keyring; Wright only asks it to begin and waits.
 * The promise settles when the sign-in finishes, fails or is cancelled.
 */
export function antigravityLogin(command: CliCommand, paths: AntigravityPaths, options: { env?: Record<string, string>; timeoutMs?: number } = {}): { done: Promise<void>; cancel: () => void } {
  const connection = startAntigravity(command, paths, { env: options.env });
  const done = (async () => {
    try {
      await connection.request("initialize", acpInitializeParams(), 45_000);
      await connection.request("authenticate", { methodId: "oauth-personal" }, options.timeoutMs ?? 10 * 60_000);
    } finally {
      await connection.close(3_000);
    }
  })();
  return { done, cancel: () => connection.child.kill() };
}

/** Sign Antigravity out on this computer. It is the same sign-in the user's own `agy` uses. */
export async function antigravityLogout(command: CliCommand, paths: AntigravityPaths, options: { env?: Record<string, string> } = {}): Promise<void> {
  const connection = startAntigravity(command, paths, { env: options.env });
  try {
    await connection.request("initialize", acpInitializeParams(), 45_000);
    await connection.request("logout", {}, 30_000);
  } finally {
    await connection.close(3_000);
  }
}

function liveThoughtLevels(session: Record<string, unknown>): ReasoningEffort[] {
  const options = Array.isArray(session.configOptions) ? session.configOptions as Array<Record<string, unknown>> : [];
  const thought = options.find((option) => option.id === "thought_level" || option.category === "thought_level");
  return Array.isArray(thought?.options)
    ? (thought.options as Array<{ value?: unknown }>).flatMap((option) => isEffort(option.value) ? [option.value] : [])
    : [];
}

/**
 * One tool-free prompt through `agy acp` (e.g. chat title generation). Uses the
 * tool-free `wright-text` agent, no MCP servers, denies all permission requests,
 * picks the requested model and the lowest live thinking level offered by the
 * session, and closes the session cleanly.
 */
export async function antigravityPrompt(
  command: CliCommand,
  paths: AntigravityPaths,
  options: { model?: string; effort?: ReasoningEffort; system?: string; prompt: string; timeoutMs?: number; signal?: AbortSignal; env?: Record<string, string> },
): Promise<string> {
  const translator = new AcpTranslator(paths);
  let sessionId: string | null = null;
  let killTimer: NodeJS.Timeout | null = null;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const connection = startAntigravity(command, paths, {
    env: options.env,
    agent: AGY_TEXT_AGENT,
    handlers: {
      onUpdate: (update) => { translator.update(update); },
      onPermission: (params) => {
        const choices = Array.isArray(params.options) ? params.options as Array<Record<string, unknown>> : [];
        const reject = choices.find((choice) => choice.kind === "reject_once")?.optionId;
        return typeof reject === "string" ? reject : null;
      },
    },
  });
  const stop = () => {
    if (sessionId) connection.notify("session/cancel", { sessionId });
    killTimer ??= setTimeout(() => connection.child.kill(), 2_000);
    killTimer.unref?.();
  };
  if (options.signal?.aborted) stop();
  else options.signal?.addEventListener("abort", stop, { once: true });
  try {
    await connection.request("initialize", acpInitializeParams(), timeoutMs);
    if (options.signal?.aborted) throw new Error("Cancelled.");
    const created = await connection.request("session/new", {
      cwd: paths.work,
      mcpServers: [],
      ...(options.system ? { _meta: { antigravity: { systemPrompt: { append: options.system } } } } : {}),
    }, timeoutMs);
    sessionId = typeof created.sessionId === "string" ? created.sessionId : null;
    if (!sessionId) throw new AcpError(-32603, "Antigravity did not open a session.");
    let activeSession: Record<string, unknown> = created;
    if (options.model) {
      activeSession = await connection.request("session/set_config_option", { sessionId, configId: "model", value: options.model }, Math.min(timeoutMs, 20_000)).catch(() => created);
    }
    const levels = liveThoughtLevels(activeSession);
    const chosenEffort = options.effort && levels.includes(options.effort)
      ? options.effort
      : EFFORTS.find((level) => levels.includes(level));
    if (chosenEffort) {
      await connection.request("session/set_config_option", { sessionId, configId: "thought_level", value: chosenEffort }, Math.min(timeoutMs, 20_000)).catch(() => undefined);
    }
    if (options.signal?.aborted) throw new Error("Cancelled.");
    const answer = await connection.request("session/prompt", { sessionId, prompt: [{ type: "text", text: options.prompt }] }, timeoutMs);
    const stopReason = typeof answer.stopReason === "string" ? answer.stopReason : null;
    translator.finish(stopReason, acpUsage(answer.usage));
    if (translator.modelError) throw new Error(translator.modelError);
    return translator.finalText;
  } finally {
    options.signal?.removeEventListener("abort", stop);
    if (sessionId && !options.signal?.aborted) {
      await connection.request("session/close", { sessionId }, 5_000).catch(() => undefined);
    }
    await connection.close(2_000);
    if (killTimer) clearTimeout(killTimer);
  }
}

// ─── Session updates as CLI events ───────────────────────────────────────────

/** Strip the prefix Antigravity adds to Wright's tool names. */
export function wrightToolNameFromAgy(name: string): string {
  return name.startsWith(AGY_TOOL_PREFIX) ? name.slice(AGY_TOOL_PREFIX.length) : name;
}

/** Tool kinds that change something or reach outside; one from anywhere but Wright's server stops the run. */
const RISKY_KINDS = new Set(["edit", "delete", "move", "execute", "fetch"]);

/** A tool call that is not Wright's: its name, whether its kind is one that acts, and an optional safe reason code. */
export type ForeignTool = { name: string; risky: boolean; detail?: SessionFileRejection };

function hasCallInput(update: Record<string, unknown>): boolean {
  const input = update.rawInput ?? update.args;
  return !!input && typeof input === "object" && !Array.isArray(input) && Object.keys(input).length > 0;
}

const zeroUsage = (): CliUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });

/** Usage as `session/prompt` reports it for the whole prompt. */
export function acpUsage(raw: unknown): CliUsage {
  const usage = (raw ?? {}) as Record<string, unknown>;
  const count = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
  return {
    inputTokens: count(usage.inputTokens),
    outputTokens: count(usage.outputTokens),
    cacheReadTokens: count(usage.cachedReadTokens),
    cacheWriteTokens: count(usage.cachedWriteTokens),
    reasoningTokens: count(usage.thoughtTokens),
  };
}

/**
 * Turns ACP `session/update`s into the CLI events the runner already
 * understands. ACP does not mark where one model call ends and the next
 * begins, so a new turn starts with the first output after a tool finished.
 * Usage arrives once, for the whole prompt, and goes on the last turn.
 */
export class AcpTranslator {
  private inTurn = false;
  /** A tool finished since the model last spoke: its next output is a new call. */
  private settled = false;
  private index = 0;
  private text = "";
  private lastText = "";
  private calls: CliContentBlock[] = [];
  private readonly seen = new Set<string>();
  /** `read_file` calls whose initial `tool_call` arrived before `rawInput`; validated once arguments or completion arrive. */
  private readonly pendingViews = new Set<string>();
  readonly foreign: ForeignTool[] = [];
  /**
   * A model call that failed. Antigravity reports it as a `⚠ CODE (code N): …` line of the reply and then ends the
   * prompt with `end_turn`, as if the model had answered (agy 1.5.22).
   */
  modelError: string | null = null;

  /** With `paths`, the file viewer opening a file agy saved for the session is expected and not noted. */
  constructor(private readonly paths?: AntigravityPaths) {}

  /** The text of the newest model turn: the run's answer once the prompt ends. */
  get finalText(): string {
    return (this.inTurn ? this.text : this.lastText).trim();
  }

  update(update: Record<string, unknown>): CliEvent[] {
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      const content = update.content as { type?: unknown; text?: unknown } | undefined;
      const text = content?.type === "text" && typeof content.text === "string" ? content.text : "";
      if (!text) return [];
      const events = this.open();
      if (kind === "agent_thought_chunk") return [...events, { type: "thinking_delta", text }];
      this.text += text;
      return [...events, { type: "text_delta", text }];
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = typeof update.toolCallId === "string" ? update.toolCallId : "";
      if (!id) return [];
      const status = update.status;
      const terminal = status === "completed" || status === "failed";
      const events: CliEvent[] = [];
      if (!this.seen.has(id)) {
        const name = typeof update.name === "string" ? update.name
          : this.pendingViews.has(id) ? AGY_VIEW_TOOL
          : typeof update.title === "string" ? update.title : "";
        if (name === AGY_VIEW_TOOL && this.paths && !hasCallInput(update) && !terminal && (status === "pending" || status === "in_progress")) {
          this.pendingViews.add(id);
        } else if (name || kind === "tool_call") {
          this.pendingViews.delete(id);
          this.seen.add(id);
          events.push(...this.announce(id, name, update));
        }
      }
      if (terminal) this.settled = true;
      return events;
    }
    if (kind === "usage_update") {
      const used = typeof update.used === "number" && update.used > 0 ? update.used : 0;
      const size = typeof update.size === "number" && update.size > 0 ? update.size : 0;
      return used && size ? [{ type: "context", used, size }] : [];
    }
    return [];
  }

  private announce(id: string, name: string, update: Record<string, unknown>): CliEvent[] {
    if (!name.startsWith(AGY_TOOL_PREFIX)) {
      const views = name === AGY_VIEW_TOOL;
      if (views && this.paths) {
        const check = checkSessionFile(this.paths, { ...update, name });
        if (check.ok) return [];
        this.foreign.push({ name, risky: true, detail: check.reason });
        return [];
      }
      // The viewer on any other file is a read Wright did not allow: it stops the run like a tool that acts.
      this.foreign.push({ name: name.slice(0, 80) || "an unnamed tool", risky: views || RISKY_KINDS.has(String(update.kind)) });
      return [];
    }
    const raw = update.rawInput ?? update.args;
    const input: Record<string, unknown> = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw as Record<string, unknown> } : {};
    // Antigravity adds a one-line summary of the call for its own display; Wright's tool never sees it.
    delete input.toolSummary;
    const tool = wrightToolNameFromAgy(name);
    const events = this.open();
    const index = this.index++;
    this.calls.push({ type: "tool_use", id, name: tool, input });
    return [
      ...events,
      { type: "tool_start", index, id, name: tool },
      { type: "tool_arguments_delta", index, json: JSON.stringify(input) },
      { type: "block_stop", index },
    ];
  }

  private open(): CliEvent[] {
    if (this.inTurn && !this.settled) return [];
    const events = this.inTurn ? this.close("tool_use", zeroUsage()) : [];
    this.inTurn = true;
    this.settled = false;
    this.index = 0;
    this.text = "";
    this.calls = [];
    return [...events, { type: "message_start" }];
  }

  private close(stopReason: string | null, usage: CliUsage): CliEvent[] {
    const failed = splitModelError(this.text);
    if (failed.error) {
      // The model call failed. The error is not the model's words, so the chat and the next run never see it as such.
      this.modelError = failed.error;
      this.text = failed.text;
    }
    const content: CliContentBlock[] = [...(this.text.trim() ? [{ type: "text" as const, text: this.text.trim() }] : []), ...this.calls];
    this.lastText = this.text;
    this.inTurn = false;
    return [
      ...(content.length ? [{ type: "assistant" as const, content }] : []),
      { type: "message_end", usage, stopReason, countsContext: false },
    ];
  }

  /** The prompt ended: close the open turn with the prompt's usage. */
  finish(stopReason: string | null, usage: CliUsage): CliEvent[] {
    const reason = stopReason === "end_turn" ? "end_turn" : stopReason === "max_tokens" ? "max_tokens" : stopReason;
    if (this.inTurn) return this.close(reason, usage);
    return usage.inputTokens || usage.outputTokens ? [{ type: "message_end", usage, stopReason: reason, countsContext: false }] : [];
  }
}

const MODEL_ERROR_LINE = /(?:^|\n)[ \t]*⚠[ \t]*([A-Z][A-Z_]+ \(code \d{3}\)[^\n]*)\s*$/u;

/** Separates Antigravity's trailing `⚠ CODE (code N): …` line from the model's own text. */
export function splitModelError(text: string): { text: string; error: string | null } {
  const match = MODEL_ERROR_LINE.exec(text);
  if (!match) return { text, error: null };
  return { text: text.slice(0, match.index), error: match[1]!.trim() };
}

/** A failed model call that one more try may get past: Google refused the request, or its side failed. */
export function isRetryableModelError(error: string): boolean {
  return /^(INVALID_ARGUMENT|INTERNAL|UNAVAILABLE|DEADLINE_EXCEEDED)\b/.test(error);
}

/** What the model is told when Wright tries again after Google refused its last reply. */
export function modelErrorRetryPrompt(error: string): string {
  return `Your last reply did not reach Wright: Google's servers refused it (${error.slice(0, 200)}). ` +
    "That usually means the reply was too large. Carry on from where you were, and keep each reply and each tool call small: " +
    "for a large UI, send one panel at a time instead of the whole screen. Keep your reasoning short.";
}

/** A plain sentence for a run that did not finish, from what Antigravity reported. */
export function acpFailureMessage(error: unknown, stopReason: string | null, stderr: string): { message: string; code?: string } {
  const text = error instanceof Error ? error.message.trim() : "";
  if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
    return { message: "Antigravity could not be started. Check that the Antigravity CLI is still installed, then try again." };
  }
  if (isAuthError(error)) {
    return { code: "provider_auth", message: "The Antigravity CLI is not signed in, or its sign-in has expired. Open Settings, Providers, Antigravity, and sign in again." };
  }
  if (/quota|rate.?limit|resource.?exhausted|429|usage limit|too many requests/i.test(text)) {
    return { code: "provider_rate_limit", message: `Antigravity reported a usage limit for this plan. ${text.slice(0, 400)}`.trim() };
  }
  if (/^INVALID_ARGUMENT\b/.test(text)) {
    return {
      code: "provider_rejected",
      message: `Google refused the model's reply (${text.slice(0, 200)}). This usually happens when one reply grows very large, such as a whole UI in a single call. Ask for the work in smaller parts, or send the message again.`,
    };
  }
  if (text) return { message: `Antigravity stopped with an error: ${text.slice(0, 600)}` };
  if (stopReason === "refusal") return { message: "The model declined this request." };
  if (stopReason === "max_tokens") return { message: "The model reached its output limit before it finished." };
  if (stopReason === "max_turn_requests") return { message: "Antigravity reached its limit of model calls for one message." };
  const tail = stderr.trim().split("\n").slice(-6).join("\n");
  return { message: `Antigravity ended unexpectedly.${tail ? `\n${tail.slice(0, 600)}` : ""}` };
}
