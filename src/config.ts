import "dotenv/config";
import type {
  CacheTtl,
  MemoryConfig,
  ReasoningEffort,
  ServiceTier,
} from "./agent/types.js";
import { createProviderAdapter, type ProviderId } from "./providers/index.js";
import { parseChatGptSession } from "./providers/chatgpt.js";
import { persistNativeOAuthSession } from "./providers/nativeCredentials.js";

/** OpenRouter-only provider routing preferences (ignored by other backends). */
export interface ProviderPreferences {
  sort?: "price" | "throughput" | "latency";
}

function optionalEnv(name: string): string | null {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

function envBool(name: string, fallback: boolean): boolean {
  const v = process.env[name]?.trim().toLowerCase();
  if (v === undefined || v === "") return fallback;
  return v === "1" || v === "true" || v === "yes";
}

const REASONING_EFFORTS = new Set<ReasoningEffort>([
  "ultra",
  "max",
  "xhigh",
  "high",
  "medium",
  "low",
  "minimal",
  "none",
]);

const PROVIDER_SORT_VALUES = new Set(["price", "throughput", "latency"]);
const SERVICE_TIER_VALUES = new Set<ServiceTier>(["flex", "priority"]);

function parseResponseCacheTtl(): number | undefined {
  const v = process.env.RESPONSE_CACHE_TTL?.trim();
  if (!v) return undefined;
  const num = parseInt(v, 10);
  if (Number.isNaN(num)) return undefined;
  return Math.max(1, Math.min(86400, num));
}

function parseProviderPreferences(): ProviderPreferences | undefined {
  const sort = process.env.PROVIDER_SORT?.trim().toLowerCase();
  if (!sort || !PROVIDER_SORT_VALUES.has(sort)) return undefined;
  return { sort: sort as "price" | "throughput" | "latency" };
}

function parseReasoningEffort(): ReasoningEffort | undefined {
  const v = process.env.REASONING_EFFORT?.trim().toLowerCase();
  if (!v) return undefined;
  return REASONING_EFFORTS.has(v as ReasoningEffort)
    ? (v as ReasoningEffort)
    : undefined;
}

function parseServiceTier(): ServiceTier | undefined {
  const v = process.env.SERVICE_TIER?.trim().toLowerCase();
  if (!v) return undefined;
  return SERVICE_TIER_VALUES.has(v as ServiceTier) ? (v as ServiceTier) : undefined;
}

// ── Provider selection ──────────────────────────────────────────────────────────────

export const PROVIDER_KINDS = new Set<ProviderId>([
  "gemini",
  "anthropic",
  "openrouter",
  "openai",
  "chatgpt",
  "compatible",
  "zai",
  "kimi",
  "deepseek",
  "claude-code",
  "antigravity",
]);

function parseProviderKind(): ProviderId {
  const v = process.env.LLM_PROVIDER?.trim().toLowerCase();
  if (v && PROVIDER_KINDS.has(v as ProviderId)) return v as ProviderId;
  return "openrouter";
}

interface ProviderProfile {
  baseURL: string;
  apiKeyEnv: string;
  defaultModel: string;
}

interface RuntimeProviderProfile {
  id: string;
  name: string;
  kind: ProviderId;
  baseUrl: string;
  model: string;
  apiStyle?: "chat" | "responses";
  reasoningEfforts?: ReasoningEffort[];
}

interface ProviderBootstrap {
  provider: unknown;
  apiKey: string | null;
}

const bootstrapHost = globalThis as typeof globalThis & {
  __wrightProviderBootstrap?: ProviderBootstrap;
};
const providerBootstrap = bootstrapHost.__wrightProviderBootstrap;
delete bootstrapHost.__wrightProviderBootstrap;

const PROVIDER_PROFILES: Record<ProviderId, ProviderProfile> = {
  compatible: { baseURL: "http://localhost:11434/v1", apiKeyEnv: "COMPATIBLE_API_KEY", defaultModel: "local-model" },
  gemini: {
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    apiKeyEnv: "GEMINI_API_KEY",
    defaultModel: "",
  },
  anthropic: {
    baseURL: "https://api.anthropic.com/v1",
    apiKeyEnv: "ANTHROPIC_API_KEY",
    defaultModel: "",
  },
  openrouter: {
    baseURL: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
    defaultModel: "",
  },
  openai: {
    baseURL: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
    defaultModel: "",
  },
  chatgpt: {
    baseURL: "https://chatgpt.com/backend-api/codex",
    apiKeyEnv: "CHATGPT_OAUTH_SESSION",
    defaultModel: "",
  },
  zai: {
    baseURL: "https://api.z.ai/api/paas/v4",
    apiKeyEnv: "ZAI_API_KEY",
    defaultModel: "",
  },
  kimi: {
    baseURL: "https://api.moonshot.ai/v1",
    apiKeyEnv: "MOONSHOT_API_KEY",
    defaultModel: "",
  },
  deepseek: {
    baseURL: "https://api.deepseek.com",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    defaultModel: "",
  },
  // Claude Code signs in by itself and resolves "default" to its current plan model.
  "claude-code": { baseURL: "https://claude.ai", apiKeyEnv: "WRIGHT_UNUSED_CLAUDE_CODE_KEY", defaultModel: "default" },
  // The Antigravity CLI reports its live models from the user's signed-in plan.
  antigravity: { baseURL: "https://antigravity.google", apiKeyEnv: "WRIGHT_UNUSED_ANTIGRAVITY_KEY", defaultModel: "" },
};

function parseRuntimeProvider(): RuntimeProviderProfile | null {
  const raw = providerBootstrap?.provider ?? optionalEnv("WRIGHT_PROVIDER_CONFIG");
  if (!raw) return null;
  try {
    const value = (typeof raw === "string" ? JSON.parse(raw) : raw) as Partial<RuntimeProviderProfile>;
    if (
      typeof value.id !== "string" ||
      typeof value.name !== "string" ||
      typeof value.kind !== "string" ||
      !PROVIDER_KINDS.has(value.kind as ProviderId) ||
      typeof value.baseUrl !== "string" ||
      !/^https?:\/\//.test(value.baseUrl) ||
      typeof value.model !== "string" ||
      (value.kind === "compatible" && !value.model.trim())
    ) {
      return null;
    }
    return {
      id: value.id,
      name: value.name,
      kind: value.kind as ProviderId,
      baseUrl: value.baseUrl.replace(/\/+$/, ""),
      model: value.model.trim(),
      apiStyle: value.apiStyle === "responses" ? "responses" : "chat",
      reasoningEfforts: Array.isArray(value.reasoningEfforts) ? value.reasoningEfforts.filter((effort) => REASONING_EFFORTS.has(effort)) : undefined,
    };
  } catch {
    return null;
  }
}

const providerKind = parseProviderKind();
const runtimeProvider = parseRuntimeProvider();
const selectedProvider = runtimeProvider?.kind ?? providerKind;
const profile = runtimeProvider
  ? {
      baseURL: runtimeProvider.baseUrl,
      apiKeyEnv: "LLM_API_KEY",
      defaultModel: runtimeProvider.model,
    }
  : PROVIDER_PROFILES[providerKind];
const vaultApiKey = providerBootstrap?.apiKey?.trim() || optionalEnv("WRIGHT_PROVIDER_API_KEY");
// A desktop-selected profile intentionally does not fall through to a random
// .env key inherited by the sidecar. That would make a different provider
// appear configured and could send a user's request with the wrong secret.
// Environment keys remain supported for direct/headless host launches.
const environmentApiKey = runtimeProvider
  ? null
  : optionalEnv("LLM_API_KEY") ?? optionalEnv(profile.apiKeyEnv);
const oauthSession = selectedProvider === "chatgpt" ? (parseChatGptSession(vaultApiKey) ?? undefined) : undefined;
const apiKey = selectedProvider === "chatgpt"
  ? oauthSession
    ? vaultApiKey
    : null
  : selectedProvider === "claude-code" || selectedProvider === "antigravity"
    ? ""
    : vaultApiKey ?? environmentApiKey ?? (selectedProvider === "compatible" ? "" : null);

export const config = {
  provider: selectedProvider,
  providerId: runtimeProvider?.id ?? providerKind,
  providerName: runtimeProvider?.name ?? providerKind,
  apiStyle: runtimeProvider?.apiStyle ?? "chat",
  reasoningEfforts: runtimeProvider?.reasoningEfforts,
  /** Missing credentials are a first-launch state, not a process-start error. */
  apiKey,
  credentialSource: selectedProvider === "claude-code" || selectedProvider === "antigravity"
    ? "cli"
    : selectedProvider === "chatgpt"
    ? oauthSession
      ? "oauth"
      : "missing"
    : vaultApiKey
      ? "vault"
      : environmentApiKey
        ? "environment"
        : "missing",
  // A profile selected in the desktop app is the source of truth. Environment
  // variables remain useful for headless/developer runs when no profile exists.
  baseUrl: runtimeProvider?.baseUrl ?? (process.env.LLM_BASE_URL?.trim() || profile.baseURL),
  model: runtimeProvider?.model ?? (process.env.LLM_MODEL?.trim() || profile.defaultModel),
  siteUrl: process.env.SITE_URL?.trim() || "http://localhost",
  appTitle: process.env.APP_TITLE?.trim() || "Wright",
  bridgePairingToken: process.env.WRIGHT_PAIRING_TOKEN?.trim() || undefined,
  bridgeRequirePairing: envBool("WRIGHT_REQUIRE_PAIRING", false),
  // Public, anonymous research; can be omitted entirely for offline deployments.
  devforumEnabled: envBool("WRIGHT_DEVFORUM_ENABLED", true),
  // Creator Store search is public; an upload needs Roblox sign-in and approval.
  assetToolsEnabled: envBool("WRIGHT_ASSET_TOOLS_ENABLED", true),
  // Official Roblox API reference, cached locally and refreshed on each client release.
  robloxDocsEnabled: envBool("WRIGHT_ROBLOX_DOCS_ENABLED", true),
  cacheEnabled: envBool("CACHE_ENABLED", true),
  cacheTtl: (process.env.CACHE_TTL?.trim() === "1h" ? "1h" : "5m") as CacheTtl,
  // OpenRouter response caching (HTTP-level, separate from prompt caching).
  // Ignored by non-OpenRouter providers — safe to enable globally.
  responseCacheEnabled: envBool("RESPONSE_CACHE_ENABLED", false),
  responseCacheTtl: parseResponseCacheTtl() ?? 300,
  reasoningEffort: parseReasoningEffort(),
  serviceTier: parseServiceTier(),
  providerPreferences: parseProviderPreferences(),
  // Only sent when configured; many reasoning models reject temperature.
  temperature: process.env.TEMPERATURE?.trim() && Number.isFinite(Number(process.env.TEMPERATURE))
    ? Number(process.env.TEMPERATURE)
    : undefined,
  maxTokens:
    Number.isInteger(Number(process.env.MAX_TOKENS)) &&
    Number(process.env.MAX_TOKENS) > 0
      ? Number(process.env.MAX_TOKENS)
      : 16000,
  requestTimeoutMs:
    Number.isInteger(Number(process.env.REQUEST_TIMEOUT_MS)) &&
    Number(process.env.REQUEST_TIMEOUT_MS) > 0
      ? Number(process.env.REQUEST_TIMEOUT_MS)
      : undefined,
  memory: {
    maxInputTokens: Number.isInteger(Number(process.env.AGENT_MAX_INPUT_TOKENS)) && Number(process.env.AGENT_MAX_INPUT_TOKENS) > 0
      ? Number(process.env.AGENT_MAX_INPUT_TOKENS) : undefined,
    maxToolResultLength:
      Number.isInteger(Number(process.env.AGENT_MAX_TOOL_RESULT_LENGTH)) &&
      Number(process.env.AGENT_MAX_TOOL_RESULT_LENGTH) > 0
        ? Number(process.env.AGENT_MAX_TOOL_RESULT_LENGTH)
        : 8_000,
  } satisfies MemoryConfig,
  maxIterations: Number.isInteger(Number(process.env.AGENT_MAX_ITERATIONS)) && Number(process.env.AGENT_MAX_ITERATIONS) > 0
    ? Number(process.env.AGENT_MAX_ITERATIONS) : 64,
  maxContinuationWindows: process.env.AGENT_CONTINUATION_WINDOWS !== undefined && Number.isInteger(Number(process.env.AGENT_CONTINUATION_WINDOWS))
    ? Math.max(0, Math.min(8, Number(process.env.AGENT_CONTINUATION_WINDOWS))) : process.env.AGENT_MAX_ITERATIONS ? 0 : 2,
} as const;

export const providerAdapter = createProviderAdapter(selectedProvider, {
  apiKey: config.apiKey ?? "wright-not-configured",
  baseUrl: config.baseUrl,
  displayName: config.providerName,
  siteUrl: config.siteUrl,
  appTitle: config.appTitle,
  oauthSession,
  apiStyle: config.apiStyle,
  model: config.model,
  reasoningEfforts: config.reasoningEfforts,
  persistOAuthSession: runtimeProvider && selectedProvider === "chatgpt" ? persistNativeOAuthSession : undefined,
});
