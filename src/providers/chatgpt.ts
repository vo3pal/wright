import {
  createOpenAIOAuthTransport,
  parseJwtClaims,
  refreshOpenAIOAuthTokens,
} from "@openai-oauth/core";
import {AsyncLocalStorage} from "node:async_hooks";
import {createHash} from "node:crypto";
import {resolveReasoningCapabilities} from "../host/modelReasoning.js";
import { isTextGenerationModel, providerModel } from "./catalog.js";
import { parseJsonEvent, parseSse, providerHeaders, responseStreamError } from "./http.js";
import { advertisedLimits, advertisedModelDetails, advertisedReasoning, enrichModelCatalog, openAiListPricing, openAiModelMetadata } from "./modelMetadata.js";
import { publishedModelFallback } from "./modelCatalogSnapshot.js";
import { nativeCompactionResult } from "./nativeCompaction.js";
import { openAiSpeeds } from "./serviceTiers.js";
import {currentCodexCatalogVersion, codexCatalogVersion} from "./codexCatalogVersion.js";
import { parseCodexHeaders, parseCodexUsage, type UsageReport } from "./usage.js";
import {
  ProviderError,
  emptyUsage,
  type ProviderAdapter,
  type ProviderAdapterConfig,
  type ProviderModel,
  type ProviderRequest,
  type ProviderStreamEvent,
  type ChatGptSession,
  type GeneratedImage,
  type ImageRequest,
} from "./types.js";

const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const REFRESH_MARGIN_MS = 5 * 60 * 1_000;
/** A picture takes about half a minute; this is the point at which waiting longer will not help. */
const IMAGE_TIMEOUT_MS = 4 * 60 * 1_000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const REFRESH_INTERVAL_MS = 55 * 60 * 1_000;

async function publishedRouteCatalog(models: ProviderModel[], signal: AbortSignal, accountReasoning = new Set<string>()): Promise<ProviderModel[]> {
  if (models.every((model) => model.metadata?.scope === "route" && model.metadata.status === "verified" && accountReasoning.has(model.id))) return models;
  const source = "https://raw.githubusercontent.com/openai/codex/main/codex-rs/models-manager/models.json";
  try {
    const response = await fetch(source, {signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]), redirect: "error"});
    if (!response.ok) throw new Error("Catalog unavailable");
    const text = await response.text();
    if (text.length > 2_000_000) throw new Error("Catalog too large");
    const rows = (JSON.parse(text) as {models?: Array<Record<string, unknown>>}).models ?? [];
    return models.map((model) => {
      const raw = rows.find((entry) => entry.slug === model.id);
      if (!accountReasoning.has(model.id) && raw) {
        const reasoning = advertisedReasoning(raw);
        if (reasoning) model = {...model, ...resolveReasoningCapabilities("", reasoning, false)};
      }
      if (model.metadata?.scope === "route" && model.metadata.status === "verified") return model;
      const limits = raw && advertisedLimits(raw, source);
      return limits?.metadata?.status === "verified" ? {...model, ...limits,
        ...advertisedModelDetails(raw!), effectiveContextPercent: limits.effectiveContextPercent ?? 95,
        metadata: {...limits.metadata, status: "stale" as const, diagnostic: "Published Codex specifications; this account did not advertise limits."}}
        : publishedModelFallback(model, true, "Account limits unavailable; using dated Codex specifications where available.");
    });
  } catch (error) {
    signal.throwIfAborted();
    return models.map((model) => model.metadata?.status === "verified" ? model : publishedModelFallback(model, true, "Published Codex catalog lookup failed; account limits unavailable."));
  }
}

interface ResponseEvent {
  type?: string;
  delta?: string;
  output_index?: number;
  item_id?: string;
  summary_index?: number;
  item?: Record<string, unknown>;
  response?: {
    status?: string;
    error?: { code?: string; message?: string } | null;
    incomplete_details?: { reason?: string } | null;
    output?: Array<Record<string, unknown>>;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      total_tokens?: number;
      input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
      output_tokens_details?: { reasoning_tokens?: number };
    };
  };
  code?: string;
  message?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse only the fields the sidecar needs; raw OAuth values never cross into React. */
