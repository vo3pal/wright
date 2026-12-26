/**
 * What the provider page knows about each kind of connection: its name, mark,
 * endpoints and where to get a key. Behaviour lives in Rust; this
 * is presentation only.
 */
import anthropicIcon from "@lobehub/icons-static-svg/icons/claude-color.svg";
import antigravityIcon from "@lobehub/icons-static-svg/icons/antigravity-color.svg";
import deepseekIcon from "@lobehub/icons-static-svg/icons/deepseek-color.svg";
import geminiIcon from "@lobehub/icons-static-svg/icons/gemini-color.svg";
import kimiIcon from "@lobehub/icons-static-svg/icons/kimi-color.svg";
import openaiIcon from "@lobehub/icons-static-svg/icons/openai.svg";
import openrouterIcon from "@lobehub/icons-static-svg/icons/openrouter-color.svg";
import zaiIcon from "@lobehub/icons-static-svg/icons/zai.svg";
import type { ProviderInput, ProviderKind, ProviderSummary } from "@/bridge/providers";

export type ProviderSectionId = "subscription" | "apiKey" | "custom";

export interface ProviderDefinition {
  kind: ProviderKind;
  section: ProviderSectionId;
  label: string;
  icon?: string;
  monochrome?: boolean;
  /** "cli": a program on this computer holds the sign-in; Wright keeps nothing. */
  authMode: "apiKey" | "oauth" | "cli";
  /** One of the two connections Wright is kept working well with. */
  recommended?: boolean;
  endpoints: Array<{ label: string; value: string }>;
  keyUrl?: string;
  keywords: string[];
}

export const PROVIDER_SECTIONS: Array<{ id: ProviderSectionId; title: string; description: string }> = [
  { id: "subscription", title: "Subscriptions", description: "Use a plan you already pay for. No API key." },
  { id: "apiKey", title: "API keys", description: "Pay as you go with your own key." },
  { id: "custom", title: "Local and custom", description: "A model on this computer, or your own endpoint." },
];

/** Listed in the order rows appear inside their section. */
export const PROVIDER_DEFINITIONS: ProviderDefinition[] = [
  {
    kind: "chatgpt",
    section: "subscription",
    label: "ChatGPT / Codex",
    icon: openaiIcon,
    monochrome: true,
    authMode: "oauth",
    recommended: true,
    endpoints: [
      { label: "ChatGPT subscription", value: "https://chatgpt.com/backend-api/codex" },
      { label: "Existing direct plan connection", value: "https://api.openai.com/v1" },
    ],
    keywords: ["openai", "codex", "gpt", "plus", "pro", "subscription", "sign in"],
  },
  {
    kind: "claude-code",
    section: "subscription",
    label: "Claude",
    icon: anthropicIcon,
    authMode: "cli",
    endpoints: [{ label: "Claude Code on this computer", value: "https://claude.ai" }],
    keywords: ["claude code", "anthropic", "sonnet", "opus", "haiku", "pro", "max", "subscription", "sign in", "plan"],
  },
  {
    kind: "antigravity",
    section: "subscription",
    label: "Antigravity",
    icon: antigravityIcon,
    authMode: "cli",
    endpoints: [{ label: "Antigravity CLI on this computer", value: "https://antigravity.google" }],
    keywords: ["antigravity", "agy", "google", "gemini", "ai pro", "ultra", "neon", "hydrogen", "subscription", "sign in", "plan"],
  },
  {
    kind: "openrouter",
    section: "apiKey",
    label: "OpenRouter",
    icon: openrouterIcon,
    authMode: "apiKey",
    recommended: true,
    endpoints: [{ label: "OpenRouter", value: "https://openrouter.ai/api/v1" }],
    keyUrl: "https://openrouter.ai/settings/keys",
    keywords: ["router", "claude", "gpt", "gemini", "grok", "llama"],
  },
  {
    kind: "openai",
    section: "apiKey",
    label: "OpenAI",
    icon: openaiIcon,
    monochrome: true,
    authMode: "apiKey",
    endpoints: [{ label: "OpenAI Platform", value: "https://api.openai.com/v1" }],
    keyUrl: "https://platform.openai.com/api-keys",
    keywords: ["gpt", "platform"],
  },
  {
    kind: "anthropic",
    section: "apiKey",
    label: "Anthropic",
    icon: anthropicIcon,
    authMode: "apiKey",
    endpoints: [{ label: "Anthropic API", value: "https://api.anthropic.com/v1" }],
    keyUrl: "https://console.anthropic.com/settings/keys",
    keywords: ["claude", "sonnet", "opus", "haiku"],
  },
  {
    kind: "gemini",
    section: "apiKey",
    label: "Google Gemini",
    icon: geminiIcon,
    authMode: "apiKey",
    endpoints: [{ label: "Google AI Studio", value: "https://generativelanguage.googleapis.com/v1beta" }],
    keyUrl: "https://aistudio.google.com/apikey",
    keywords: ["google", "ai studio"],
  },
  {
    kind: "deepseek",
    section: "apiKey",
    label: "DeepSeek",
    icon: deepseekIcon,
    authMode: "apiKey",
    endpoints: [{ label: "DeepSeek Platform", value: "https://api.deepseek.com" }],
    keyUrl: "https://platform.deepseek.com/api_keys",
    keywords: ["reasoner"],
  },
  {
    kind: "kimi",
    section: "apiKey",
    label: "Kimi",
    icon: kimiIcon,
    authMode: "apiKey",
    endpoints: [
      { label: "Global", value: "https://api.moonshot.ai/v1" },
      { label: "Mainland China", value: "https://api.moonshot.cn/v1" },
    ],
    keyUrl: "https://platform.moonshot.ai/console/api-keys",
    keywords: ["moonshot"],
  },
  {
    kind: "zai",
    section: "apiKey",
    label: "Z.AI",
    icon: zaiIcon,
    monochrome: true,
    authMode: "apiKey",
    endpoints: [
      { label: "International", value: "https://api.z.ai/api/paas/v4" },
      { label: "Mainland China", value: "https://open.bigmodel.cn/api/paas/v4" },
    ],
    keyUrl: "https://z.ai/manage-apikey/apikey-list",
    keywords: ["glm", "zhipu", "bigmodel"],
  },
  {
    kind: "compatible",
    section: "custom",
    label: "OpenAI compatible",
    authMode: "apiKey",
    endpoints: [{ label: "Local server", value: "http://localhost:11434/v1" }],
    keywords: ["ollama", "lm studio", "local", "self hosted", "vllm", "llama.cpp", "custom"],
  },
];

