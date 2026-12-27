/**
 * A narrow client for the MCP server built into Roblox Studio.
 * Studio ships `StudioMCP.exe` and writes a launcher for it at
 * `%LOCALAPPDATA%\Roblox\mcp.bat`; the server speaks MCP (newline-delimited
 * JSON-RPC 2.0) over stdio and reaches whichever Studio windows are open.
 *
 * Wright uses it for generators. The server offers many tools,
 * among them ones that run code and read scripts; this client will call the
 * few named in STUDIO_MCP_TOOLS and nothing else, so Wright's own tools stay
 * the one route to the place and approvals cannot fork.
 *
 * The program is started directly, never through a shell and never by running
 * the batch file, with an allow-listed environment. Studio's `auth.token` is
 * never read.
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, win32 } from "node:path";
import { createInterface } from "node:readline";

/** Every tool of Studio's server that Wright will call. */
export const STUDIO_MCP_TOOLS = ["list_roblox_studios", "generate_mesh", "generate_material", "generate_animation"] as const;
export type StudioMcpTool = typeof STUDIO_MCP_TOOLS[number];

/** The clicks that switch the server on, for every message that needs them. */
export const STUDIO_MCP_SETUP = "In Studio, open Assistant, click \"…\", choose Manage MCP Servers and turn on \"Enable Studio as MCP server\", then leave the place open.";

const PROTOCOL_VERSION = "2025-06-18";
const START_TIMEOUT_MS = 30_000;
const LIST_TIMEOUT_MS = 15_000;
const STDERR_TAIL = 2_000;

export interface StudioMcpCommand { program: string; args: string[] }

export type StudioMcpFailure =
  /** Studio has not written its launcher, or the program it names is gone. */
  | "not_set_up"
  /** The server could not start, or stopped. */
  | "not_running"
  | "timeout"
  /** The server answered with an error or with something unreadable. */
  | "bad_answer"
  | "not_allowed";

export class StudioMcpError extends Error {
  constructor(readonly code: StudioMcpFailure, message: string) {
    super(message);
    this.name = "StudioMcpError";
  }
}

/** One Studio window the server can reach. */
export interface StudioInstance {
  id: string;
  name?: string;
  /** "Edit" or "Play". */
  mode?: string;
  placeId?: number;
  universeId?: number;
  persistedToCloud?: boolean;
  /** The place file, for a place opened from disk. */
  file?: string;
}

export interface StudioMcpAnswer {
  /** False when the server marked the result as an error. */
  ok: boolean;
  text: string;
}

export interface StudioMcpOptions {
  /**
   * How to start the server, or null when it is not set up. Always passed in:
   * a test or a MOCK_STUDIO run must never start a developer's Studio server.
   */
  command: () => StudioMcpCommand | null | Promise<StudioMcpCommand | null>;
  /** The child's environment. Default: an allow-list of the host's. */
  env?: Record<string, string>;
  /** The server finds Studio a moment after it starts; an empty list sooner than this means "not yet". */
  discoveryMs?: number;
  /** The server is stopped after this long without a call. */
  idleMs?: number;
  /** How long the server may take to answer its first message. */
  startTimeoutMs?: number;
}

interface Waiter { resolve: (value: unknown) => void; reject: (error: Error) => void }
interface Session {
  child: ChildProcessWithoutNullStreams;
  pending: Map<number, Waiter>;
  startedAt: number;
  ended: string | null;
  stderr: string;
  end: (reason: string) => void;
}

function abortError(signal: AbortSignal): Error {
  const error = new Error(typeof signal.reason === "string" && signal.reason ? signal.reason : "Operation cancelled.");
  error.name = "AbortError";
  return error;
}

function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolvePromise, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolvePromise, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

const sleep = (ms: number, signal?: AbortSignal) => abortable(new Promise<void>((done) => setTimeout(done, ms)), signal);

/** Variables a Windows program needs to start and find the user's profile. Nothing of Wright's own. */
const ENV_ALLOWED = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "TEMP", "TMP",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES",
  "PROGRAMFILES(X86)", "COMMONPROGRAMFILES", "USERNAME", "USERDOMAIN", "COMPUTERNAME",
  "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE",
]);

export function studioMcpEnvironment(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value !== undefined && ENV_ALLOWED.has(name.toUpperCase())) env[name] = value;
  }
  return env;
}