export function parseChatGptSession(raw: string | null | undefined): ChatGptSession | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return null;
    if (typeof value.accessToken !== "string" || !value.accessToken) return null;
    if (typeof value.accountId !== "string" || !value.accountId) return null;
    if (value.flow === "direct" && (typeof value.clientId !== "string" || !value.clientId || value.clientId === "dynamic_agent_client" || value.subject !== value.accountId)) return null;
    return {
      accessToken: value.accessToken,
      accountId: value.accountId,
      ...(value.flow === "direct" ? {
        flow: "direct" as const, clientId: value.clientId as string, subject: value.subject as string,
        email: typeof value.email === "string" ? value.email : undefined,
        hostId: typeof value.hostId === "string" ? value.hostId : undefined,
        expiresAtMs: typeof value.expiresAtMs === "number" ? value.expiresAtMs : undefined,
        scope: typeof value.scope === "string" ? value.scope : undefined,
      } : {}),
      ...(typeof value.isFedRamp === "boolean" ? { isFedRamp: value.isFedRamp } : {}),
      ...(typeof value.idToken === "string" ? { idToken: value.idToken } : {}),
      ...(typeof value.refreshToken === "string" ? { refreshToken: value.refreshToken } : {}),
      ...(typeof value.lastRefresh === "string" ? { lastRefresh: value.lastRefresh } : {}),
    };
  } catch {
    return null;
  }
}

function needsRefresh(session: ChatGptSession): boolean {
  if (session.expiresAtMs !== undefined && session.expiresAtMs <= Date.now() + REFRESH_MARGIN_MS) return true;
  const claims = parseJwtClaims(session.accessToken);
  if (typeof claims?.exp === "number" && claims.exp * 1_000 <= Date.now() + REFRESH_MARGIN_MS) {
    return true;
  }
  if (session.lastRefresh) {
    const lastRefresh = Date.parse(session.lastRefresh);
    if (Number.isFinite(lastRefresh) && lastRefresh <= Date.now() - REFRESH_INTERVAL_MS) return true;
  }
  return false;
}

function tools(request: ProviderRequest) {
  return request.tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false,
  }));
}

function input(request: ProviderRequest): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (const message of request.messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      items.push({ role: "user", content: message.images?.length
        ? [{ type: "input_text", text: message.content },
          ...message.images.map((image) => ({ type: "input_image", image_url: `data:${image.mediaType};base64,${image.data}` }))]
        : message.content });
      continue;
    }
    if (message.role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: message.tool_call_id ?? "",
        output: message.content,
      });
      continue;
    }
    if (message.provider_items?.provider === "chatgpt" && message.provider_items.model === request.model) {
      items.push(...message.provider_items.items);
      continue;
    }
    for (const detail of message.reasoning_details ?? []) {
      if (detail.type === "openai_reasoning" && detail.item && typeof detail.item === "object") {
        items.push(detail.item as Record<string, unknown>);
      }
    }
    if (message.content) {
      items.push({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: message.content }],
      });
    }
    for (const call of message.tool_calls ?? []) {
      items.push({
        type: "function_call",
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      });
    }
  }
  return items;
}

/**
 * The id ChatGPT keeps a chat's prompt cache under. Codex sends its thread id as
 * `prompt_cache_key` and the `session_id` header; without them each call is routed
 * by its opening tokens alone, which every Wright chat shares, and lands on a
 * server that has none of the chat cached. Derived, so the chat's own id never leaves.
 */
