import { AnthropicAdapter } from "./anthropic.js";
import { DeepSeekAdapter, GenericCompatibleAdapter, KimiAdapter, OpenRouterAdapter, ZaiAdapter } from "./compatible.js";
import { GeminiAdapter } from "./gemini.js";
import { ChatGptOAuthAdapter } from "./chatgpt.js";
import { OpenAiAdapter } from "./openai.js";
import { ClaudeCodeAdapter } from "./claudeCodeAdapter.js";
import { AntigravityAdapter } from "./antigravityAdapter.js";
import type { ProviderAdapter, ProviderAdapterConfig, ProviderId } from "./types.js";

export { ProviderError } from "./types.js";
export type {
  ProviderAdapter,
  ProviderAdapterConfig,
  ProviderId,
  ProviderModel,
  ProviderRequest,
  ProviderStreamEvent,
  ProviderTool,
  ProviderUsage,
} from "./types.js";

export function createProviderAdapter(id: ProviderId, config: ProviderAdapterConfig): ProviderAdapter {
  switch (id) {
    case "compatible":
      return config.apiStyle === "responses" ? new OpenAiAdapter(config, "compatible") : new GenericCompatibleAdapter(config);
    case "gemini":
      return new GeminiAdapter(config);
    case "anthropic":
      return new AnthropicAdapter(config);
    case "openrouter":
      return new OpenRouterAdapter(config);
    case "openai":
      return new OpenAiAdapter(config);
    case "chatgpt":
      return new ChatGptOAuthAdapter(config);
    case "zai":
      return new ZaiAdapter(config);
    case "kimi":
      return new KimiAdapter(config);
    case "deepseek":
      return new DeepSeekAdapter(config);
    case "claude-code":
      return new ClaudeCodeAdapter(config);
    case "antigravity":
      return new AntigravityAdapter(config);
  }
}
