import type { ToolMediaRef } from "@/protocol/agentEvents";
import type { Turn } from "@/state/turnReducer";

/** One picture a chat generated, with what the viewer shows beside it. */
export interface GeneratedPicture {
  /** The tool call that made it; stable across re-renders. */
  key: string;
  media: ToolMediaRef;
  file: string;
  prompt: string;
  reused: boolean;
}

/** Every picture generated in a chat, oldest first, in the order they appear in the transcript. */
export function generatedPictures(turns: readonly Turn[]): GeneratedPicture[] {
  const pictures: GeneratedPicture[] = [];
  for (const turn of turns) {
    const calls = Object.values(turn.toolCalls)
      .filter((call) => call.name === "generate_image" && call.result?.ok === true && (call.result.media?.length ?? 0) > 0)
      .sort((a, b) => a.ordinal - b.ordinal);
    for (const call of calls) {
      const result = call.result;
      if (!result?.ok) continue;
      const data = result.data as { reused?: unknown; results?: unknown } | undefined;
      // A set made in one call: each picture's prompt is the images entry its row names.
      const items = Array.isArray(call.params.images) ? call.params.images as Array<{ name?: unknown; prompt?: unknown }> : null;
      const rows = Array.isArray(data?.results) ? data.results as Array<{ name?: unknown; file?: unknown; reused?: unknown }> : [];
      result.media!.forEach((media, index) => {
        const file = media.label?.trim() || "Generated image";
        const row = rows.find((candidate) => candidate.file === file);
        const item = items?.find((candidate) => candidate.name === row?.name);
        const prompt = items ? item?.prompt : call.params.prompt;
        pictures.push({
          key: `${turn.runId}:${call.toolCallId}${index ? `:${index}` : ""}`,
          media,
          file,
          prompt: typeof prompt === "string" ? prompt : "",
          reused: items ? row?.reused === true : data?.reused === true,
        });
      });
    }
  }
  return pictures;
}