/** The server's list of open Studio windows, as rows Wright can choose from. */
export function parseStudios(text: string): StudioInstance[] {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  const rows = Array.isArray(parsed) ? parsed : Array.isArray((parsed as { studios?: unknown } | undefined)?.studios) ? (parsed as { studios: unknown[] }).studios : null;
  if (!rows) throw new StudioMcpError("bad_answer", `Studio's MCP server listed its Studio windows in a form Wright cannot read: ${text.slice(0, 200)}`);
  const str = (value: unknown) => typeof value === "string" && value ? value : undefined;
  return rows.flatMap((row): StudioInstance[] => {
    if (!row || typeof row !== "object") return [];
    const item = row as Record<string, unknown>;
    const id = str(item.id);
    if (!id) return [];
    const placeId = Number(item.placeId);
    return [{
      id,
      ...(str(item.name) ? { name: str(item.name) } : {}),
      ...(str(item.mode) ? { mode: str(item.mode) } : {}),
      ...(Number.isSafeInteger(placeId) && placeId > 0 ? { placeId } : {}),
      ...(Number.isSafeInteger(item.universeId) ? { universeId: Number(item.universeId) } : {}),
      ...(typeof item.persistedToCloud === "boolean" ? { persistedToCloud: item.persistedToCloud } : {}),
      ...(str(item.file) ? { file: str(item.file) } : {}),
    }];
  });
}

interface CallResult { content?: Array<{ type?: string; text?: string; mimeType?: string }>; isError?: boolean }

function textOf(result: CallResult | undefined): string {
  return (result?.content ?? []).map((part) => part.type === "text" ? part.text ?? "" : `[${part.type ?? "content"}${part.mimeType ? ` ${part.mimeType}` : ""}]`).join("\n").trim();
}

export class StudioMcpClient {
  private session: Session | null = null;
  private starting: Promise<Session> | null = null;
  private nextId = 1;
  private inFlight = 0;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: StudioMcpOptions) {}

  /** The Studio windows the server can reach. A server that has only just started is given time to find them. */
  studios(signal?: AbortSignal): Promise<StudioInstance[]> {
    return this.busy(async () => {
      let session = await this.start(signal);
      const wait = this.options.discoveryMs ?? 20_000;
      // A server that has been running a while may have missed a Studio opened, or switched on, since it started.
      let stale = Date.now() - session.startedAt >= wait;
      for (;;) {
        const answer = await this.callTool(session, "list_roblox_studios", {}, LIST_TIMEOUT_MS, signal);
        if (!answer.ok) throw new StudioMcpError("bad_answer", `Studio's MCP server could not list the open Studio windows: ${answer.text.slice(0, 300)}`);
        const rows = parseStudios(answer.text);
        if (rows.length) return rows;
        if (stale && this.inFlight === 1) {
          // Nothing else is using it, so ask a fresh one once before saying there is no Studio.
          stale = false;
          this.close();
          session = await this.start(signal);
          continue;
        }
        if (Date.now() - session.startedAt >= wait) return rows;
        await sleep(500, signal);
      }
    });
  }

  /** Call one allow-listed tool. Stopping the run tells the server the request is cancelled. */
  call(name: StudioMcpTool, args: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<StudioMcpAnswer> {
    if (!(STUDIO_MCP_TOOLS as readonly string[]).includes(name)) {
      return Promise.reject(new StudioMcpError("not_allowed", `Wright does not call "${String(name)}" on Studio's MCP server.`));
    }
    return this.busy(async () => this.callTool(await this.start(options.signal), name, args, options.timeoutMs ?? 60_000, options.signal));
  }

  /** Stop the server. The next call starts it again. */
  close(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const session = this.session;
    if (!session) return;
    session.end("Studio's MCP server was closed.");
    session.child.stdin.end();
    session.child.kill();
  }

  private async busy<T>(work: () => Promise<T>): Promise<T> {
    this.inFlight++;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    try {
      return await work();
    } finally {
      if (--this.inFlight === 0 && this.session) {
        this.idleTimer = setTimeout(() => this.close(), this.options.idleMs ?? 5 * 60_000);
        this.idleTimer.unref();
      }
    }
  }

  private start(signal?: AbortSignal): Promise<Session> {
    if (this.session && !this.session.ended) return Promise.resolve(this.session);
    this.starting ??= this.launch().finally(() => { this.starting = null; });
    return abortable(this.starting, signal);
  }

  private async launch(): Promise<Session> {
    const command = await this.options.command();
    if (!command) throw new StudioMcpError("not_set_up", `Studio's MCP server is not set up on this computer. ${STUDIO_MCP_SETUP}`);
    const child = spawn(command.program, command.args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: this.options.env ?? studioMcpEnvironment() });
    const session: Session = {
      child, pending: new Map(), startedAt: Date.now(), ended: null, stderr: "",
      end: (reason) => {
        if (session.ended) return;
        session.ended = reason;
        if (this.session === session) this.session = null;
        for (const waiter of [...session.pending.values()]) waiter.reject(new StudioMcpError("not_running", reason));
        session.pending.clear();
      },
    };
    const said = () => session.stderr.trim() ? ` It said: ${session.stderr.trim().slice(-300)}` : "";
    child.on("error", (error) => session.end(`Studio's MCP server could not start: ${error.message}`));
    child.on("exit", (code, exitSignal) => session.end(`Studio's MCP server stopped (code ${code ?? "none"}${exitSignal ? `, ${exitSignal}` : ""}).${said()}`));
    // A write to a server that has just died must not take the host down with it.
    child.stdin.on("error", () => undefined);
    child.stderr.on("data", (chunk: Buffer) => { session.stderr = (session.stderr + chunk.toString("utf8")).slice(-STDERR_TAIL); });
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => this.onLine(session, line));
    try {
      await this.request(session, "initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "wright", version: "1.0.0" } }, this.options.startTimeoutMs ?? START_TIMEOUT_MS);
    } catch (error) {
      session.end("Studio's MCP server did not finish starting.");
      child.kill();
      throw error;
    }
    this.send(session, { method: "notifications/initialized" });
    session.startedAt = Date.now();
    this.session = session;
    return session;
  }

  private send(session: Session, message: Record<string, unknown>): void {
    if (session.ended || !session.child.stdin.writable) return;
    session.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }

  private onLine(session: Session, line: string): void {
    if (line.length > 4 * 1024 * 1024) {
      session.end("Studio returned too much data. Narrow the request.");
      session.child.kill();
      return;
    }
    let message: { id?: number | string; method?: string; result?: unknown; error?: { code?: number; message?: string } };
    try { message = JSON.parse(line) as typeof message; } catch { return; }
    if (!message || typeof message !== "object") return;
    if (message.method) {
      // The server asking the client for something. Wright answers a ping and offers nothing else.
      if (message.id !== undefined) {
        this.send(session, message.method === "ping" ? { id: message.id, result: {} } : { id: message.id, error: { code: -32601, message: "Wright does not support this request." } });
      }
      return;
    }
    const waiter = typeof message.id === "number" ? session.pending.get(message.id) : undefined;
    if (!waiter) return;
    if (message.error) waiter.reject(new StudioMcpError("bad_answer", `${message.error.message ?? "The server reported an error"} (code ${message.error.code ?? "unknown"})`));
    else waiter.resolve(message.result);
  }

  private request(session: Session, method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (session.ended) return Promise.reject(new StudioMcpError("not_running", session.ended));
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const id = this.nextId++;
    return new Promise<unknown>((resolvePromise, reject) => {
      const settle = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        session.pending.delete(id);
      };
      // Only a tool call may be cancelled; the protocol forbids cancelling initialize.
      const cancel = (reason: string) => { if (method === "tools/call") this.send(session, { method: "notifications/cancelled", params: { requestId: id, reason } }); };
      const onAbort = () => { settle(); cancel("The run was stopped."); reject(abortError(signal!)); };
      const timer = setTimeout(() => {
        settle();
        cancel("Timed out.");
        reject(new StudioMcpError("timeout", `Studio's MCP server did not answer within ${Math.round(timeoutMs / 1000)} seconds.`));
      }, timeoutMs);
      session.pending.set(id, {
        resolve: (value) => { settle(); resolvePromise(value); },
        reject: (error) => { settle(); reject(error); },
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.send(session, { id, method, params });
    });
  }

  private async callTool(session: Session, name: StudioMcpTool, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<StudioMcpAnswer> {
    const result = await this.request(session, "tools/call", { name, arguments: args }, timeoutMs, signal) as CallResult | undefined;
    return { ok: result?.isError !== true, text: textOf(result) };
  }
}

/**
 * The server program named in Studio's launcher. The batch file is read for
 * the path it holds and never run. Its registry fallback uses a variable, so
 * a quoted path with a "%" in it is not a path yet and is skipped.
 */
export function studioMcpProgramIn(launcher: string, exists: (path: string) => boolean = existsSync): string | null {
  for (const match of launcher.matchAll(/"([^"\r\n%]+[\\/]StudioMCP\.exe)"/gi)) {
    const program = match[1]!;
    if (win32.isAbsolute(program) && exists(program)) return program;
  }
  return null;
}

