import { positiveLimit } from "../host/modelBudget.js";
import type { ProviderModel } from "./types.js";
import { isReasoningEffort, resolveReasoningCapabilities, type ReasoningCatalogMetadata } from "../host/modelReasoning.js";
import { publishedModelFallback } from "./modelCatalogSnapshot.js";
import { joinUrl, providerFetch, providerHeaders } from "./http.js";
import type { ProviderAdapterConfig } from "./types.js";

type Row = Record<string, unknown>;
const object = (value: unknown): Row => value && typeof value === "object" ? value as Row : {};
const firstLimit = (...values: unknown[]) => values.map(positiveLimit).find((value) => value !== undefined) ?? null;

/** Optional enrichment is bounded for the whole catalog, including slow or
 * unavailable documentation. A failed lookup cannot discard account discovery. */
export async function enrichModelCatalog(models: ProviderModel[], lookup: (model: ProviderModel, signal: AbortSignal) => Promise<ProviderModel>, signal: AbortSignal): Promise<ProviderModel[]> {
  const deadline = AbortSignal.timeout(8_000);
  const lookupSignal = AbortSignal.any([signal, deadline]);
  const enriched = [...models];
  let next = 0;
  await Promise.all(Array.from({length: Math.min(4, models.length)}, async () => {
    while (next < models.length) {
      signal.throwIfAborted();
      const index = next++, model = models[index]!;
      if (model.metadata?.status === "verified" || deadline.aborted) continue;
      try { enriched[index] = await lookup(model, lookupSignal); }
      catch { signal.throwIfAborted(); }
    }
  }));
  return enriched;
}

/** Route-advertised modalities and pricing; omitted capabilities stay unknown. */
export function advertisedModelDetails(raw: Row): Pick<ProviderModel, "inputModalities" | "outputModalities" | "pricing"> {
  raw = {...object(raw.model_info), ...raw};
  const architecture = object(raw.architecture), capabilities = object(raw.capabilities), pricing = object(raw.pricing);
  const modalities = (value: unknown, fallback: string[]) => Array.isArray(value) && value.every((entry) => typeof entry === "string") ? value as string[] : fallback;
  const price = (value: unknown, perToken = false) => {
    const amount = typeof value === "number" || typeof value === "string" && value.trim() ? Number(value) : NaN;
    return Number.isFinite(amount) && amount >= 0 ? amount * (perToken ? 1_000_000 : 1) : null;
  };
  return {
    inputModalities: modalities(architecture.input_modalities ?? raw.input_modalities,
      ["text", ...(object(capabilities.image_input).supported === true || capabilities.vision === true ? ["image"] : []), ...(object(capabilities.pdf_input).supported === true ? ["file"] : [])]),
    outputModalities: modalities(architecture.output_modalities ?? raw.output_modalities, ["text"]),
    pricing: {promptPer1M: price(pricing.prompt ?? raw.input_cost_per_token, true),
      completionPer1M: price(pricing.completion ?? raw.output_cost_per_token, true),
      cachedPromptPer1M: price(pricing.input_cache_read ?? raw.cache_read_input_token_cost, true)},
  };
}

/** Optional exact provider:model overrides for private gateways and unpublished models. */
export function configuredModelMetadata(provider: string, model: ProviderModel, raw = process.env.MODEL_METADATA_OVERRIDES): ProviderModel {
  if (!raw?.trim()) return model;
  const entry = object(object(JSON.parse(raw))[`${provider}:${model.id}`]);
  if (!Object.keys(entry).length) return model;
  const limits = advertisedLimits(entry, "MODEL_METADATA_OVERRIDES");
  const reasoning = advertisedReasoning(entry);
  model = {...model,
    ...(limits.maxContextLength || limits.contextLength ? {maxContextLength: limits.maxContextLength} : {}),
    ...(limits.effectiveContextPercent ? {effectiveContextPercent: limits.effectiveContextPercent} : {}),
    ...(limits.autoCompactTokenLimit ? {autoCompactTokenLimit: limits.autoCompactTokenLimit} : {})};
  return {...model, ...(limits.contextLength ? {contextLength: limits.contextLength} : {}),
    ...(limits.maxInputTokens ? {maxInputTokens: limits.maxInputTokens} : {}), ...(limits.maxOutputTokens ? {maxOutputTokens: limits.maxOutputTokens} : {}),
    ...(reasoning ? resolveReasoningCapabilities("", reasoning, false) : {}),
    ...(limits.metadata?.status === "verified" ? {metadata: limits.metadata} : {})};
}

