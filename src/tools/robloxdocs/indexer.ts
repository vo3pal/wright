/** Turns the raw API dump, Studio's api-docs JSON and the creator-docs file
 * list into one flat, searchable list of entries. Pure: no I/O. */

export type DocKind =
  | "class" | "property" | "method" | "event" | "callback"
  | "enum" | "enumitem"
  | "datatype" | "constructor" | "datatype-member"
  | "library" | "function" | "global"
  | "guide";

export interface DocEntry {
  /** Canonical, unique name: "TweenService:Create", "BasePart.Anchored",
   * "Enum.EasingStyle.Linear", "CFrame.new", "task.wait", "guide:workspace/raycasting". */
  id: string;
  kind: DocKind;
  name: string;
  owner?: string;
  summary: string;
  signature?: string;
  tags: string[];
  /** Key into the api-docs JSON. */
  docKey?: string;
  /** creator-docs path, relative to content/en-us. */
  page?: string;
  /** Precomputed lowercase search fields. */
  nameTokens: string[];
  ownerTokens: string[];
  textTokens: Set<string>;
  lowerId: string;
}

export interface ApiDocsEntry {
  documentation?: string;
  keys?: Record<string, string>;
  params?: Array<{ name: string; documentation: string }>;
  returns?: string[];
  learn_more_link?: string;
  code_sample?: string;
  overloads?: Record<string, string>;
}
export type ApiDocs = Record<string, ApiDocsEntry>;

interface DumpType { Category: string; Name: string }
interface DumpParam { Name: string; Type: DumpType; Default?: string }
interface DumpMember {
  MemberType: "Property" | "Function" | "Event" | "Callback";
  Name: string;
  Tags?: Array<string | Record<string, unknown>>;
  Security?: string | { Read: string; Write: string };
  ValueType?: DumpType;
  Parameters?: DumpParam[];
  ReturnType?: DumpType | DumpType[];
  ThreadSafety?: string;
  Category?: string;
}
export interface DumpClass { Name: string; Superclass: string; Tags?: Array<string | Record<string, unknown>>; Members: DumpMember[]; MemoryCategory?: string }
export interface DumpEnum { Name: string; Items: Array<{ Name: string; Value: number; Tags?: string[] }>; Tags?: string[] }
export interface ApiDump { Classes: DumpClass[]; Enums: DumpEnum[]; Version?: number }

export interface DocsIndex {
  entries: DocEntry[];
  byId: Map<string, DocEntry>;
  /** Lowercased id with ":" normalised to "." → entry. */
  byLower: Map<string, DocEntry[]>;
  classes: Map<string, DumpClass>;
  enums: Map<string, DumpEnum>;
  /** Members by owner id, in dump order. */
  members: Map<string, DocEntry[]>;
  docs: ApiDocs;
  version: string;
}

const STOP = new Set(["a", "an", "the", "to", "of", "in", "on", "for", "and", "or", "is", "it", "how", "do", "i", "with", "my", "what", "does", "can", "use", "using", "get", "set", "from", "by", "into", "when", "make", "way", "roblox", "lua", "luau", "script", "example", "examples", "be", "this", "that", "at", "as"]);

/** Light stemming so "tweening"/"tweens"/"tweened" meet "tween". */
export function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("es") && !word.endsWith("ses")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** "GetPartBoundsInBox" → ["get","part","bounds","in","box"], plus the whole name. */
export function nameTokens(name: string): string[] {
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const whole = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return [...new Set([whole, ...parts, ...parts.map(stem)])];
}

export function textTokens(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(word => word.length > 1 && !STOP.has(word)).map(stem);
}

export function queryTokens(query: string): string[] {
  const out: string[] = [];
  for (const raw of query.split(/[^A-Za-z0-9]+/).filter(Boolean)) {
    const lower = raw.toLowerCase();
    if (STOP.has(lower)) continue;
    out.push(stem(lower));
    // "TweenService" in a query should also meet "tween" + "service".
    const split = nameTokens(raw).slice(1).filter(token => token !== lower && !STOP.has(token));
    if (split.length > 1) out.push(...split.map(stem));
  }
  return [...new Set(out)];
}