/** Studio's content folder from the registry, which is what the launcher itself falls back to. */
function registryContentFolder(): Promise<string | null> {
  return new Promise((done) => {
    const reg = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
    execFile(reg, ["query", "HKCU\\Software\\Roblox\\RobloxStudio", "/v", "ContentFolder"], { windowsHide: true, timeout: 5_000 }, (error, stdout) => {
      const folder = error ? undefined : /ContentFolder\s+REG_SZ\s+(.+)/.exec(stdout)?.[1]?.trim();
      done(folder || null);
    });
  });
}

/** The real thing. Tests and other platforms get a command of their own, or none. */
export const systemStudioMcp: (() => Promise<StudioMcpCommand | null>) | undefined = process.platform !== "win32" ? undefined : async () => {
  let launcher: string;
  try { launcher = readFileSync(join(process.env.LOCALAPPDATA ?? "", "Roblox", "mcp.bat"), "utf8"); } catch { return null; }
  const listed = studioMcpProgramIn(launcher);
  if (listed) return { program: listed, args: [] };
  // Just after a Studio update the folder the launcher names is gone; it would look here next.
  const content = await registryContentFolder();
  const program = content ? resolve(content, "..", "StudioMCP.exe") : null;
  return program && existsSync(program) ? { program, args: [] } : null;
};