/** Discover exact model pages from Z.AI's published index; no family guesses. */
export async function zaiModelMetadata(model: ProviderModel, signal: AbortSignal): Promise<ProviderModel> {
  try {
    const fetchText = async (url: string) => {
      const response = await fetch(url, {signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]), redirect: "error"});
      if (!response.ok) throw new Error(`Documentation returned ${response.status}`);
      const text = await response.text();
      if (text.length > 256_000) throw new Error("Documentation exceeds metadata bounds.");
      return text;
    };
    const index = await fetchText("https://docs.z.ai/llms.txt");
    const source = [...index.matchAll(/\[([^\]]+)\]\((https:\/\/docs\.z\.ai\/guides\/(?:llm|vlm)\/[a-z0-9.-]+\.md)\)/gi)]
      .find((match) => match[1]!.toLowerCase() === model.id.toLowerCase())?.[2];
    if (!source) return model;
    const text = await fetchText(source);
    if (!text.toLowerCase().includes(`"${model.id.toLowerCase()}"`)) return model;
    const tokens = (pattern: RegExp) => {
      const match = pattern.exec(text);
      return match ? positiveLimit(Number(match[1]!.replaceAll(",", "")) * (match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2]?.toLowerCase() === "k" ? 1_000 : 1)) ?? null : null;
    };
    const contextLength = tokens(/([\d.,]+)\s*([km])?[-\s]*(?:token\s+)?context window/i);
    const maxOutputTokens = tokens(/maximum output (?:length|tokens)(?:\s+of|:)?\s+([\d.,]+)\s*([km])?\s*tokens/i);
    if (!contextLength) return model;
    const effortRow = /\|\s*`reasoning_effort`\s*\|([^\n]+)/i.exec(text)?.[1];
    const efforts = effortRow ? [...effortRow.split("|")[0]!.matchAll(/`(none|low|medium|high|xhigh|max)`/g)].map((match) => match[1]!) : [];
    const mandatory = /disabling (?:reasoning|thinking) is (?:no longer |not )?supported|only supports?\s+[`"']?enabled[`"']?|cannot be disabled|forced thinking/i.test(text);
    const defaultEffort = effortRow?.split("|")[1]?.match(/`(none|low|medium|high|xhigh|max)`/)?.[1];
    return {...model, contextLength, maxOutputTokens,
      ...(efforts.length ? resolveReasoningCapabilities("", {supported_efforts: mandatory ? efforts : ["none", ...efforts], mandatory, default_effort: defaultEffort}, false) : {}),
      metadata: {source, status: "verified", fetchedAt: Date.now()}};
  } catch (error) { if (signal.aborted) throw error; return model; }
}

export function advertisedReasoning(raw: Row): ReasoningCatalogMetadata | undefined {
  raw = {...object(raw.model_info), ...raw};
  const reasoning = object(raw.reasoning);
  const effort = object(raw.effort);
  const capabilities = object(raw.capabilities);
  const nativeEffort = object(capabilities.effort);
  const nativeThinking = object(capabilities.thinking);
  if (reasoning.supported === false || nativeThinking.supported === false && nativeEffort.supported !== true) return {supported: false};
  const values = reasoning.supported_efforts ?? raw.supported_reasoning_efforts ?? raw.supported_reasoning_levels ?? effort.supported_levels;
  if (Array.isArray(values)) {
    // Codex uses {effort, description}; gateways may use {reasoning_effort}.
    const normalized = values.map((value) => typeof value === "object" ? object(value).effort ?? object(value).reasoning_effort : value).filter(isReasoningEffort);
    if (values.length && !normalized.length) return undefined;
    return {supported_efforts: normalized,
      default_effort: reasoning.default_effort ?? raw.default_reasoning_effort ?? raw.default_reasoning_level ?? effort.default_level,
      default_enabled: reasoning.default_enabled,
      mandatory: reasoning.mandatory ?? raw.reasoning_mandatory ??
        (Array.isArray(effort.supported_levels) ? false : !normalized.includes("none"))};
  }
  if (reasoning.supported_efforts === null) {
    return {...reasoning, supported_efforts: null};
  }
  if (nativeEffort.supported === true) {
    const disabled = object(object(nativeThinking.types).disabled).supported;
    return { supported_efforts: [...(disabled === true ? ["none"] : []), ...["low", "medium", "high", "xhigh", "max"].filter((name) => object(nativeEffort[name]).supported === true)],
      default_effort: nativeEffort.default_effort, default_enabled: true, mandatory: disabled !== true };
  }
  if (nativeEffort.supported === false && object(object(nativeThinking.types).adaptive).supported === true) {
    const disabled = object(object(nativeThinking.types).disabled).supported === true;
    return {supported_efforts: [], default_effort: disabled ? "none" : "high", mandatory: !disabled};
  }
  // Ollama /api/show publishes the model's actual named or boolean controls.
  const thinking = object(raw.thinking);
  if (Array.isArray(thinking.values)) {
    const normalized = thinking.values.map((value) => value === false ? "none" : value === true ? "high" : value).filter(isReasoningEffort);
    if (thinking.values.length && !normalized.length) return undefined;
    return {supported_efforts: normalized, mandatory: !thinking.values.includes(false),
      default_effort: thinking.default === false ? "none" : thinking.default === true ? "high" : thinking.default};
  }
  if (Object.keys(reasoning).length) return reasoning;
  return undefined;
}

