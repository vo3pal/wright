/**
 * Wright's tools as an MCP server over HTTP, for a CLI agent (Claude Code)
 * that the host started for one run. The CLI brings its own model and loop;
 * this is the only door through which it reaches Studio.
 *
 * The server listens on 127.0.0.1 only, on a port the system picks. Every run
 * registers a session and gets a fresh random token; a request without a live
 * token gets nothing. Requests that come from a web page are refused outright:
 * a browser always names the page in `Origin`, and a CLI never sends it. The
 * `Host` header must be this server's own address, which stops a page from
 * reaching it under another name (DNS rebinding).
 *
 * Only the Streamable HTTP subset a tool-only server needs is implemented:
 * POST with one JSON-RPC message, answered as JSON, or as an event stream for
 * a tool call so a call that waits on the user's approval stays alive.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { toProviderTool } from "../agent/toolSchema.js";
import type { Tool, ToolImage } from "../agent/types.js";

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_IMAGES_PER_RESULT = 4;
const KEEPALIVE_MS = 10_000;
const PATH = "/mcp";

export interface ToolCallOutcome {
  text: string;
  isError: boolean;
  images?: ToolImage[];
}

/** One run's view of the tools. */
export interface ToolSession {
  /** Shown to the client as the server's name. */
  name: string;
  tools: Tool[];
  /**
   * Run one call. `signal` aborts when the client goes away mid-call. `meta`
   * is what the client attached to the request (`_meta`), such as its own id
   * for the call; treat it as a hint, never as authority.
   */
  call(name: string, args: unknown, signal: AbortSignal, meta: Record<string, unknown>): Promise<ToolCallOutcome>;
  /** Sent once to the client as general guidance. */
  instructions?: string;
  /** Declarations to list in place of a tool's own description, by tool name (Antigravity's shortened ones). */
  descriptions?: ReadonlyMap<string, string>;
}

export interface ToolSessionHandle {
  /** Address the client connects to, e.g. http://127.0.0.1:53111/mcp. */
  url: string;
  /** Bearer token for this session only. Never log it. */
  token: string;
  /** Stop serving this session and abort its calls in flight. */
  close(): void;
}

interface LiveSession {
  session: ToolSession;
  tokenHash: Buffer;
  /** Calls that change something run one at a time, in arrival order. */
  queue: Promise<unknown>;
  inFlight: Set<AbortController>;
}

const hashToken = (token: string): Buffer => createHash("sha256").update(token).digest();

function toolListing(tools: Tool[], descriptions?: ReadonlyMap<string, string>): unknown[] {
  return tools.map((tool) => {
    const schema = toProviderTool(tool);
    return {
      name: schema.name,
      description: descriptions?.get(schema.name) ?? schema.description,
      inputSchema: schema.parameters,
      // Clients run read-only tools side by side and everything else in order.
      annotations: { readOnlyHint: tool.readOnly === true },
    };
  });
}

export class ToolServer {
  private server: Server | null = null;
  private starting: Promise<void> | null = null;
  private port = 0;
  private readonly sessions = new Map<string, LiveSession>();

  /** `keepaliveMs` is how often a waiting tool call tells its client it is still alive. */
  constructor(private readonly keepaliveMs = KEEPALIVE_MS) {}

  /** The port in use, or 0 before the first session. */
  get listeningPort(): number {
    return this.port;
  }