export function chatGptCacheSession(request: Pick<ProviderRequest, "conversationId" | "sessionId">): string {
  const hex = createHash("sha256").update(`wright:${request.conversationId ?? request.sessionId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${(8 | (parseInt(hex[16]!, 16) & 3)).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const TURN_STATE_HEADER = "x-codex-turn-state";

function body(request: ProviderRequest, direct = false): Record<string, unknown> {
  const system = request.messages.find((message) => message.role === "system")?.content;
  const inputItems = input(request);
  // Reconstructed calls also need their namespace after history repair.
  const providerInput = direct ? inputItems.map((item) => item.type === "function_call" && !item.namespace ? { ...item, namespace: "wright" } : item) : inputItems;
  const result: Record<string, unknown> = {
    model: request.model,
    input: providerInput,
    tools: direct && request.tools.length ? [{ type: "namespace", name: "wright", description: "Wright's local Roblox Studio tools.", tools: tools(request) }] : tools(request),
    stream: true,
    store: false,
    include: ["reasoning.encrypted_content"],
    prompt_cache_key: chatGptCacheSession(request),
  };
  if (system) result.instructions = system;
  // Subscription inference rejects output-limit and sampling parameters.
  if (request.reasoningEffort && request.configureReasoningEffort) {
    result.reasoning = { effort: request.reasoningEffort, summary: "auto" };
  }
  // Codex uses an absent tier for Standard. Direct plan use can reject overrides.
  if (request.serviceTier && request.serviceTier !== "default") result.service_tier = request.serviceTier;
  return result;
}

function finishReason(event: ResponseEvent, sawToolCall: boolean): string {
  const reason = event.response?.incomplete_details?.reason;
  if (reason === "max_output_tokens") return "length";
  if (reason === "content_filter") return "content_filter";
  if (event.response?.status !== "completed") return "error";
  return sawToolCall ? "tool_calls" : "stop";
}

/** The account has used up its plan's allowance, as opposed to sending requests too quickly. */
export function isPlanUsageLimit(code: string | undefined, message: string): boolean {
  return code === "usage_limit_reached" || /usage limit (?:has been )?reached/i.test(message);
}

async function errorMessage(response: Response): Promise<{ message: string; code?: string }> {
  const text = await response.text();
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      const nested = isRecord(parsed.error) ? parsed.error : parsed;
      const message = typeof nested.message === "string"
        ? nested.message
        : typeof nested.detail === "string"
          ? nested.detail
          : undefined;
      // ChatGPT names some failures only in `type` (a plan's usage limit is one).
      const named = nested.code ?? nested.type;
      const code = typeof named === "string" || typeof named === "number"
        ? String(named)
        : undefined;
      if (message) return { message, code };
    }
  } catch {
    // Use the provider-specific status message below when the response is not JSON.
  }
  if (response.status === 401 || response.status === 403) return { message: "ChatGPT rejected the connected account." };
  if (response.status === 429) return { message: "ChatGPT is rate limiting this account." };
  if (response.status >= 500) return { message: "ChatGPT is temporarily unavailable." };
  return { message: "ChatGPT rejected the request." };
}

export class ChatGptOAuthAdapter implements ProviderAdapter {
  private readonly compactionUnavailable = new Set<string>();
  readonly id = "chatgpt" as const;
  readonly displayName: string;
  private session: ChatGptSession | null;
  private persistencePending = false;
  private previousAccessToken = "";
  private readonly transport: ReturnType<typeof createOpenAIOAuthTransport>;
  private readonly transportSignals = new AsyncLocalStorage<AbortSignal>();
  private refreshTask: Promise<void> | null = null;
  private readonly persistSession?: ProviderAdapterConfig["persistOAuthSession"];
  /** Plan limits that came with the last model response, if ChatGPT sent them. */
  private observedUsage: UsageReport | null = null;
  /** ChatGPT's sticky-routing token for each chat's current run, sent back on the run's later calls as Codex does. */
  private readonly turnStates = new Map<string, {turnId: string; state: string}>();

  constructor(config: ProviderAdapterConfig) {
    this.displayName = config.displayName;
    this.session = config.oauthSession ?? parseChatGptSession(config.apiKey);
    this.persistSession = config.persistOAuthSession;
    this.transport = createOpenAIOAuthTransport({
      auth: async () => this.getSession(),
      responsesState: false,
      get codexVersion() {return currentCodexCatalogVersion();},
      fetch: (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const signals = [init?.signal, this.transportSignals.getStore()].filter((value): value is AbortSignal => !!value);
        // The OAuth transport performs hidden model lookups while preparing
        // inference. Those must inherit cancellation and have a short deadline.
        if (url.pathname.endsWith("/models") || url.hostname === "registry.npmjs.org") signals.push(AbortSignal.timeout(5000));
        return fetch(input, {...init, ...(signals.length ? {signal: AbortSignal.any(signals)} : {})});
      },
    });
  }

  private async getSession(): Promise<ChatGptSession> {
    if (!this.session) {
      throw new ProviderError({
        provider: this.id,
        message: "Connect a ChatGPT account in Settings before sending a task.",
        retryable: false,
      });
    }
    if (this.persistencePending || (needsRefresh(this.session) && this.session.refreshToken)) {
      if (!this.refreshTask) this.refreshTask = this.refreshSession().finally(() => { this.refreshTask = null; });
      await this.refreshTask;
    }
    return this.session;
  }

  private async refreshSession(): Promise<void> {
    if (!this.session?.refreshToken) return;
    if (!this.persistencePending) {
      try {
        const previousAccessToken = this.session.accessToken;
        const refreshed = this.session.flow === "direct"
          ? await this.refreshDirect(this.session)
          : await refreshOpenAIOAuthTokens({ refreshToken: this.session.refreshToken });
        this.session = {
          ...this.session,
          accessToken: refreshed.accessToken,
          accountId: refreshed.accountId ?? this.session.accountId,
          refreshToken: refreshed.refreshToken ?? this.session.refreshToken,
          ...("idToken" in refreshed && refreshed.idToken ? { idToken: refreshed.idToken } : {}),
          isFedRamp: this.session.isFedRamp || ("isFedRamp" in refreshed && refreshed.isFedRamp),
          lastRefresh: new Date().toISOString(),
          ...("expiresAtMs" in refreshed ? { expiresAtMs: refreshed.expiresAtMs as number, scope: refreshed.scope as string } : {}),
        };
        this.persistencePending = true;
        this.previousAccessToken = previousAccessToken;
      } catch {
        const claims = parseJwtClaims(this.session.accessToken);
        const expired = (typeof claims?.exp === "number" && claims.exp * 1_000 <= Date.now()) || (this.session.expiresAtMs !== undefined && this.session.expiresAtMs <= Date.now());
        if (expired) {
          throw new ProviderError({
            provider: this.id,
            message: "The ChatGPT sign-in expired. Reconnect the account in Settings.",
            retryable: false,
            code: "oauth_expired",
          });
        }
        // A still-valid access token can finish the current run even when a
        // refresh endpoint is temporarily unavailable.
      }
    }
    if (!this.persistencePending) return;
    if (this.persistSession) {
      try { await this.persistSession(this.session, this.previousAccessToken); }
      catch { throw new ProviderError({ provider: this.id, code: "oauth_persistence_failed", message: "Could not save the renewed ChatGPT session. Reconnect in Settings.", retryable: false }); }
    }
    this.persistencePending = false;
    this.previousAccessToken = "";
  }

  /**
   * The plan's 5-hour and weekly limits, from the endpoint Codex's own status
   * screen reads. The token goes to chatgpt.com only and redirects are
   * refused. When the endpoint does not answer, the limits that came with the
   * last model response are used instead.
   */
  async usage(signal: AbortSignal): Promise<UsageReport | null> {
    if (!this.session) return null;
    let note: string;
    try {
      const session = await this.getSession();
      const response = await fetch(CODEX_USAGE_URL, {
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        headers: { Authorization: `Bearer ${session.accessToken}`, "ChatGPT-Account-Id": session.accountId, Accept: "application/json" },
      });
      if (response.ok) {
        const text = await response.text();
        const report = text.length < 200_000 ? parseCodexUsage(JSON.parse(text)) : null;
        if (report) return report;
        note = "ChatGPT answered without plan limits.";
      } else {
        note = response.status === 401 || response.status === 403
          ? "ChatGPT did not share plan limits with this sign-in."
          : `ChatGPT's usage page answered ${response.status}.`;
      }
    } catch (error) {
      if (signal.aborted) throw error;
      note = "ChatGPT's usage page could not be reached.";
    }
    return this.observedUsage ? { ...this.observedUsage, note: `${note} Showing the limits from your last run.` } : { windows: [], source: "live", note };
  }

  /** Pictures come from the Codex route of a ChatGPT sign-in; a direct API session has no such route. */
  canGenerateImages(): boolean {
    return !!this.session && this.session.flow !== "direct";
  }

  /**
   * One picture on the plan's own image allowance, which ChatGPT counts apart
   * from chat (a one-day window). The limits that come back here describe that
   * allowance, so they are returned to the caller and never mixed into the
   * chat limits the account button shows.
   */
  async generateImage(request: ImageRequest, signal: AbortSignal): Promise<GeneratedImage> {
    if (!this.canGenerateImages()) {
      throw new ProviderError({ provider: this.id, code: "images_unavailable", retryable: false, message: "Image generation needs a ChatGPT subscription sign-in." });
    }
    const body: Record<string, unknown> = { prompt: request.prompt, size: request.size };
    if (request.background === "transparent") body.background = "transparent";
    let init: RequestInit;
    if (request.references?.length) {
      const form = new FormData();
      for (const [key, value] of Object.entries(body)) form.set(key, String(value));
      for (const reference of request.references) form.append("image", new Blob([new Uint8Array(reference.bytes)], { type: reference.mediaType }), reference.name);
      init = { method: "POST", body: form };
    } else {
      init = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    }
    const deadline = AbortSignal.timeout(IMAGE_TIMEOUT_MS);
    const combined = AbortSignal.any([signal, deadline]);
    let response: Response;
    try {
      await this.getSession();
      response = await this.transportSignals.run(combined, () => this.transport.request(request.references?.length ? "/images/edits" : "/images/generations", { ...init, signal: combined }));
    } catch (error) {
      if (error instanceof ProviderError || signal.aborted) throw error;
      throw new ProviderError({ provider: this.id, retryable: true, code: deadline.aborted ? "request_timeout" : undefined,
        message: deadline.aborted ? "ChatGPT did not return a picture in time." : error instanceof Error ? error.message : String(error) });
    }
    const report = /^imagegen/i.test(response.headers.get("x-codex-active-limit") ?? "") ? parseCodexHeaders(response.headers) : null;
    const window = report?.windows[0];
    const limit = window ? { usedPercent: window.usedPercent, resetsAt: window.resetsAt } : undefined;
    if (!response.ok) {
      const detail = await errorMessage(response);
      const usedUp = response.status === 429;
      const reset = limit?.resetsAt ? ` It resets ${new Date(limit.resetsAt).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" })}.` : "";
      throw new ProviderError({ provider: this.id, status: response.status, retryable: false,
        code: usedUp ? "image_limit_reached" : detail.code,
        requestId: response.headers.get("x-request-id") ?? undefined,
        message: usedUp ? `ChatGPT's image allowance for this plan is used up.${reset} (${detail.message})` : detail.message });
    }
    const text = await response.text();
    let picture: unknown;
    try { picture = (JSON.parse(text) as { data?: Array<{ b64_json?: unknown }> }).data?.[0]?.b64_json; } catch { picture = undefined; }
    if (typeof picture !== "string" || picture.length === 0 || picture.length > MAX_IMAGE_BYTES * 1.4) {
      throw new ProviderError({ provider: this.id, retryable: false, code: "image_missing", message: "ChatGPT answered without a picture." });
    }
    return { bytes: Buffer.from(picture, "base64"), ...(limit ? { limit } : {}) };
  }

  private async refreshDirect(session: ChatGptSession) {
    const response = await fetch("https://auth.openai.com/api/accounts/oauth/token", {
      method: "POST", signal: AbortSignal.timeout(15_000),
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: session.clientId!, refresh_token: session.refreshToken!, resource: "https://api.openai.com/v1" }),
    });
    if (!response.ok) throw new Error("Could not renew the ChatGPT session.");
    const raw = await response.json() as Record<string, unknown>;
    if (typeof raw.access_token !== "string" || !raw.access_token) throw new Error("Missing access token.");
    const scope = typeof raw.scope === "string" ? raw.scope : session.scope;
    if (!scope?.split(/\s+/).includes("chatgpt.tokens.use.direct")) throw new Error("ChatGPT plan permission is missing.");
    return { accessToken: raw.access_token, accountId: session.accountId,
      refreshToken: typeof raw.refresh_token === "string" ? raw.refresh_token : session.refreshToken,
      expiresAtMs: Date.now() + (typeof raw.expires_in === "number" ? raw.expires_in : 3600) * 1000, scope };
  }

  private async request(path: string, request: ProviderRequest, init: RequestInit): Promise<Response> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(`${this.displayName} did not start a response in time.`), request.timeoutMs);
    timer.unref?.();
    const callerSignal = init.signal ?? new AbortController().signal;
    const signal = AbortSignal.any([callerSignal, timeout.signal]);
    try {
      const session = await this.getSession();
      const response = session.flow === "direct"
        ? await fetch(`https://api.openai.com/v1${path}`, { ...init, signal, headers: providerHeaders(Object.fromEntries(new Headers(init.headers)), { Authorization: `Bearer ${session.accessToken}`, "Content-Type": "application/json" }) })
        : await this.transportSignals.run(signal, () => this.transport.request(path, { ...init, signal }));
      if (response.ok) {
        this.observedUsage = parseCodexHeaders(response.headers) ?? this.observedUsage;
        return response;
      }
      const detail = await errorMessage(response);
      // A plan's usage limit lifts in hours, not seconds: asking again at once only repeats the refusal.
      const planLimit = response.status === 429 && isPlanUsageLimit(detail.code, detail.message);
      throw new ProviderError({
        provider: this.id,
        status: response.status,
        code: planLimit ? "usage_limit_reached" : detail.code,
        requestId: response.headers.get("x-request-id") ?? undefined,
        message: detail.message,
        ...(planLimit ? { retryable: false } : {}),
      });
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      if (callerSignal.aborted) throw error;
      if (timeout.signal.aborted) {
        throw new ProviderError({
          provider: this.id,
          code: "request_timeout",
          message: `${this.displayName} did not start a response in time.`,
          retryable: true,
        });
      }
      throw new ProviderError({
        provider: this.id,
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  /** What Codex sends so ChatGPT keeps every call of a chat on the server that holds its cache. */
  private routingHeaders(request: ProviderRequest): Record<string, string> {
    if (this.session?.flow === "direct") return {};
    const session = chatGptCacheSession(request);
    const turn = this.turnStates.get(session);
    return {"session_id": session, "session-id": session, "thread_id": session, "thread-id": session, "x-client-request-id": session,
      ...(turn && request.turnId && turn.turnId === request.turnId ? {[TURN_STATE_HEADER]: turn.state} : {})};
  }

  private rememberTurnState(request: ProviderRequest, response: Response): void {
    const state = response.headers.get(TURN_STATE_HEADER);
    if (!state || !request.turnId) return;
    const session = chatGptCacheSession(request);
    if (this.turnStates.get(session)?.turnId === request.turnId) return;
    this.turnStates.delete(session);
    this.turnStates.set(session, {turnId: request.turnId, state});
    if (this.turnStates.size > 64) this.turnStates.delete(this.turnStates.keys().next().value!);
  }

  async *stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderStreamEvent> {
    const response = await this.request("/responses", request, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(request.headers ?? {}), ...this.routingHeaders(request) },
      body: JSON.stringify(body(request, this.session?.flow === "direct")),
      signal,
    });
    this.rememberTurnState(request, response);
    const argumentIndexes = new Set<number>();
    const reasoningItems = new Set<string>();
    const outputItems = new Map<number, Record<string, unknown>>();
    let sawToolCall = false;
    let finished = false;
    let reasoningSection: string | null = null;

    for await (const frame of parseSse(response)) {
      if (frame.data.trim() === "[DONE]") break;
      const event = parseJsonEvent<ResponseEvent>(this.id, frame.data);
      const type = event.type ?? frame.event;
      yield { type: "activity" };
      if (type === "response.output_item.done" && event.item) outputItems.set(event.output_index ?? outputItems.size, event.item);
      if (type === "error" || type === "response.failed") {
        throw responseStreamError(this.id, "ChatGPT", event, response);
      }
      if (type === "response.output_text.delta" && event.delta) {
        yield { type: "text_delta", text: event.delta };
      } else if ((type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") && event.delta) {
        const section = `${type}:${event.item_id ?? event.output_index ?? 0}:${event.summary_index ?? 0}`;
        const separator = reasoningSection !== null && reasoningSection !== section ? "\n\n" : "";
        reasoningSection = section;
        yield { type: "reasoning_delta", text: separator + event.delta };
      } else if (type === "response.output_item.added" && event.item?.type === "function_call") {
        sawToolCall = true;
        yield {
          type: "tool_call_delta",
          index: event.output_index ?? 0,
          id: typeof event.item.call_id === "string" ? event.item.call_id : undefined,
          name: typeof event.item.name === "string" ? event.item.name : undefined,
        };
      } else if (type === "response.function_call_arguments.delta" && event.delta) {
        const index = event.output_index ?? 0;
        argumentIndexes.add(index);
        yield { type: "tool_call_delta", index, arguments: event.delta };
      } else if (type === "response.output_item.done" && event.item?.type === "function_call") {
        sawToolCall = true;
        const index = event.output_index ?? 0;
        if (!argumentIndexes.has(index) && typeof event.item.arguments === "string") {
          yield { type: "tool_call_delta", index, arguments: event.item.arguments };
        }
      } else if (type === "response.output_item.done" && event.item?.type === "reasoning") {
        const itemId = typeof event.item.id === "string" ? event.item.id : JSON.stringify(event.item);
        if (!reasoningItems.has(itemId)) {
          reasoningItems.add(itemId);
          yield { type: "reasoning_detail", detail: { type: "openai_reasoning", item: event.item } };
        }
      } else if (type === "response.completed" || type === "response.incomplete") {
        yield { type: "continuation", items: event.response?.output ?? [...outputItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item) };
        const raw = event.response?.usage;
        if (raw) {
          yield {
            type: "usage",
            usage: {
              ...emptyUsage(),
              promptTokens: raw.input_tokens ?? 0,
              completionTokens: raw.output_tokens ?? 0,
              cachedTokens: raw.input_tokens_details?.cached_tokens ?? 0,
              cacheWriteTokens: raw.input_tokens_details?.cache_write_tokens ?? 0,
              reasoningTokens: raw.output_tokens_details?.reasoning_tokens ?? 0,
              totalTokens: raw.total_tokens ?? 0,
            },
          };
        }
        for (const item of event.response?.output ?? []) {
          if (item.type !== "reasoning") continue;
          const itemId = typeof item.id === "string" ? item.id : JSON.stringify(item);
          if (!reasoningItems.has(itemId)) {
            reasoningItems.add(itemId);
            yield { type: "reasoning_detail", detail: { type: "openai_reasoning", item } };
          }
        }
        yield { type: "finish", reason: finishReason(event, sawToolCall) };
        finished = true;
      }
    }
    if (!finished) yield { type: "finish", reason: null };
  }

  async listModels(signal: AbortSignal): Promise<ProviderModel[]> {
    // The compatibility transport synthesizes an ID-only /models response.
    // Versioned discovery passes through the original route catalog instead.
    const path = this.session?.flow === "direct" ? "/models" : `/models?client_version=${encodeURIComponent(await codexCatalogVersion(signal))}`;
    const response = await this.request(path, {
      model: "",
      messages: [],
      tools: [],
      timeoutMs: 15_000,
      configureReasoningEffort: false,
      sessionId: "model-catalog",
    }, { headers: { Accept: "application/json" }, signal });
    const body = await response.json() as {
      data?: Array<Record<string, unknown> & { id?: string; created?: number; owned_by?: string }>;
      models?: Array<Record<string, unknown> & { slug?: string; display_name?: string; visibility?: string }>;
    };
    const models = Array.isArray(body.models) ? body.models.flatMap((raw) =>
      raw.slug && raw.visibility === "list" ? [providerModel(this.id, this.displayName, raw.slug, { name: raw.display_name,
        ...openAiSpeeds(raw),
        ...advertisedLimits(raw, "ChatGPT account model catalog"), ...advertisedModelDetails(raw), reasoning: advertisedReasoning(raw) })] : []) : (body.data ?? []).flatMap((raw) =>
      raw.id && isTextGenerationModel(raw.id)
        ? [providerModel(this.id, this.displayName, raw.id, {
            ...openAiSpeeds(raw),
            ...advertisedLimits(raw, "ChatGPT account model catalog"),
            ...advertisedModelDetails(raw),
            reasoning: advertisedReasoning(raw),
            createdAt: typeof raw.created === "number" ? raw.created * 1_000 : null,
          })]
        : [],
    );
    if (!models.length) throw new ProviderError({provider: this.id, code: "empty_model_catalog", message: "ChatGPT returned no available text models. Refresh the model catalog or reconnect the account.", retryable: false});
    const catalog = await (this.session?.flow === "direct" ? enrichModelCatalog(models, (model, lookupSignal) => this.getModel(model, lookupSignal), signal)
      : publishedRouteCatalog(models, signal, new Set([...(body.models ?? []), ...(body.data ?? [])]
        .filter((raw) => advertisedReasoning(raw) !== undefined).map((raw) => String(raw.slug ?? raw.id)))));
    // A plan has no rates of its own; the API's are carried beside it for comparison.
    return openAiListPricing(catalog, signal);
  }

  async getModel(model: ProviderModel, signal: AbortSignal): Promise<ProviderModel> {
    if (model.metadata?.scope === "route" && model.metadata.status === "verified") return model;
    if (this.session?.flow === "direct") {
      const enriched = await openAiModelMetadata(model, signal);
      return {...enriched, pricing: model.pricing}; // API rates do not describe subscription billing.
    }
    return (await publishedRouteCatalog([model], signal))[0]!;
  }
  requestInput(request: ProviderRequest): unknown { return body(request, this.session?.flow === "direct"); }

  async countInputTokens(request: ProviderRequest, signal: AbortSignal): Promise<number | undefined> {
    if (this.session?.flow !== "direct") return undefined;
    const wire = body(request, true);
    const response = await this.request("/responses/input_tokens", {...request, timeoutMs: 10_000}, {method: "POST", signal,
      body: JSON.stringify({model: request.model, input: wire.input, instructions: wire.instructions, tools: wire.tools})});
    const raw = await response.json() as {input_tokens?: number};
    return typeof raw.input_tokens === "number" && raw.input_tokens >= 0 ? raw.input_tokens : undefined;
  }

  async compact(request: ProviderRequest, signal: AbortSignal) {
    if (this.session?.flow !== "direct" || this.compactionUnavailable.has(request.model)) return undefined;
    const wire = body(request, true);
    try {
      const response = await this.request("/responses/compact", {...request, timeoutMs: 60_000}, {method: "POST", signal,
        body: JSON.stringify({model: request.model, input: wire.input, instructions: wire.instructions})});
      return nativeCompactionResult(await response.json());
    } catch (error) {
      if (error instanceof ProviderError && [403, 404, 405, 501].includes(error.status ?? 0)) {this.compactionUnavailable.add(request.model); return undefined;}
      throw error;
    }
  }
}
