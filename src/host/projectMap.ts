/**
 * A compact map of the connected place, injected at run start so the agent
 * does not spend its first turns on get_tree / read_script discovery.
 * Capped at about 2,500 tokens.
 */
export interface ProjectMapData {
  placeName?: string;
  services?: Array<{ name: string; children: number; descendants: number }>;
  scripts?: Array<{ path: string; class: string; lines: number }>;
  scriptCount?: number;
  selection?: Array<{ path: string; class: string }>;
  openScript?: string | null;
}

const MAX_CHARACTERS = 10_000;

export function buildProjectMap(data: ProjectMapData | undefined): string {
  if (!data) return "";
  const lines: string[] = [
    "STUDIO MAP (snapshot taken when this request started; re-read before relying on details):",
  ];
  if (data.placeName) lines.push(`Place: ${data.placeName}`);
  const services = (data.services ?? []).filter((service) => service.descendants > 0);
  if (services.length) {
    lines.push("Services: " + services.map((service) =>
      `${service.name} (${service.children} children, ${service.descendants} descendants)`).join("; "));
  }
  if (data.selection?.length) {
    lines.push("Selected in Studio: " + data.selection.map((item) => `${item.path} (${item.class})`).join(", "));
  }
  if (data.openScript) lines.push(`Open script editor tab: ${data.openScript}`);
  const scripts = data.scripts ?? [];
  if (scripts.length) {
    const total = data.scriptCount ?? scripts.length;
    lines.push(`Scripts (${total}${total > scripts.length ? `, first ${scripts.length} shown` : ""}):`);
    let used = lines.join("\n").length;
    let shown = 0;
    for (const script of scripts) {
      const line = `- ${script.path} (${script.class}, ${script.lines} lines)`;
      if (used + line.length + 1 > MAX_CHARACTERS) break;
      lines.push(line);
      used += line.length + 1;
      shown++;
    }
    if (shown < scripts.length) lines.push(`- … ${total - shown} more; use list_scripts to page through them.`);
  } else {
    lines.push("Scripts: none.");
  }
  return lines.join("\n");
}
