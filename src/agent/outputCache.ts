import type { Message } from "./types.js";

const READS = new Set(["get_tree", "get_children", "get_properties", "get_properties_tree", "read_script", "grep", "scan_script", "scan_scripts", "list_scripts", "read_context"]);

export function isSnapshotRead(name: string): boolean {
  return READS.has(name);
}

export function snapshotReadKey(name: string, params: unknown, output?: string): string {
  // An endLine beyond EOF and an exact EOF request produce the same snapshot.
  // Track the returned interval so changing the requested bound cannot disguise
  // a repeat of the same complete source read.
  const snapshotOutput = output?.replace(/^Fresh Studio read is unchanged from tool result [^\n]+\n\n/u, "");
  const interval = name === "read_script" && snapshotOutput
    ? /^(?:__noTruncate__)?Source of [^\n]+ \(lines (\d+)-(\d+) of \d+\):/u.exec(snapshotOutput)
    : null;
  if (interval && params && typeof params === "object" && !Array.isArray(params)) {
    params = { ...params, startLine: Number(interval[1]), endLine: Number(interval[2]) };
  }
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value && typeof value === "object") {
      return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
  };
  return `${name}:${canonical(params)}`;
}

/** Matches the one-line result that stands in for a repeated read. */
export const REPEATED_READ = /^(?:Fresh Studio read is unchanged|Skill text is unchanged) from tool result (\S+)\./u;

/** A fresh Studio read that returned exactly the text of a result still in the
 * conversation is answered with one line naming that result, so the same
 * source is not paid for twice. The comparison is against the live history, so
 * a result that compaction or a deleted turn removed is sent in full again.
 * Compaction expands these lines before it drops the result they name
 * (`restoreReadReferences`). */
export function repeatedReadNote(messages: readonly Message[], name: string, body: string): string | undefined {
  // A skill reloaded in the same conversation is the same text: point at it rather than paying for it again.
  const skill = name === "load_skill";
  if ((!READS.has(name) && !skill) || body.length < 500) return;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== "tool" || !message.tool_call_id || message.tool_outcome?.ok === false || message.content !== body) continue;
    const title = body.slice(0, 160).split("\n")[0]!;
    if (skill) return `Skill text is unchanged from tool result ${message.tool_call_id}. That earlier load_skill result in this conversation ("${title.replace(/^__noTruncate__/, "")}") is exactly what this call would return: follow it from there instead of loading it again.`;
    return `Fresh Studio read is unchanged from tool result ${message.tool_call_id}. Studio returned exactly the text of that earlier ${name} result in this conversation ("${title}"). It is current: use it instead of reading again.`;
  }
}
