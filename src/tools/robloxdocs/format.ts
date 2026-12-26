import { parse as parseYaml } from "yaml";
import { ancestors, plainDoc, type DocEntry, type DocsIndex } from "./indexer.js";
import type { SearchHit } from "./search.js";
import { CREATOR_SITE } from "./sources.js";

/** creator-docs markdown → compact plain text the model reads well. */
export function cleanMarkdown(text = ""): string {
  const cleaned = text
    .replace(/<figure[\s\S]*?<\/figure>/g, "")
    .replace(/<table[\s\S]*?<\/table>/g, "(table omitted; see the Docs link)")
    .replace(/^(\s*)```(\w+)[^\n]*$/gm, "$1```$2")
    .replace(/<(img|video|iframe)\b[^>]*\/?>(?:[\s\S]*?<\/\1>)?/g, "")
    .replace(/<Alert severity="(\w+)">\s*/g, (_m, level: string) => `${level[0]!.toUpperCase()}${level.slice(1)}: `)
    .replace(/<TabItem label="([^"]+)">/g, "\n[$1]\n")
    .replace(/<\/?[A-Za-z][^>]*>/g, "")
    .replace(/`(Class|Datatype|Enum|Global|Library)\.([^`|]+?)(?:\|([^`]+))?`/g, (_m, prefix: string, target: string, label?: string) =>
      `\`${label ?? (prefix === "Enum" ? `Enum.${target}` : target.replace(/^(LuaGlobals|RobloxGlobals)\./, ""))}\``)
    .replace(/\[([^\]]+)\]\((?!https?:)([^)#\s]+?)\.md(?:#[^)]*)?\)/g, (_m, label: string, path: string) => {
      const slug = path.replace(/^(\.\.\/)+|^\.\//g, "").replace(/^\//, "");
      return `${label} (guide:${slug})`;
    })
    .replace(/\[([^\]]+)\]\((?!https?:)[^)]*\)/g, "$1")
    .replace(/&nbsp;/g, " ").replace(/&times;/g, "×").replace(/&dagger;/g, "†")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return unwrap(cleaned);
}

