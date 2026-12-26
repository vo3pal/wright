/**
 * In-memory provider profiles for the browser preview (`?demo=1`). Nothing
 * here is saved, signed in to, or sent anywhere: it only lets the provider
 * page be clicked through without the desktop app.
 */
import { switchDemoProvider } from "./demoHost";
import type { ProviderInput, ProviderState, ProviderSummary } from "./providers";

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function fixture(activeId: string): ProviderSummary[] {
  const profile = (id: ProviderSummary["kind"], name: string, baseUrl: string, model: string, configured = false): ProviderSummary =>
    ({ id, kind: id, name, baseUrl, model, configured, active: false });
  // ?image=connect previews a picture asked for with no ChatGPT subscription connected.
  const signedOut = new URLSearchParams(window.location.search).get("image") === "connect";
  // ?onboarding=1 and ?provider=none start with nothing connected, as a fresh install does.
  const blank = new URLSearchParams(window.location.search).get("onboarding") === "1" || new URLSearchParams(window.location.search).get("provider") === "none";
  const list: ProviderSummary[] = [
    { ...profile("chatgpt", "Codex", "https://chatgpt.com/backend-api/codex", "gpt-6.3-astra", !signedOut), accountEmail: signedOut ? null : "demo@wright.example" },
    profile("claude-code", "Claude Code", "https://claude.ai", "default", true),
    profile("antigravity", "Antigravity", "https://antigravity.google", "gemini-4-neon", true),
    profile("openrouter", "OpenRouter", "https://openrouter.ai/api/v1", "openai/gpt-6.3-astra", true),
    profile("openai", "OpenAI", "https://api.openai.com/v1", "gpt-6.3-astra"),
    profile("anthropic", "Anthropic", "https://api.anthropic.com/v1", "claude-sonnet-5.5", true),
    profile("gemini", "Google Gemini", "https://generativelanguage.googleapis.com/v1beta", "gemini-4-neon"),
    profile("deepseek", "DeepSeek", "https://api.deepseek.com", "deepseek-v4.1-flash"),
    profile("kimi", "Kimi", "https://api.moonshot.ai/v1", "kimi-k3.1-pro"),
    profile("zai", "Z.AI", "https://api.z.ai/api/paas/v4", "glm-5.4"),
    { id: "compatible-demo", kind: "compatible", name: "Ollama on this PC", baseUrl: "http://localhost:11434/v1", model: "qwen3-coder:30b", apiStyle: "chat", configured: true, active: false },
  ];
  // The program rows stay "configured" either way: the host reports whether each program is signed in.
  const shown = blank
    ? list.filter((entry) => entry.kind !== "compatible").map((entry) => ({ ...entry, configured: entry.kind === "claude-code" || entry.kind === "antigravity", accountEmail: null }))
    : list;
  return shown.map((entry) => ({ ...entry, active: entry.id === activeId }));
}

class DemoProviders {
  private providers = fixture(new URLSearchParams(window.location.search).get("provider") === "chatgpt" ? "chatgpt" : "openrouter");

  private state(message?: string): ProviderState {
    return {
      activeId: this.providers.find((entry) => entry.active)?.id ?? null,
      providers: this.providers.map((entry) => ({ ...entry })),
      message: message ?? null,
    };
  }

  private activate(id: string): void {
    this.providers = this.providers.map((entry) => ({ ...entry, active: entry.id === id }));
    const active = this.providers.find((entry) => entry.active);
    // The desktop app restarts the backend on the chosen provider; the demo backend plays along, and ignores the one it already runs.
    if (active) switchDemoProvider(active);
  }

  async list(): Promise<ProviderState> {
    await wait(new URLSearchParams(window.location.search).get("slow") === "1" ? 60_000 : 250);
    return this.state();
  }

  async save(input: ProviderInput): Promise<ProviderState> {
    await wait(500);
    if (input.apiKey === "fail-demo-key") throw new Error("The provider rejected this key (401). Check it and try again.");
    const id = input.id ?? `compatible-${Date.now()}`;
    const existing = this.providers.find((entry) => entry.id === id);
    const next: ProviderSummary = {
      ...(existing ?? { active: false, configured: false }),
      id,
      name: input.name,
      kind: input.kind,
      baseUrl: input.baseUrl,
      model: input.model,
      apiStyle: input.apiStyle,
      reasoningEfforts: input.reasoningEfforts,
      configured: existing?.configured || input.kind === "compatible" || !!input.apiKey,
    };
    this.providers = existing ? this.providers.map((entry) => entry.id === id ? next : entry) : [...this.providers, next];
    this.activate(id);
    return this.state();
  }

  async select(id: string): Promise<ProviderState> {
    await wait(350);
    this.activate(id);
    return this.state();
  }

  async clearKey(id: string): Promise<ProviderState> {
    await wait(300);
    // As in the desktop app, a custom connection needs no key, so it stays connected.
    this.providers = this.providers.map((entry) => entry.id === id && entry.kind !== "compatible" ? { ...entry, configured: false } : entry);
    return this.state();
  }

  async loginChatGpt(): Promise<ProviderState> {
    await wait(1200);
    this.providers = this.providers.map((entry) => entry.kind === "chatgpt" ? { ...entry, configured: true, accountEmail: "demo@wright.example" } : entry);
    this.activate("chatgpt");
    return this.state();
  }

  async connectChatGpt(): Promise<ProviderState> {
    await wait(1200);
    // Signed in for pictures only: the provider in use stays as it is.
    this.providers = this.providers.map((entry) => entry.kind === "chatgpt" ? { ...entry, configured: true, accountEmail: "demo@wright.example" } : entry);
    return this.state();
  }

  async logoutChatGpt(): Promise<ProviderState> {
    await wait(400);
    this.providers = this.providers.map((entry) => entry.kind === "chatgpt" ? { ...entry, configured: false, active: false, accountEmail: null } : entry);
    return this.state("ChatGPT has been disconnected from this device.");
  }
}

let instance: DemoProviders | null = null;
export const demoProviders = (): DemoProviders => (instance ??= new DemoProviders());