/** Studio docs use light HTML; tool output is plain text. */
export function plainDoc(html = ""): string {
  return html
    .replace(/<code>(.*?)<\/code>/g, "`$1`")
    .replace(/<br\s*\/?>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .trim();
}

function typeName(type: DumpType | DumpType[] | undefined): string {
  if (!type) return "()";
  if (Array.isArray(type)) return type.length === 1 ? typeName(type[0]) : `(${type.map(t => typeName(t)).join(", ")})`;
  if (type.Category === "Enum") return `Enum.${type.Name}`;
  if (type.Name === "void" || type.Name === "null") return "()";
  if (type.Name === "Instances" || type.Name === "Objects") return "{Instance}";
  if (type.Name === "bool") return "boolean";
  return type.Name;
}

function tagList(tags: DumpMember["Tags"]): string[] {
  return (tags ?? []).filter((tag): tag is string => typeof tag === "string");
}

function securityTag(security: DumpMember["Security"]): string | undefined {
  const value = typeof security === "string" ? security : security ? (security.Read !== "None" ? security.Read : security.Write) : "None";
  return value && value !== "None" ? value : undefined;
}

function params(list: DumpParam[] = []): string {
  return list.map(p => {
    const def = p.Default !== undefined && p.Default !== null && !String(p.Default).startsWith("__api_dump") ? ` = ${p.Default}` : "";
    return `${p.Name}: ${typeName(p.Type)}${def}`;
  }).join(", ");
}

export function memberSignature(owner: string, member: DumpMember): string {
  switch (member.MemberType) {
    case "Property": return `${owner}.${member.Name}: ${typeName(member.ValueType)}`;
    case "Function": return `${owner}:${member.Name}(${params(member.Parameters)}): ${typeName(member.ReturnType)}`;
    case "Event": return `${owner}.${member.Name}(${params(member.Parameters)})  -- event: :Connect(function(${(member.Parameters ?? []).map(p => p.Name).join(", ")}) end)`;
    case "Callback": return `${owner}.${member.Name} = function(${params(member.Parameters)}): ${typeName(member.ReturnType)}`;
  }
}

const MEMBER_KIND: Record<DumpMember["MemberType"], DocKind> = { Property: "property", Function: "method", Event: "event", Callback: "callback" };

export function buildIndex(dump: ApiDump, docs: ApiDocs, guides: string[], version: string): DocsIndex {
  const entries: DocEntry[] = [];
  const classes = new Map(dump.Classes.map(c => [c.Name, c]));
  const enums = new Map(dump.Enums.map(e => [e.Name, e]));
  const members = new Map<string, DocEntry[]>();
  const add = (entry: Omit<DocEntry, "nameTokens" | "ownerTokens" | "textTokens" | "lowerId">): DocEntry => {
    const full: DocEntry = {
      ...entry,
      nameTokens: nameTokens(entry.name),
      ownerTokens: entry.owner ? nameTokens(entry.owner) : [],
      textTokens: new Set(textTokens(entry.summary)),
      lowerId: entry.id.toLowerCase().replace(/:/g, "."),
    };
    entries.push(full);
    if (entry.owner) {
      const list = members.get(entry.owner) ?? [];
      list.push(full);
      members.set(entry.owner, list);
    }
    return full;
  };
  const doc = (key: string) => plainDoc(docs[key]?.documentation).split(/\n\n/)[0] ?? "";

  for (const cls of dump.Classes) {
    const key = `@roblox/globaltype/${cls.Name}`;
    add({ id: cls.Name, kind: "class", name: cls.Name, summary: doc(key), tags: tagList(cls.Tags),
      signature: cls.Superclass && cls.Superclass !== "<<<ROOT>>>" ? `class ${cls.Name} : ${cls.Superclass}` : `class ${cls.Name}`,
      docKey: key, page: `reference/engine/classes/${cls.Name}.yaml` });
    for (const member of cls.Members) {
      const memberKey = `${key}.${member.Name}`;
      const tags = tagList(member.Tags);
      const security = securityTag(member.Security);
      if (security) tags.push(security);
      add({ id: `${cls.Name}${member.MemberType === "Function" ? ":" : "."}${member.Name}`, kind: MEMBER_KIND[member.MemberType],
        name: member.Name, owner: cls.Name, summary: doc(memberKey), signature: memberSignature(cls.Name, member), tags,
        docKey: memberKey, page: `reference/engine/classes/${cls.Name}.yaml` });
    }
  }

  for (const en of dump.Enums) {
    const key = `@roblox/enum/${en.Name}`;
    add({ id: `Enum.${en.Name}`, kind: "enum", name: en.Name, summary: doc(key), tags: en.Tags ?? [],
      signature: `Enum.${en.Name}  (${en.Items.length} items)`, docKey: key, page: `reference/engine/enums/${en.Name}.yaml` });
    for (const item of en.Items) {
      add({ id: `Enum.${en.Name}.${item.Name}`, kind: "enumitem", name: item.Name, owner: `Enum.${en.Name}`,
        summary: doc(`${key}.${item.Name}`), signature: `Enum.${en.Name}.${item.Name} = ${item.Value}`, tags: item.Tags ?? [],
        docKey: `${key}.${item.Name}`, page: `reference/engine/enums/${en.Name}.yaml` });
    }
  }

  // Data types, libraries and globals live only in the api-docs JSON.
  const seen = new Set(entries.map(entry => entry.id));
  const pageFor = (link = ""): string | undefined => {
    const match = /\/reference\/engine\/(classes|datatypes|libraries|globals|enums)\/([^#?/]+)/.exec(link);
    return match ? `reference/engine/${match[1]}/${match[2]}.yaml` : undefined;
  };
  const sigFromParams = (call: string, entry: ApiDocsEntry, method: boolean): string => {
    if (entry.overloads) return Object.keys(entry.overloads).map(ov => `${call}${ov.replace(/^\((.*?)\) -> (.*)$/, "($1): $2")}`).join("\n");
    const names = (entry.params ?? []).map(p => p.name).filter(name => !(method && name === "self"));
    return `${call}(${names.join(", ")})`;
  };
  for (const [key, entry] of Object.entries(docs)) {
    const top = /^@(roblox|luau)\/global\/([^./]+)$/.exec(key);
    if (top) {
      const name = top[2]!;
      if (seen.has(name) || name === "Enum") continue;
      const link = entry.learn_more_link ?? "";
      const kind: DocKind = entry.keys && /\/libraries\//.test(link) || (top[1] === "luau" && entry.keys) ? "library"
        : entry.keys || /\/datatypes\//.test(link) ? "datatype" : "global";
      const page = pageFor(link) ?? (top[1] === "luau" ? (entry.keys ? `reference/engine/libraries/${name}.yaml` : "reference/engine/globals/LuaGlobals.yaml") : undefined);
      add({ id: name, kind, name, summary: doc(key), tags: [], docKey: key, page,
        signature: kind === "global" && entry.params ? sigFromParams(name, entry, false) : kind === "datatype" ? `datatype ${name}` : kind === "library" ? `library ${name}` : undefined });
      seen.add(name);
      continue;
    }
    const child = /^@(roblox|luau)\/global\/([^./]+)\.([^/]+)$/.exec(key);
    if (child) {
      const [, , owner, name] = child as unknown as [string, string, string, string];
      const id = `${owner}.${name}`;
      if (seen.has(id)) continue;
      const parent = docs[`@${child[1]}/global/${owner}`];
      const isLibrary = /\/libraries\//.test(parent?.learn_more_link ?? "") || child[1] === "luau";
      const callable = Boolean(entry.params || entry.overloads);
      add({ id, kind: isLibrary ? "function" : callable ? "constructor" : "datatype-member", name, owner,
        summary: doc(entry.overloads ? Object.values(entry.overloads)[0]! : key), tags: [], docKey: key, page: pageFor(parent?.learn_more_link) ?? (child[1] === "luau" ? `reference/engine/libraries/${owner}.yaml` : undefined),
        signature: callable ? sigFromParams(id, entry, false) : id });
      seen.add(id);
      continue;
    }
    const typeMember = /^@roblox\/globaltype\/([^./]+)\.([^/.]+)$/.exec(key);
    if (typeMember && !classes.has(typeMember[1]!)) {
      const [, owner, name] = typeMember as unknown as [string, string, string];
      const id = `${owner}${entry.params?.[0]?.name === "self" ? ":" : "."}${name}`;
      if (seen.has(id) || seen.has(`${owner}.${name}`)) continue;
      const self = entry.params?.[0]?.name === "self" || Boolean(entry.overloads);
      add({ id, kind: "datatype-member", name, owner, summary: doc(entry.overloads ? Object.values(entry.overloads)[0]! : key), tags: [], docKey: key,
        page: pageFor(entry.learn_more_link) ?? pageFor(docs[`@roblox/globaltype/${owner}`]?.learn_more_link),
        signature: self ? sigFromParams(`${owner}:${name}`, entry, true) : `${owner}.${name}` });
      seen.add(id);
    }
  }

  for (const path of guides) {
    const slug = path.replace(/\.md$/, "");
    const leaf = slug.split("/").at(-1) === "index" ? slug.split("/").at(-2) ?? slug : slug.split("/").at(-1)!;
    const title = leaf.replace(/[-_]+/g, " ").replace(/^\w/, c => c.toUpperCase());
    const section = slug.split("/").slice(0, -1).join(" / ");
    add({ id: `guide:${slug}`, kind: "guide", name: title, summary: section ? `Guide in ${section}` : "Guide", tags: [], page: path });
  }

  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const byLower = new Map<string, DocEntry[]>();
  for (const entry of entries) {
    const list = byLower.get(entry.lowerId) ?? [];
    list.push(entry);
    byLower.set(entry.lowerId, list);
  }
  return { entries, byId, byLower, classes, enums, members, docs, version };
}

/** Guide pages worth indexing from a creator-docs tree listing. */
export function guidePaths(tree: Array<{ path: string; type?: string }>): string[] {
  return tree
    .map(item => item.path)
    .filter(path => path.startsWith("content/en-us/") && path.endsWith(".md"))
    .map(path => path.slice("content/en-us/".length))
    .filter(path => !/^(includes|reference|assets)\//.test(path) && !/(^|\/)(README|CHANGELOG)\.md$/i.test(path));
}

/** Class ancestry, nearest first, excluding the class itself. */
export function ancestors(index: DocsIndex, name: string): string[] {
  const out: string[] = [];
  let current = index.classes.get(name)?.Superclass;
  while (current && current !== "<<<ROOT>>>" && out.length < 32) {
    out.push(current);
    current = index.classes.get(current)?.Superclass;
  }
  return out;
}
