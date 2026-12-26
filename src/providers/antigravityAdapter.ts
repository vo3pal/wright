/**
 * The provider entry for the Antigravity CLI. It lists the models the user's
 * Google AI plan offers; it never streams, because an Antigravity run goes
 * through the CLI runner (src/agent/cliRunner.ts) and not through a provider
 * request.
 */
import { join } from "node:path";
import { antigravityPaths, antigravityPrompt, antigravityUsage, findAntigravity, isAuthError, probeAntigravity, type AntigravityModel } from "./cli/antigravity.js";
import type { UsageReport } from "./usage.js";
import type { CliCommand } from "./cli/claudeCode.js";
import { ProviderError, type ProviderAdapter, type ProviderModel, type ProviderRequest, type ProviderStreamEvent } from "./types.js";

export const ANTIGRAVITY_PROVIDER_LABEL = "Antigravity";

/** One Antigravity model as Wright's catalog describes any model. */
export function antigravityCatalogModel(model: AntigravityModel): ProviderModel {
  // Gemini models take a 1M-token window; the CLI reports the real size during a run.
  const window = /^claude/i.test(model.value) ? 200_000 : 1_048_576;
  return {
    id: model.value,
    name: model.displayName,
    provider: ANTIGRAVITY_PROVIDER_LABEL,
    createdAt: null,
    contextLength: window,
    maxOutputTokens: 65_536,
    metadata: { source: "Antigravity CLI", fetchedAt: Date.now(), status: "verified", scope: "route" },
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    supportsReasoning: model.efforts.length > 0,
    reasoningEfforts: model.efforts,
    defaultReasoningEffort: model.defaultEffort,
    reasoningMandatory: model.efforts.length > 0,
    // A subscription has no per-token price.
    pricing: { promptPer1M: null, completionPer1M: null, cachedPromptPer1M: null },
    deprecated: false,
  };
}

export class AntigravityAdapter implements ProviderAdapter {
  readonly id = "antigravity" as const;
  readonly displayName: string;
  /** How the program is located. The host replaces it where a stand-in is allowed. */
  findCommand: () => CliCommand | null = findAntigravity;
  /** Wright's folder for Antigravity. The host sets it to its data folder. */
  dataDir = join(process.cwd(), ".wright-antigravity");

  constructor(config: { displayName: string }) {
    this.displayName = config.displayName;
  }

  async *stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderStreamEvent> {
    if (request.tools.length > 0) {
      throw new ProviderError({
        provider: this.id, code: "cli_provider", retryable: false,
        message: "The Antigravity CLI runs its own agent loop; it has no direct model endpoint for this request.",
      });
    }
    const command = this.findCommand();
    if (!command) {
      throw new ProviderError({ provider: this.id, code: "cli_missing", retryable: false, message: "The Antigravity CLI is not installed on this computer." });
    }
    const system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n").trim() || undefined;
    const prompt = request.messages.filter((message) => message.role !== "system").map((message) => message.content).join("\n\n").trim();
    const text = await antigravityPrompt(command, antigravityPaths(this.dataDir), {
      model: request.model || undefined,
      effort: request.configureReasoningEffort ? request.reasoningEffort : undefined,
      system,
      prompt,
      timeoutMs: request.timeoutMs,
      signal,
    });
    if (text) yield { type: "text_delta", text };
    yield { type: "finish", reason: "stop" };
  }

  /** The plan's weekly and 5-hour limits, as the CLI's own `agy usage` reports them. */
  async usage(signal: AbortSignal): Promise<UsageReport | null> {
    const command = this.findCommand();
    if (!command) return null;
    const report = await antigravityUsage(command, antigravityPaths(this.dataDir), { signal });
    return report ?? { windows: [], source: "live", note: "The Antigravity CLI did not report its quota. Check that it is signed in." };
  }

  async listModels(signal: AbortSignal): Promise<ProviderModel[]> {
    const command = this.findCommand();
    if (!command) throw new ProviderError({ provider: this.id, code: "cli_missing", retryable: false, message: "The Antigravity CLI is not installed on this computer." });
    if (signal.aborted) throw new ProviderError({ provider: this.id, code: "aborted", retryable: true, message: "Cancelled." });
    try {
      const probe = await probeAntigravity(command, antigravityPaths(this.dataDir));
      return probe.models.map(antigravityCatalogModel);
    } catch (error) {
      if (isAuthError(error)) throw new ProviderError({ provider: this.id, code: "provider_auth", retryable: false, message: "The Antigravity CLI is not signed in. Open Settings, Providers, Antigravity, and sign in." });
      throw error;
    }
  }
}