/** Only advertised numeric fields, never token limits guessed from a model's name. */
export function advertisedLimits(raw: Row, source: string): Pick<ProviderModel, "contextLength" | "maxContextLength" | "effectiveContextPercent" | "autoCompactTokenLimit" | "maxInputTokens" | "maxOutputTokens" | "metadata"> {
  const top = object(raw.top_provider);
  const limits = object(raw.limits);
  const info = object(raw.model_info);
  const instances = Array.isArray(raw.loaded_instances) ? raw.loaded_instances.map(object) : [];
  const matching = instances.filter((entry) => entry.id === raw.id || entry.id === raw.key);
  const allocations = (matching.length ? matching : instances).map((entry) => positiveLimit(object(entry.config).context_length)).filter((value): value is number => !!value);
  const loaded = firstLimit(raw.loaded_context_length, allocations.length ? Math.min(...allocations) : null);
  const localAllocation = "loaded_context_length" in raw || Array.isArray(raw.loaded_instances) || raw.state === "not-loaded" || raw.state === "loaded";
  const contextLength = loaded ?? firstLimit(raw.context_length, raw.context_window, raw.contextWindow, raw.max_model_len,
    limits.context_length, limits.context_window, info.context_length, info.context_window, info.max_model_len);
  const routeContext = firstLimit(top.context_length);
  const context = contextLength && routeContext ? Math.min(contextLength, routeContext) : contextLength ?? routeContext;
  const extended = firstLimit(raw.max_context_window, raw.max_context_length, raw.maxContextLength, limits.max_context_window, info.max_context_length);
  const maxContextLength = localAllocation ? context : extended && routeContext ? Math.min(extended, routeContext) : extended;
  const maxInputTokens = firstLimit(raw.max_input_tokens, raw.inputTokenLimit, raw.maxInputTokens, raw.max_prompt_tokens, limits.max_input_tokens, info.max_input_tokens);
  const modelOutput = firstLimit(raw.max_output_tokens, raw.outputTokenLimit, raw.maxOutputTokens, raw.max_tokens, raw.max_completion_tokens, limits.max_output_tokens, info.max_output_tokens, info.max_tokens);
  const routeOutput = firstLimit(top.max_completion_tokens);
  const maxOutputTokens = modelOutput && routeOutput ? Math.min(modelOutput, routeOutput) : modelOutput ?? routeOutput;
  return { contextLength: context, maxContextLength,
    effectiveContextPercent: firstLimit(raw.effective_context_window_percent), autoCompactTokenLimit: firstLimit(raw.auto_compact_token_limit), maxInputTokens, maxOutputTokens,
    metadata: { source, fetchedAt: Date.now(), scope: "route", status: context || maxContextLength || maxInputTokens ? "verified" : "unknown" } };
}

