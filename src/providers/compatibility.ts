import { randomUUID } from "node:crypto";
import { Agent } from "../agent/agent.js";
import type { ProviderAdapter } from "./types.js";
import type { ReasoningEffort } from "../agent/types.js";

/** Small, explicit, two-turn capability check. Never receives Studio tools. */
export async function checkToolConnection(adapter: ProviderAdapter, model: string, reasoningEffort?: ReasoningEffort): Promise<void> {
  const token = randomUUID();
  let verified = false;
  const agent = new Agent({
    adapter, model, maxIterations: 2, maxRetries: 0, maxTokens: 2048,
    requestTimeoutMs: 20_000, verbose: false, reasoningEffort,
    configureReasoningEffort: reasoningEffort !== undefined,
    tools: [{
      name: "wright_connection_probe",
      description: "Synthetic connection test. Return the verification token. No external side effects.",
      parameters: [{ name: "sample", type: "object", required: true, schema: {
        type: "object", properties: {
          label: {type: "string"}, values: {type: "array", items: {type: "number"}},
        }, required: ["label", "values"], additionalProperties: false,
      }, description: "Use label=wright and values=[1,2,3]." }],
      execute: async (params) => {
        const sample = params.sample as {label?: unknown; values?: unknown};
        verified = sample.label === "wright" && JSON.stringify(sample.values) === "[1,2,3]";
        return verified ? {ok: true, display: token, data: {token}} : {ok: false, error: "Incorrect probe arguments."};
      },
    }],
  });
  const result = await agent.run('Connection check: call wright_connection_probe with {"sample":{"label":"wright","values":[1,2,3]}}. Then reply with exactly the token returned by that tool.');
  const answer = result.messages.filter((message) => message.role === "assistant" && !message.tool_calls?.length).at(-1)?.content;
  if (!verified || !result.completed || !answer?.includes(token)) {
    throw new Error("This model/endpoint did not complete a streamed tool call and result follow-up. Check the API style and that the model supports tools.");
  }
}