  private start(): Promise<void> {
    if (this.server) return Promise.resolve();
    return this.starting ??= new Promise<void>((resolve, reject) => {
      const server = createServer((request, response) => {
        this.handle(request, response).catch(() => {
          if (!response.headersSent) response.writeHead(500);
          response.end();
        });
      });
      // A tool call can wait a long time on an approval; nothing here may cut it short.
      server.requestTimeout = 0;
      server.headersTimeout = 30_000;
      server.keepAliveTimeout = 60_000;
      server.once("error", (error) => { this.starting = null; reject(error); });
      server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
        this.port = (server.address() as AddressInfo).port;
        this.server = server;
        this.starting = null;
        resolve();
      });
    });
  }

  /** Offer `session` to one client until the returned handle is closed. */
  async register(session: ToolSession): Promise<ToolSessionHandle> {
    await this.start();
    const token = randomBytes(32).toString("base64url");
    const tokenHash = hashToken(token);
    const key = tokenHash.toString("hex");
    const live: LiveSession = { session, tokenHash, queue: Promise.resolve(), inFlight: new Set() };
    this.sessions.set(key, live);
    return {
      url: `http://127.0.0.1:${this.port}${PATH}`,
      token,
      close: () => {
        if (this.sessions.get(key) !== live) return;
        this.sessions.delete(key);
        for (const controller of live.inFlight) controller.abort(new Error("The run ended."));
      },
    };
  }

  async close(): Promise<void> {
    for (const live of this.sessions.values()) for (const controller of live.inFlight) controller.abort(new Error("The host is shutting down."));
    this.sessions.clear();
    const server = this.server;
    this.server = null;
    this.port = 0;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private authenticate(request: IncomingMessage): LiveSession | null {
    const header = request.headers.authorization;
    const match = typeof header === "string" ? /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(header) : null;
    if (!match) return null;
    const presented = hashToken(match[1]!);
    const live = this.sessions.get(presented.toString("hex"));
    // The map found it by hash; compare again in constant time rather than trust the lookup alone.
    return live && timingSafeEqual(live.tokenHash, presented) ? live : null;
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const plain = (status: number, message: string, headers: Record<string, string> = {}) => {
      response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers });
      response.end(message);
    };
    // A page in a browser must never reach the tools, whatever else it presents.
    if (request.headers.origin !== undefined) return plain(403, "Requests from web pages are not accepted.");
    const host = String(request.headers.host ?? "").toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return plain(403, "Unexpected Host header.");
    if ((request.url ?? "").split("?")[0] !== PATH) return plain(404, "Not found.");
    const live = this.authenticate(request);
    if (!live) return plain(401, "A valid session token is required.", { "WWW-Authenticate": "Bearer" });
    // No server-initiated stream and no session to delete: POST is the whole interface.
    if (request.method !== "POST") return plain(405, "Use POST.", { Allow: "POST" });
    if (!/^application\/json\b/i.test(String(request.headers["content-type"] ?? ""))) return plain(415, "Send application/json.");

    const declared = Number(request.headers["content-length"]);
    // The body is never read, so the connection cannot be reused: say so and drop it.
    const tooLarge = () => {
      plain(413, "Request too large.", { Connection: "close" });
      request.destroy();
    };
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return tooLarge();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY_BYTES) return tooLarge();
      chunks.push(chunk as Buffer);
    }

    const json = (body: unknown, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(body));
    };
    let message: { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    try {
      message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
    }
    if (!message || typeof message !== "object" || Array.isArray(message) || typeof message.method !== "string") {
      // A lone response or a batch: nothing this server asked for or supports.
      return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Send one JSON-RPC request per POST." } }, 400);
    }
    const id = message.id;
    const isRequest = typeof id === "string" || typeof id === "number";
    if (!isRequest) {
      // Notifications (initialized, cancelled) need no answer.
      response.writeHead(202);
      response.end();
      return;
    }
    const reply = (result: unknown) => json({ jsonrpc: "2.0", id, result });
    const fail = (code: number, text: string) => json({ jsonrpc: "2.0", id, error: { code, message: text } });
    const params = message.params && typeof message.params === "object" ? message.params as Record<string, unknown> : {};

    switch (message.method) {
      case "initialize": {
        const wanted = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return reply({
          protocolVersion: PROTOCOL_VERSIONS.includes(wanted) ? wanted : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: live.session.name, version: "1" },
          ...(live.session.instructions ? { instructions: live.session.instructions } : {}),
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: toolListing(live.session.tools, live.session.descriptions) });
      case "tools/call": {
        if (typeof params.name !== "string") return fail(-32602, "tools/call needs a tool name.");
        const meta = params._meta && typeof params._meta === "object" && !Array.isArray(params._meta) ? params._meta as Record<string, unknown> : {};
        return this.callTool(live, id as string | number, params.name, params.arguments, meta, response);
      }
      default:
        return fail(-32601, `Method not found: ${message.method}`);
    }
  }

  /** Answer one tool call as an event stream, with comments that keep the connection open while it runs. */
  private async callTool(
    live: LiveSession,
    id: string | number,
    name: string,
    args: unknown,
    meta: Record<string, unknown>,
    response: ServerResponse,
  ): Promise<void> {
    const controller = new AbortController();
    live.inFlight.add(controller);
    // The client closing the connection before the answer means it gave up on the call.
    const onClose = () => { if (!response.writableEnded) controller.abort(new Error("The client disconnected.")); };
    response.on("close", onClose);
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    response.write(": started\n\n");
    // A client that asked for progress counts these as activity; the comment keeps any proxy awake too.
    const progressToken = typeof meta.progressToken === "string" || typeof meta.progressToken === "number" ? meta.progressToken : undefined;
    let ticks = 0;
    const keepalive = setInterval(() => {
      if (response.writableEnded) return;
      response.write(progressToken === undefined ? ": waiting\n\n"
        : `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: ++ticks } })}\n\n`);
    }, this.keepaliveMs);

    const tool = live.session.tools.find((candidate) => candidate.name === name);
    const run = () => controller.signal.aborted
      ? Promise.resolve<ToolCallOutcome>({ text: "The call was cancelled before it started.", isError: true })
      : live.session.call(name, args, controller.signal, meta);
    let outcome: ToolCallOutcome;
    try {
      if (tool?.readOnly === true) {
        outcome = await run();
      } else {
        // Changes keep the order the model asked for, even if the client sends them together.
        const turn = live.queue.then(run, run);
        live.queue = turn.catch(() => undefined);
        outcome = await turn;
      }
    } catch (error) {
      outcome = { text: error instanceof Error ? error.message : String(error), isError: true };
    } finally {
      clearInterval(keepalive);
      live.inFlight.delete(controller);
      response.off("close", onClose);
    }
    if (response.writableEnded || response.destroyed) return;
    const content: unknown[] = [{ type: "text", text: outcome.text }];
    for (const image of (outcome.images ?? []).slice(0, MAX_IMAGES_PER_RESULT)) {
      content.push({ type: "image", data: image.data, mimeType: image.mediaType });
    }
    response.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { content, isError: outcome.isError } })}\n\n`);
    response.end();
  }
}