/** LM Studio exposes the loaded allocation through its native catalog. */
export async function compatibleCatalogMetadata(models: ProviderModel[], config: ProviderAdapterConfig, signal: AbortSignal): Promise<ProviderModel[]> {
  const base = new URL(config.baseUrl);
  if (!["localhost", "127.0.0.1", "[::1]"].includes(base.hostname) || base.port !== "1234" || !/\/v1\/?$/.test(base.pathname)) return models;
  const headers = providerHeaders(undefined, {Accept: "application/json", ...(config.apiKey && config.apiKey !== "wright-not-configured" ? {Authorization: `Bearer ${config.apiKey}`} : {})});
  for (const version of ["v1", "v0"]) {
    const endpoint = new URL(base); endpoint.pathname = endpoint.pathname.replace(/\/v1\/?$/, `/api/${version}/models`);
    try {
      const response = await providerFetch("compatible", config.displayName, endpoint, {headers}, AbortSignal.any([signal, AbortSignal.timeout(2_000)]), 2_000);
      const body = object(await response.json()), rows = body.models ?? body.data;
      if (!Array.isArray(rows)) continue;
      return models.map((model) => {
        const raw = rows.map(object).find((entry) => entry.key === model.id || entry.id === model.id ||
          Array.isArray(entry.loaded_instances) && entry.loaded_instances.some((instance) => object(instance).id === model.id));
        if (!raw) return model;
        const limits = advertisedLimits({...raw, id: model.id}, endpoint.toString());
        const publicEfforts = object(object(raw.capabilities).reasoning);
        // LM Studio documents named effort on Responses. Native on/off settings
        // do not establish support for the same controls on a compatible route.
        const reasoning = advertisedReasoning(raw) ?? (config.apiStyle === "responses" && Array.isArray(publicEfforts.allowed_options)
          && publicEfforts.allowed_options.some((value) => ["low", "medium", "high"].includes(String(value)))
          ? {supported_efforts: publicEfforts.allowed_options.filter((value) => ["low", "medium", "high"].includes(String(value))), default_effort: publicEfforts.default, mandatory: true} : undefined);
        return {...model, ...limits, ...advertisedModelDetails(raw), ...(reasoning ? resolveReasoningCapabilities("", reasoning, false) : {}), name: typeof raw.display_name === "string" ? raw.display_name : model.name,
          metadata: {...limits.metadata!, diagnostic: limits.metadata?.status === "unknown" ? "Loaded context allocation unavailable; the model's maximum is not the server's configured window." : undefined}};
      });
    } catch { signal.throwIfAborted(); }
  }
  return models;
}

/** OpenAI-compatible servers may publish richer model details than /models.
 * Fetch only the configured server; a public model with the same name cannot
 * establish a private gateway's usable context. */