/** Common local servers, offered as one-click endpoints on a custom connection. */
export const LOCAL_ENDPOINT_PRESETS = [
  { label: "Ollama", value: "http://localhost:11434/v1" },
  { label: "LM Studio", value: "http://localhost:1234/v1" },
  { label: "llama.cpp", value: "http://localhost:8080/v1" },
];

export const REASONING_EFFORT_CHOICES = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

/** The id a new, unsaved custom connection is edited under. */
export const DRAFT_ID = "draft:compatible";

export function providerDefinition(kind: ProviderKind): ProviderDefinition {
  return PROVIDER_DEFINITIONS.find((candidate) => candidate.kind === kind) ?? PROVIDER_DEFINITIONS.at(-1)!;
}

/** A saved custom connection is known by the name the user gave it. */
export function providerTitle(summary: Pick<ProviderSummary, "kind" | "name">): string {
  return summary.kind === "compatible" ? summary.name || "Custom connection" : providerDefinition(summary.kind).label;
}

export function providerInput(summary: ProviderSummary): ProviderInput {
  return {
    id: summary.id,
    name: summary.name,
    kind: summary.kind,
    baseUrl: summary.baseUrl,
    model: summary.model,
    apiStyle: summary.apiStyle,
    reasoningEfforts: summary.reasoningEfforts,
  };
}

export function draftConnection(): ProviderSummary {
  return {
    id: DRAFT_ID,
    kind: "compatible",
    name: "",
    baseUrl: LOCAL_ENDPOINT_PRESETS[0]!.value,
    model: "",
    configured: false,
    active: false,
  };
}

export type ProviderStatus = "active" | "connected" | "signin" | "none";

export function providerStatus(summary: ProviderSummary): ProviderStatus {
  if (summary.configured) return summary.active ? "active" : "connected";
  // A selected subscription with no session is one that expired or was signed out elsewhere.
  return summary.active && providerDefinition(summary.kind).authMode !== "apiKey" ? "signin" : "none";
}

export const STATUS_LABEL: Record<ProviderStatus, string> = {
  active: "In use",
  connected: "Connected",
  signin: "Sign in needed",
  none: "Not connected",
};

/** `openrouter.ai` from `https://openrouter.ai/api/v1`; the raw text when it is not a URL. */
export function endpointHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

export function matchesProviderQuery(summary: ProviderSummary, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const item = providerDefinition(summary.kind);
  return [providerTitle(summary), item.label, summary.model, summary.accountEmail ?? "", ...item.keywords]
    .join(" ")
    .toLowerCase()
    .includes(needle);
}

/**
 * The rows to show: every built-in kind once, in catalog order, then saved
 * custom connections. Kinds the native store did not return (browser preview)
 * appear as unconnected rows so the page never looks empty.
 */
export function providerRows(saved: ProviderSummary[]): Record<ProviderSectionId, ProviderSummary[]> {
  const rows: Record<ProviderSectionId, ProviderSummary[]> = { subscription: [], apiKey: [], custom: [] };
  for (const item of PROVIDER_DEFINITIONS) {
    const matches = saved.filter((entry) => entry.kind === item.kind);
    if (item.kind === "compatible") rows.custom.push(...matches);
    else rows[item.section].push(...(matches.length ? matches : [{
      id: item.kind,
      kind: item.kind,
      name: item.label,
      baseUrl: item.endpoints[0]!.value,
      model: "",
      configured: false,
      active: false,
    }]));
  }
  return rows;
}
