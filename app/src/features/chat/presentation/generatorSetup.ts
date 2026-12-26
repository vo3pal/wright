/**
 * Roblox's generators (generate_mesh, generate_material, generate_animation)
 * run through Roblox Studio's own MCP server. When a call fails because that
 * server is not connected to the place, the chat says so in the open, with
 * what to do, instead of leaving it inside a collapsed failed row.
 */
import type { ToolCallState, Turn } from "@/state/turnReducer";

export const STUDIO_GENERATORS: ReadonlySet<string> = new Set(["generate_mesh", "generate_material", "generate_animation"]);

/** The clicks in Studio that switch its MCP server on. */
export const STUDIO_MCP_STEPS = [
  "In Roblox Studio, open Assistant.",
  "Click “…” and choose Manage MCP Servers.",
  "Turn on “Enable Studio as MCP server”.",
  "Leave the place open.",
] as const;

export interface GeneratorSetupProblem {
  title: string;
  detail: string;
}

const firstSentence = (text: string) => /^.*?[.!?](?=\s|$)/su.exec(text.trim())?.[0] ?? text.trim();

/** Why a generator could not reach Studio, chosen from the result's code; null for any other outcome. */
export function generatorSetupProblem(call: Pick<ToolCallState, "name" | "result">): GeneratorSetupProblem | null {
  if (!STUDIO_GENERATORS.has(call.name) || !call.result || call.result.ok) return null;
  switch (call.result.code) {
    case "studio_mcp_off":
      return { title: "Studio's MCP server is not connected", detail: "Nothing was generated. Roblox's generators run through it: in Studio, open Assistant, click “…”, choose Manage MCP Servers and turn on “Enable Studio as MCP server”. Then ask again." };
    case "studio_mcp_other_place":
      return { title: "Studio's MCP server is connected to another place", detail: `Nothing was generated. ${firstSentence(call.result.error)}` };
    case "studio_mcp_ambiguous":
      return { title: "More than one Studio window has this place open", detail: "Nothing was generated. Close the other windows so a generation cannot land in the wrong one, then ask again." };
    case "studio_not_connected":
      return { title: "Wright is not connected to Studio", detail: "Nothing was generated. Open the place in Studio and turn the Wright plugin on, then ask again." };
    case "studio_mcp":
      return { title: "Studio's MCP server could not be reached", detail: firstSentence(call.result.error) };
    default:
      return null;
  }
}

/** One notice per turn: only the newest call that failed this way carries it. */
export function showsGeneratorSetupNotice(turn: Turn, call: ToolCallState): boolean {
  if (!generatorSetupProblem(call)) return false;
  return !Object.values(turn.toolCalls).some((other) => other.ordinal > call.ordinal && generatorSetupProblem(other));
}