export async function compatibleModelMetadata(model: ProviderModel, config: ProviderAdapterConfig, signal: AbortSignal): Promise<ProviderModel> {
  if (model.metadata?.status === "verified") return model;
  const native = (await compatibleCatalogMetadata([model], config, signal))[0]!;
  if (native !== model) return native;
  const headers = providerHeaders(undefined, {Accept: "application/json",
    ...(config.apiKey && config.apiKey !== "wright-not-configured" ? {Authorization: `Bearer ${config.apiKey}`} : {})});
  const endpoint = joinUrl(config.baseUrl, `models/${encodeURIComponent(model.id)}`);
  try {
    const response = await providerFetch("compatible", config.displayName, endpoint, {headers}, signal, 3_000);
    const body = object(await response.json()), raw = object(body.data ?? body);
    const limits = advertisedLimits(raw, endpoint);
    if (raw.id === model.id && limits.metadata?.status === "verified") return {...model, ...limits,
      ...advertisedModelDetails(raw), ...(advertisedReasoning(raw) ? resolveReasoningCapabilities("", advertisedReasoning(raw), false) : {})};
  } catch { signal.throwIfAborted(); }
  const base = new URL(config.baseUrl);
  const ollama = base.hostname === "ollama.com" || ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname) && base.port === "11434";
  if (ollama && /\/v1\/?$/.test(base.pathname)) {
    const url = new URL(base); url.pathname = url.pathname.replace(/\/v1\/?$/, "/api/show");
    try {
      const showHeaders = new Headers(headers); showHeaders.set("Content-Type", "application/json");
      const response = await providerFetch("compatible", config.displayName, url, {method: "POST", headers: showHeaders, body: JSON.stringify({model: model.id})}, signal, 3_000);
      const raw = object(await response.json());
      const parameters = typeof raw.parameters === "string" ? raw.parameters : "";
      let contextLength = positiveLimit(Number(/(?:^|\n)num_ctx\s+(\d+)/.exec(parameters)?.[1])) ?? null;
      // The model's GGUF context length is its capability, not the running
      // server's configured window. Read the active allocation when present.
      const running = new URL(url); running.pathname = running.pathname.replace(/\/show$/, "/ps");
      try {
        const active = await providerFetch("compatible", config.displayName, running, {headers}, signal, 2_000);
        const rows = object(await active.json()).models;
        const loaded = Array.isArray(rows) ? rows.map(object).find((entry) => entry.name === model.id || entry.model === model.id) : undefined;
        contextLength = positiveLimit(loaded?.context_length) ?? contextLength;
      } catch { signal.throwIfAborted(); }
      const info = object(raw.model_info);
      const capability = Object.entries(info).find(([key]) => key.endsWith(".context_length"))?.[1];
      const modalities = Array.isArray(raw.capabilities) ? raw.capabilities : [];
      const reasoning = advertisedReasoning(raw);
      return {...model, contextLength, maxContextLength: undefined, ...(reasoning ? resolveReasoningCapabilities("", reasoning, false) : {}),
        inputModalities: ["text", ...(modalities.includes("vision") ? ["image"] : [])],
        metadata: {source: url.toString(), fetchedAt: Date.now(), status: contextLength ? "verified" : "unknown", scope: "route",
          diagnostic: contextLength ? undefined : `Server context allocation unavailable.${positiveLimit(capability) ? ` Model capability: ${Number(capability).toLocaleString()} tokens.` : ""}`}};
    } catch { signal.throwIfAborted(); }
  }
  return {...model, metadata: {...(model.metadata ?? {source: endpoint, fetchedAt: Date.now(), status: "unknown" as const}),
    diagnostic: "This server did not advertise token limits. Configure exact model limits for this endpoint."}};
}

const openAiDocs = (id: string) => `https://developers.openai.com/api/docs/models/${encodeURIComponent(id)}.md`;

// Catalog checks are frequent; don't download every unchanged model page each
// time. Only cache public documents, never account rows or speed permissions.
const modelPages = new Map<string, { at: number; status: number; text: string }>();
async function openAiModelPage(id: string, signal: AbortSignal) {
  const cached = modelPages.get(id);
  if (cached && Date.now() - cached.at < 60 * 60_000) return cached;
  const response = await fetch(openAiDocs(id), { signal, redirect: "error" });
  const text = response.ok ? await response.text() : "";
  const page = { at: Date.now(), status: response.status, text };
  if (response.status === 404 || (response.ok && text.length <= 256_000 && text.includes(`\`${id}\``))) {
    if (modelPages.size >= 256) modelPages.delete(modelPages.keys().next().value!);
    modelPages.set(id, page);
  }
  return page;
}

/** The "| Input | $2 | 1M tokens |" rows of a model's documentation page. */
function openAiDocumentedPrices(text: string): ProviderModel["pricing"] {
  const price = (metric: string) => {
    const value = new RegExp(`\\|\\s*${metric}\\s*\\|\\s*\\$([\\d.]+)\\s*\\|\\s*1M tokens\\s*\\|`, "i").exec(text)?.[1];
    return value === undefined ? null : Number(value);
  };
  return {promptPer1M: price("Input"), completionPer1M: price("Output"), cachedPromptPer1M: price("Cached input")};
}

/** Published rates change rarely; a page that has none is asked again sooner. */
const listPrices = new Map<string, {at: number; pricing: ProviderModel["pricing"] | null}>();
const LIST_PRICE_TTL_MS = 24 * 60 * 60 * 1_000, LIST_PRICE_RETRY_MS = 60 * 60 * 1_000;
const rememberListPrice = (id: string, pricing: ProviderModel["pricing"] | null) =>
  listPrices.set(id, {at: Date.now(), pricing: pricing && (pricing.promptPer1M !== null || pricing.completionPer1M !== null) ? pricing : null});

/**
 * A subscription has no per-token price, but which of its models is the dear
 * one is still worth knowing. This adds OpenAI's published API rates as
 * `listPricing`, from public documentation and without credentials. `pricing`
 * is left alone: these rates are not what the plan charges. The whole lookup
 * is brief and optional; a model whose page is missing simply has no rates.
 */
