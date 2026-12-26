/**
 * The provider entry for Claude Code. It lists the models the user's sign-in
 * offers; it never streams, because a Claude Code run goes through the CLI
 * runner (src/agent/cliRunner.ts) and not through a provider request.
 */
import { claudeCodeModels, claudeCodePrompt, findClaudeCode, type ClaudeModel, type CliCommand } from "./cli/claudeCode.js";
import { ProviderError, type ProviderAdapter, type ProviderModel, type ProviderRequest, type ProviderStreamEvent } from "./types.js";

export const CLAUDE_CODE_PROVIDER_LABEL = "Claude Code";

/** One Claude Code model as Wright's catalog describes any model. */
export function claudeCatalogModel(model: ClaudeModel): ProviderModel {
  const window = /\[1m\]/i.test(`${model.value} ${model.resolvedModel ?? ""}`) ? 1_000_000 : 200_000;
  return {
    id: model.value,
    name: model.value === "default" && model.resolvedModel ? `Default (${model.resolvedModel.replace(/\[1m\]$/i, "")})` : model.displayName,
    provider: CLAUDE_CODE_PROVIDER_LABEL,
    createdAt: null,
    contextLength: window,
    maxOutputTokens: 32_000,
    metadata: { source: "Claude Code", fetchedAt: Date.now(), status: "verified", scope: "route" },
    inputModalities: ["text", "image"],
    outputModalities: ["text"],
    supportsReasoning: model.efforts.length > 0,
    reasoningEfforts: model.efforts,
    serviceTiers: model.fastMode ? ["default", "priority"] : undefined,
    fastModeUnavailable: model.fastModeUnavailable,
    defaultReasoningEffort: model.efforts.includes("high") ? "high" : model.efforts[0] ?? null,
    reasoningMandatory: model.efforts.length > 0,
    // A subscription has no per-token price.
    pricing: { promptPer1M: null, completionPer1M: null, cachedPromptPer1M: null },
    deprecated: false,
  };
}

export class ClaudeCodeAdapter implements ProviderAdapter {
  readonly id = "claude-code" as const;
  readonly displayName: string;
  /** How the program is located. The host replaces it where a stand-in is allowed. */
  findCommand: () => CliCommand | null = findClaudeCode;

  constructor(config: { displayName: string }) {
    this.displayName = config.displayName;
  }

  async *stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderStreamEvent> {
    if (request.tools.length > 0) {
      throw new ProviderError({
        provider: this.id, code: "cli_provider", retryable: false,
        message: "Claude Code runs its own agent loop; it has no direct model endpoint for this request.",
      });
    }
    const command = this.findCommand();
    if (!command) {
      throw new ProviderError({ provider: this.id, code: "cli_missing", retryable: false, message: "Claude Code is not installed on this computer." });
    }
    const system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n").trim() || undefined;
    const prompt = request.messages.filter((message) => message.role !== "system").map((message) => message.content).join("\n\n").trim();
    const text = await claudeCodePrompt(command, {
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

  async listModels(signal: AbortSignal): Promise<ProviderModel[]> {
    const command = this.findCommand();
    if (!command) throw new ProviderError({ provider: this.id, code: "cli_missing", retryable: false, message: "Claude Code is not installed on this computer." });
    return (await claudeCodeModels(command, signal)).map(claudeCatalogModel);
  }
}
