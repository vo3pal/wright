/** Native provider profile boundary. Profile metadata may enter React; raw API
 * keys and OAuth sessions are passed once to Rust and never returned or
 * persisted in frontend state. */
import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "@/lib/tauri";
import { isDemoHostEnabled } from "./demoMode";
const demoProviders = () => import("./demoProviders").then((module) => module.demoProviders());

export type ProviderKind =
  | "gemini"
  | "anthropic"
  | "openrouter"
  | "openai"
  | "chatgpt"
  | "compatible"
  | "zai"
  | "kimi"
  | "deepseek"
  /** The user's Claude plan, driven through the Claude Code program. */
  | "claude-code"
  /** The user's Google AI plan, driven through the Antigravity CLI. */
  | "antigravity";

export interface ProviderProfile {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  apiStyle?: "chat" | "responses";
  reasoningEfforts?: import("@/protocol/messages").ReasoningEffort[];
}

export interface ProviderSummary extends ProviderProfile {
  configured: boolean;
  active: boolean;
  accountEmail?: string | null;
}

export interface ProviderState {
  activeId: string | null;
  providers: ProviderSummary[];
  message?: string | null;
}

export interface ProviderInput {
  id?: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  apiStyle?: "chat" | "responses";
  reasoningEfforts?: import("@/protocol/messages").ReasoningEffort[];
  /** Omit to keep a saved key, use empty string to remove it. */
  apiKey?: string;
}

/** True where provider profiles can be listed and changed: the desktop app, or the preview fixture. */
export function canManageProviders(): boolean {
  return isTauriRuntime() || isDemoHostEnabled();
}

function requireDesktop(): void {
  if (!isTauriRuntime()) {
    throw new Error("Provider configuration is available in the Wright desktop app.");
  }
}

export const providerClient = {
  async list(): Promise<ProviderState> {
    if (isDemoHostEnabled()) return (await demoProviders()).list();
    requireDesktop();
    return invoke<ProviderState>("providers_list");
  },

  async save(provider: ProviderInput): Promise<ProviderState> {
    if (isDemoHostEnabled()) return (await demoProviders()).save(provider);
    requireDesktop();
    return invoke<ProviderState>("providers_save", { provider });
  },

  async select(id: string): Promise<ProviderState> {
    if (isDemoHostEnabled()) return (await demoProviders()).select(id);
    requireDesktop();
    return invoke<ProviderState>("providers_select", { id });
  },

  async clearKey(id: string): Promise<ProviderState> {
    if (isDemoHostEnabled()) return (await demoProviders()).clearKey(id);
    requireDesktop();
    return invoke<ProviderState>("providers_clear_key", { id });
  },

  async loginChatGpt(): Promise<ProviderState> {
    if (isDemoHostEnabled()) return (await demoProviders()).loginChatGpt();
    requireDesktop();
    return invoke<ProviderState>("providers_chatgpt_login");
  },

  /** Sign in to ChatGPT for pictures from a chat on another provider: the provider in use stays, and the backend is not restarted. */
  async connectChatGpt(): Promise<ProviderState> {
    if (isDemoHostEnabled()) return (await demoProviders()).connectChatGpt();
    requireDesktop();
    return invoke<ProviderState>("providers_chatgpt_connect");
  },

  async logoutChatGpt(): Promise<ProviderState> {
    if (isDemoHostEnabled()) return (await demoProviders()).logoutChatGpt();
    requireDesktop();
    return invoke<ProviderState>("providers_chatgpt_logout");
  },

};