export async function openAiListPricing(models: ProviderModel[], signal: AbortSignal): Promise<ProviderModel[]> {
  const lookup = AbortSignal.any([signal, AbortSignal.timeout(4_000)]);
  await Promise.all(models.map(async (model) => {
    const known = listPrices.get(model.id);
    if (known && Date.now() - known.at < (known.pricing ? LIST_PRICE_TTL_MS : LIST_PRICE_RETRY_MS)) return;
    if (!/^[a-zA-Z0-9._-]+$/.test(model.id)) return;
    try {
      const {text} = await openAiModelPage(model.id, lookup);
      rememberListPrice(model.id, text.length <= 256_000 && text.includes(`\`${model.id}\``) ? openAiDocumentedPrices(text) : null);
    } catch { /* Optional: the catalog is complete without it. */ }
  }));
  signal.throwIfAborted();
  return models.map((model) => {
    const pricing = listPrices.get(model.id)?.pricing;
    return pricing ? {...model, listPricing: pricing} : model;
  });
}

/** Public, unauthenticated documentation enrichment. Catalog access and model
 * availability still come from the selected account's provider API. */
export async function openAiModelMetadata(model: ProviderModel, signal: AbortSignal): Promise<ProviderModel> {
  if (model.metadata?.status === "verified") return model;
  // No aliases or family matching: a snapshot must appear explicitly on its page.
  if (!/^[a-zA-Z0-9._-]+$/.test(model.id)) return model;
  const source = openAiDocs(model.id);
  try {
    const {status, text} = await openAiModelPage(model.id, AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
    if (status !== 200) return publishedModelFallback(model, false, `Model documentation returned HTTP ${status}.`);
    if (text.length > 256_000 || !text.includes(`\`${model.id}\``)) return publishedModelFallback(model, false, "Model documentation did not identify the exact model.");
    const number = (pattern: RegExp) => {
      const match = pattern.exec(text);
      return match ? positiveLimit(Number(match[1]!.replaceAll(",", ""))) ?? null : null;
    };
    const contextLength = number(/([\d,]+)\s+context window\b/i);
    const maxInputTokens = number(/Maximum input tokens:\s*([\d,]+)/i);
    const maxOutputTokens = number(/([\d,]+)\s+max output tokens\b/i);
    if (!contextLength && !maxInputTokens) return publishedModelFallback(model, false, "Model documentation contained no recognized input limits.");
    const effortText = /`?reasoning\.effort`?\s+supports\s+([\s\S]*?)(?:\.(?:\s|$)|\n\n)/i.exec(text)?.[1];
    const efforts = effortText ? [...effortText.matchAll(/`(none|minimal|low|medium|high|xhigh|max)`/g)].map((match) => match[1] as NonNullable<ProviderModel["reasoningEfforts"]>[number]) : undefined;
    const defaultEffort = effortText?.match(/`(none|minimal|low|medium|high|xhigh|max)`\s*\(default\)/)?.[1] as ProviderModel["defaultReasoningEffort"] | undefined;
    const list = (pattern: RegExp, fallback: string[]) => pattern.exec(text)?.[1]?.split(",").map((value) => value.trim().toLowerCase()) ?? fallback;
    const pricing = openAiDocumentedPrices(text);
    rememberListPrice(model.id, pricing);
    return { ...model, contextLength, maxInputTokens, maxOutputTokens, maxContextLength: undefined,
      effectiveContextPercent: undefined, autoCompactTokenLimit: undefined,
      inputModalities: list(/^- Input modalities:\s*([^\n]+)/im, model.inputModalities),
      outputModalities: list(/^- Output modalities:\s*([^\n]+)/im, model.outputModalities),
      pricing,
      ...(efforts?.length ? { supportsReasoning: true, reasoningEfforts: efforts, reasoningMandatory: !efforts.includes("none"), defaultReasoningEffort: defaultEffort ?? (efforts.includes("medium") ? "medium" as const : efforts[0]!) } : {}),
      metadata: { source, fetchedAt: Date.now(), status: "verified", scope: "model" } };
  } catch (error) {
    if (signal.aborted) throw error;
    return publishedModelFallback(model, false, "Model documentation lookup failed or timed out.");
  }
}