/** Join hard-wrapped prose lines; code blocks, lists, headings and tables keep their breaks. */
function unwrap(text: string): string {
  const out: string[] = [];
  const structural = (value: string) => /^\s*([-*+]\s|\d+[.)]\s|#|\||>|```|\[|\$)/.test(value);
  let fence = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) { fence = !fence; out.push(line); continue; }
    const previous = out.at(-1);
    if (!fence && previous?.trim() && line.trim() && !structural(line) && !/^\s*(```|#|\|)/.test(previous)) {
      out[out.length - 1] = `${previous} ${line.trim()}`;
    } else out.push(line);
  }
  return out.join("\n");
}

const oneLine = (text: string, max = 180): string => {
  const flat = cleanMarkdown(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

const KIND_LABEL: Record<DocEntry["kind"], string> = {
  class: "class", property: "property", method: "method", event: "event", callback: "callback",
  enum: "enum", enumitem: "enum item", datatype: "data type", constructor: "constructor", "datatype-member": "data type member",
  library: "library", function: "function", global: "global", guide: "guide",
};

export function formatSearch(index: DocsIndex, query: string, hits: SearchHit[], limit: number, offset: number, cachedAt?: number): string {
  const page = hits.slice(offset, offset + limit);
  if (!page.length) {
    return `No Roblox docs match "${query}"${offset ? " on this page" : ""}. Try the exact API name (e.g. "TweenService:Create", "Enum.KeyCode"), a shorter phrase, or kind:"guide" for how-to articles.`;
  }
  const lines = [`Roblox engine docs (client ${index.version}${cachedAt ? `, synced ${new Date(cachedAt).toISOString().slice(0, 10)}` : ""}): ${offset + 1}–${offset + page.length} of ${hits.length} matches for "${query}"`];
  page.forEach((hit, i) => {
    const entry = hit.entry;
    const tags = entry.tags.filter(tag => !["Service", "NotCreatable"].includes(tag) || entry.kind === "class");
    const head = entry.kind === "guide" ? `${entry.name}  [guide ${entry.id}]` : `${entry.signature?.split("\n")[0] ?? entry.id}  [${KIND_LABEL[entry.kind]}${tags.length ? `; ${tags.join(", ")}` : ""}]`;
    const extra = entry.signature?.includes("\n") ? `  (+${entry.signature.split("\n").length - 1} overloads)` : "";
    lines.push(`${offset + i + 1}. ${head}${extra}`);
    if (entry.summary) lines.push(`   ${oneLine(entry.summary)}`);
  });
  const rest = hits.length - offset - page.length;
  lines.push("", `Read full details (description, typed parameters, returns, code sample, members) with read_roblox_docs({"name":"${page[0]!.entry.id}"}).${rest > 0 ? ` ${rest} more: pass page:${Math.floor(offset / limit) + 2}.` : ""}`);
  return lines.join("\n");
}

type YamlParam = { name?: string; type?: string; default?: unknown; summary?: string };
type YamlMember = { name?: string; summary?: string; description?: string; parameters?: YamlParam[]; returns?: YamlParam[]; type?: string; tags?: string[];
  deprecation_message?: string; security?: unknown; thread_safety?: string; value?: number; category?: string; operation?: string };
type YamlPage = { name?: string; type?: string; summary?: string; description?: string; inherits?: string[]; tags?: string[]; deprecation_message?: string;
  properties?: YamlMember[]; methods?: YamlMember[]; events?: YamlMember[]; callbacks?: YamlMember[]; constructors?: YamlMember[]; functions?: YamlMember[];
  constants?: YamlMember[]; math_operations?: YamlMember[]; items?: YamlMember[] };

export function parseReference(text: string): YamlPage | null {
  try {
    const value = parseYaml(text, { maxAliasCount: 50 }) as unknown;
    return value && typeof value === "object" ? value as YamlPage : null;
  } catch { return null; }
}

function yamlParams(list: YamlParam[] = []): string {
  return list.map(p => `${p.name}${p.type ? `: ${p.type}` : ""}${p.default !== null && p.default !== undefined && p.default !== "" ? ` = ${String(p.default)}` : ""}`).join(", ");
}
function yamlReturns(list: YamlParam[] = []): string {
  const types = list.map(r => r.type ?? "?").filter(type => type !== "void" && type !== "()");
  return types.length ? `: ${types.length > 1 ? `(${types.join(", ")})` : types[0]}` : "";
}
function yamlSignature(member: YamlMember, kind: "call" | "event" | "callback" | "property"): string {
  if (kind === "property") return `${member.name}: ${member.type ?? "?"}`;
  if (kind === "event") return `${member.name}(${yamlParams(member.parameters)})`;
  if (kind === "callback") return `${member.name} = function(${yamlParams(member.parameters)})${yamlReturns(member.returns)}`;
  return `${member.name}(${yamlParams(member.parameters)})${yamlReturns(member.returns)}`;
}
const memberTags = (member: YamlMember): string => {
  const tags = (member.tags ?? []).filter(Boolean);
  if (typeof member.security === "string" && member.security !== "None") tags.push(member.security);
  else if (member.security && typeof member.security === "object") {
    const sec = member.security as { read?: string; write?: string };
    if (sec.read && sec.read !== "None") tags.push(`read: ${sec.read}`);
    if (sec.write && sec.write !== "None") tags.push(`write: ${sec.write}`);
  }
  return tags.length ? ` [${tags.join(", ")}]` : "";
};
const shortName = (name = ""): string => name.split(/[.:]/).at(-1) ?? name;

function sampleBlock(index: DocsIndex, entry: DocEntry): string {
  const sample = entry.docKey ? index.docs[entry.docKey]?.code_sample?.trim() : "";
  return sample ? `\n\n## Code sample\n\`\`\`lua\n${sample}\n\`\`\`` : "";
}

function link(index: DocsIndex, entry: DocEntry): string {
  if (entry.kind === "guide") return `${CREATOR_SITE}${entry.page!.replace(/(\/index)?\.md$/, "")}`;
  return (entry.docKey && index.docs[entry.docKey]?.learn_more_link) || (entry.page ? `${CREATOR_SITE}${entry.page.replace(/\.yaml$/, "")}` : "");
}

function memberDetail(member: YamlMember, kind: "call" | "event" | "callback" | "property"): string[] {
  const lines = [`${yamlSignature(member, kind)}${memberTags(member)}`];
  if (member.thread_safety) lines.push(`Thread safety: ${member.thread_safety}`);
  if (member.deprecation_message) lines.push(`DEPRECATED: ${oneLine(member.deprecation_message, 400)}`);
  const body = cleanMarkdown(member.description || member.summary || "");
  if (body) lines.push("", body);
  if (member.parameters?.length) {
    lines.push("", kind === "event" ? "Event arguments:" : "Parameters:");
    for (const p of member.parameters) lines.push(`- ${p.name}: ${p.type ?? "?"}${p.default !== null && p.default !== undefined && p.default !== "" ? ` (default ${String(p.default)})` : ""}${p.summary ? ` — ${oneLine(p.summary, 400)}` : ""}`);
  }
  const returns = (member.returns ?? []).filter(r => r.type && r.type !== "void" && r.type !== "()");
  if (returns.length) {
    lines.push("", "Returns:");
    for (const r of returns) lines.push(`- ${r.type}${r.summary ? ` — ${oneLine(r.summary, 400)}` : ""}`);
  }
  return lines;
}

function listMembers(title: string, members: YamlMember[] | undefined, kind: "call" | "event" | "callback" | "property", includeDeprecated: boolean): string[] {
  const live = (members ?? []).filter(m => includeDeprecated || !(m.tags ?? []).includes("Deprecated"));
  if (!live.length) return [];
  const out = ["", `## ${title} (${live.length})`];
  for (const m of live) {
    const sig = yamlSignature({ ...m, name: shortName(m.name) }, kind);
    out.push(`- ${sig}${memberTags(m)}${m.summary ? ` — ${oneLine(m.summary, 150)}` : ""}`);
  }
  return out;
}

/** Members of a class from the dump when no YAML page is available. */
function dumpMembers(index: DocsIndex, owner: string): string[] {
  const list = (index.members.get(owner) ?? []).filter(m => !m.tags.includes("Deprecated"));
  const groups: Array<[string, DocEntry["kind"]]> = [["Properties", "property"], ["Methods", "method"], ["Events", "event"], ["Callbacks", "callback"]];
  const out: string[] = [];
  for (const [title, kind] of groups) {
    const items = list.filter(m => m.kind === kind);
    if (!items.length) continue;
    out.push("", `## ${title} (${items.length})`);
    for (const m of items) out.push(`- ${m.signature?.replace(`${owner}:`, "").replace(`${owner}.`, "").split("  --")[0]}${m.tags.length ? ` [${m.tags.join(", ")}]` : ""}${m.summary ? ` — ${oneLine(m.summary, 150)}` : ""}`);
  }
  return out;
}

function inheritedSummary(index: DocsIndex, name: string): string[] {
  const out: string[] = [];
  for (const ancestor of ancestors(index, name)) {
    const members = (index.members.get(ancestor) ?? []).filter(m => !m.tags.includes("Deprecated") && !m.tags.includes("Hidden") && !m.tags.some(t => /RobloxScriptSecurity|NotAccessible|LocalUserSecurity/.test(t)));
    if (!members.length) continue;
    const by = (kind: DocEntry["kind"]) => members.filter(m => m.kind === kind).map(m => m.name);
    const groups: Array<[string, string[]]> = [["properties", by("property")], ["methods", by("method")], ["events", by("event")]];
    const parts = groups.filter(([, names]) => names.length).map(([label, names]) => `${label}: ${names.join(", ")}`);
    out.push(`- From ${ancestor}: ${parts.join("; ")}`);
  }
  return out.length ? ["", "## Inherited members (read e.g. \"Instance:FindFirstChild\" for details)", ...out] : [];
}

/** Find the YAML member that documents this entry (handles overloads). */
function yamlMembersFor(page: YamlPage, entry: DocEntry): Array<{ member: YamlMember; kind: "call" | "event" | "callback" | "property" }> {
  const wanted = entry.id.replace(/^Enum\./, "");
  const target = (name?: string) => name === wanted || name?.replace(":", ".") === wanted.replace(":", ".") || shortName(name) === entry.name && entry.kind === "global";
  const groups: Array<[YamlMember[] | undefined, "call" | "event" | "callback" | "property"]> = [
    [page.methods, "call"], [page.functions, "call"], [page.constructors, "call"], [page.properties, "property"], [page.constants, "property"],
    [page.events, "event"], [page.callbacks, "callback"],
  ];
  const out: Array<{ member: YamlMember; kind: "call" | "event" | "callback" | "property" }> = [];
  for (const [list, kind] of groups) for (const member of list ?? []) if (target(member.name)) out.push({ member, kind });
  return out;
}

export interface ReadContext { index: DocsIndex; page: (path: string) => Promise<string>; includeDeprecated?: boolean }

/** Full text for one entry; the caller pages it. */
export async function renderEntry(ctx: ReadContext, entry: DocEntry): Promise<string> {
  const { index } = ctx;
  let page: YamlPage | null = null;
  let pageNote = "";
  if (entry.page && entry.kind !== "guide") {
    try { page = parseReference(await ctx.page(entry.page)); }
    catch (error) { pageNote = `\n(Full reference page unavailable: ${(error as Error).message}. Showing the summary from Studio's bundled docs.)`; }
  }
  const header = (title: string) => [`# ${title}`, `Docs: ${link(index, entry)}`];
  const enDoc = plainDoc(entry.docKey ? index.docs[entry.docKey]?.documentation : "");

  switch (entry.kind) {
    case "guide": {
      const raw = await ctx.page(entry.page!);
      const front = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
      let title = entry.name, description = "";
      if (front) {
        title = /^title:\s*(.+)$/m.exec(front[1]!)?.[1]?.replace(/^['"]|['"]$/g, "") ?? title;
        description = /^description:\s*(.+)$/m.exec(front[1]!)?.[1]?.replace(/^['"]|['"]$/g, "") ?? "";
      }
      return [`# ${title} (guide)`, `Docs: ${link(index, entry)}`, description, "", cleanMarkdown(front ? raw.slice(front[0].length) : raw)].join("\n");
    }
    case "class": {
      const cls = index.classes.get(entry.name)!;
      const chain = ancestors(index, entry.name);
      const lines = [...header(`${entry.name} (class${chain.length ? ` : ${chain.join(" → ")}` : ""})`)];
      const tags = page?.tags?.length ? page.tags : entry.tags;
      if (tags.length) lines.push(`Tags: ${tags.join(", ")}${tags.includes("Service") ? `  — get it with game:GetService("${entry.name}")` : tags.includes("NotCreatable") ? "" : `  — create with Instance.new("${entry.name}")`}`);
      if (page?.deprecation_message) lines.push(`DEPRECATED: ${oneLine(page.deprecation_message, 400)}`);
      lines.push("", cleanMarkdown(page?.description || page?.summary || enDoc));
      if (page) {
        lines.push(...listMembers("Properties", page.properties, "property", !!ctx.includeDeprecated), ...listMembers("Methods", page.methods, "call", !!ctx.includeDeprecated),
          ...listMembers("Events", page.events, "event", !!ctx.includeDeprecated), ...listMembers("Callbacks", page.callbacks, "callback", !!ctx.includeDeprecated));
      } else lines.push(...dumpMembers(index, cls.Name));
      lines.push(...inheritedSummary(index, entry.name));
      return lines.join("\n") + sampleBlock(index, entry) + pageNote;
    }
    case "enum": {
      const en = index.enums.get(entry.name)!;
      const lines = [...header(`Enum.${entry.name} (enum)`), "", cleanMarkdown(page?.description || page?.summary || enDoc), "", "## Items"];
      const yamlItems = new Map((page?.items ?? []).map(item => [item.name, item]));
      for (const item of en.Items) {
        const doc = yamlItems.get(item.Name);
        if ((item.Tags ?? []).includes("Deprecated") && !ctx.includeDeprecated) continue;
        lines.push(`- Enum.${entry.name}.${item.Name} = ${item.Value}${(item.Tags ?? []).length ? ` [${item.Tags!.join(", ")}]` : ""}${doc?.summary ? ` — ${oneLine(doc.summary, 220)}` : ""}`);
      }
      return lines.join("\n") + pageNote;
    }
    case "datatype":
    case "library": {
      const lines = [...header(`${entry.name} (${entry.kind === "library" ? "library" : "data type"})`), "", cleanMarkdown(page?.description || page?.summary || enDoc)];
      if (page) {
        lines.push(...listMembers("Constructors", page.constructors?.map(c => ({ ...c, name: `${entry.name}.${shortName(c.name)}` })), "call", !!ctx.includeDeprecated).map(line => line.replace(/^- (\w+)\(/, `- ${entry.name}.$1(`)));
        lines.push(...listMembers("Properties", page.properties, "property", !!ctx.includeDeprecated), ...listMembers("Constants", page.constants, "property", !!ctx.includeDeprecated),
          ...listMembers(entry.kind === "library" ? "Functions" : "Functions", page.functions, "call", !!ctx.includeDeprecated).map(line => entry.kind === "library" ? line.replace(/^- (\w+)\(/, `- ${entry.name}.$1(`) : line),
          ...listMembers("Methods", page.methods, "call", !!ctx.includeDeprecated));
        const ops = page.math_operations ?? [];
        if (ops.length) lines.push("", "## Math operations", ...ops.map(op => `- ${(op as YamlMember & { type_a?: string; type_b?: string; return_type?: string }).type_a ?? entry.name} ${op.operation ?? "?"} ${(op as { type_b?: string }).type_b ?? ""} → ${(op as { return_type?: string }).return_type ?? "?"}${op.summary ? ` — ${oneLine(op.summary, 150)}` : ""}`));
      } else {
        const members = index.members.get(entry.name) ?? [];
        if (members.length) lines.push("", "## Members", ...members.map(m => `- ${m.signature?.split("\n")[0]}${m.summary ? ` — ${oneLine(m.summary, 150)}` : ""}`));
      }
      return lines.join("\n") + sampleBlock(index, entry) + pageNote;
    }
    case "enumitem": {
      const owner = entry.owner!;
      const yamlItem = page?.items?.find(item => item.name === entry.name);
      return [...header(`${entry.id} (enum item)`), `${entry.signature}`, "", cleanMarkdown(yamlItem?.summary || enDoc || entry.summary),
        "", `Part of ${owner}: ${cleanMarkdown(page?.summary || entry.summary).replace(/\.$/, "")}. Read "${owner}" for every item.`].join("\n") + pageNote;
    }
    default: {
      const kindLabel = KIND_LABEL[entry.kind];
      const found = page ? yamlMembersFor(page, entry) : [];
      const lines = [...header(`${entry.id} (${kindLabel}${entry.owner ? ` of ${entry.owner}` : ""})`)];
      if (found.length) {
        found.forEach(({ member, kind }, i) => {
          if (found.length > 1) lines.push("", `## Overload ${i + 1}`);
          else lines.push("");
          lines.push(...memberDetail(member, kind));
        });
      } else {
        lines.push("", entry.signature ?? entry.id);
        if (entry.tags.length) lines.push(`Tags: ${entry.tags.join(", ")}`);
        lines.push("", enDoc || entry.summary);
        const params = entry.docKey ? index.docs[entry.docKey]?.params?.filter(p => p.name !== "self") : undefined;
        if (params?.length) lines.push("", "Parameters:", ...params.map(p => `- ${p.name}${index.docs[p.documentation]?.documentation ? ` — ${plainDoc(index.docs[p.documentation]!.documentation)}` : ""}`));
        const returns = entry.docKey ? index.docs[entry.docKey]?.returns : undefined;
        if (returns?.length) lines.push("", "Returns:", ...returns.map(key => `- ${plainDoc(index.docs[key]?.documentation) || "?"}`));
      }
      if (entry.kind === "event") lines.push("", `Usage: ${entry.owner === "Players" ? "game:GetService(\"Players\")" : `<${entry.owner}>`}.${entry.name}:Connect(function(...) end)  — also :Once(fn) and :Wait().`);
      if (entry.tags.includes("Yields")) lines.push("Note: this call yields (waits) until it completes.");
      return lines.join("\n") + sampleBlock(index, entry) + pageNote;
    }
  }
}

/** Slice long text at a line boundary and print the exact continuation call. */
export function pageText(text: string, name: string, offset: number, budget: number): string {
  if (offset >= text.length) return `Offset ${offset} is past the end of ${name} (${text.length} characters).`;
  const end = offset + budget;
  if (end >= text.length) return offset ? `${text.slice(offset)}\n\n(end of ${name})` : text;
  let cut = text.lastIndexOf("\n", end);
  if (cut <= offset + budget / 2) cut = end;
  return `${text.slice(offset, cut)}\n\n… ${text.length - cut} more characters. Continue with read_roblox_docs({"name":${JSON.stringify(name)},"offset":${cut}}).`;
}
