import type { ToolParams } from "../../agent/types.js";

export const SEARCH_SORTS = ["relevance", "latest", "oldest", "latest_topic", "oldest_topic", "likes", "views"];
export const SEARCH_SCOPES = ["auto", "titles", "all", "first_posts"];
export const SEARCH_STATUSES = ["any", "solved", "unsolved", "open", "closed"];
const safeInteger = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
const validDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
  && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;

// Words that carry no search signal on the forum. Discourse ANDs every term,
// so one filler word ("how", "roblox", "script") is enough to sink a title match.
const STOPWORDS = new Set(`a an the and or but if then else so to of in on at for from with without by as is are was were be been being am
do does did doing done how what why when where which who whom whose can could should would will shall may might must
i im i'm me my mine we our ours you your yours he she they them their it its it's this that these those there here
get gets getting got make makes making made use uses using used want wants wanted need needs needed trying try tries tried
way ways thing things something anything issue issues problem problems question help helps please pls work works working worked
not no dont don't doesnt doesn't isnt isn't cant can't wont won't didnt didn't arent aren't
into onto out up down off over under again just only also very really some any all each every other another such than too more most
like know anyone someone somebody best good better proper properly correct correctly right way possible
roblox studio script scripts scripting code coding luau lua game games`.split(/\s+/));

const searchScope = (p: ToolParams): string => String(p.scope ?? (p.titleOnly ? "titles" : "auto"));
export const searchStatus = (p: ToolParams): string => String(p.status && p.status !== "any" ? p.status : p.solvedOnly ? "solved" : "any");
const tags = (p: ToolParams): string[] => Array.isArray(p.tags) ? [...new Set(p.tags as string[])].sort() : [];
const author = (p: ToolParams): string | undefined => typeof p.author === "string" ? p.author.replace(/^@/, "").toLowerCase() : undefined;

/** Distinctive search terms from a natural question. Quoted phrases stay exact. */
export function extractKeywords(query: string): string[] {
  const phrases = [...query.matchAll(/"([^"]{2,120})"/g)].map(m => `"${m[1]!.trim()}"`);
  const words = query.replace(/"[^"]*"/g, " ")
    // Split API paths (game.Players, Humanoid:MoveTo) so ":" never reads as an operator.
    .replace(/[^\p{L}\p{N}_'-]+/gu, " ").split(/\s+/)
    .map(w => w.replace(/^['-]+|['-]+$/g, ""))
    .filter(w => w.length > 1 && !STOPWORDS.has(w.toLowerCase()));
  const seen = new Set<string>(), result: string[] = [];
  for (const term of [...phrases, ...words]) {
    const key = term.toLowerCase();
    if (!seen.has(key)) { seen.add(key); result.push(term); }
  }
  // Very long AND queries match nothing; keep phrases and the earliest terms.
  return result.slice(0, 6);
}

export function validateSearchFilters(p: ToolParams): string | null {
  if (p.scope !== undefined && (typeof p.scope !== "string" || !SEARCH_SCOPES.includes(p.scope))) return `scope must be ${SEARCH_SCOPES.join(", ")}.`;
  if (p.titleOnly !== undefined && typeof p.titleOnly !== "boolean") return "titleOnly must be boolean.";
  if (p.solvedOnly !== undefined && typeof p.solvedOnly !== "boolean") return "solvedOnly must be boolean.";
  if (p.status !== undefined && (typeof p.status !== "string" || !SEARCH_STATUSES.includes(p.status))) return "status must be any, solved, unsolved, open or closed.";
  if (p.sort !== undefined && (typeof p.sort !== "string" || !SEARCH_SORTS.includes(p.sort))) return `sort must be ${SEARCH_SORTS.join(", ")}.`;
  for (const key of ["after", "before"]) if (p[key] !== undefined && !validDate(p[key])) return `${key} must be a valid YYYY-MM-DD date.`;
  if (typeof p.after === "string" && typeof p.before === "string" && p.after >= p.before) return "after must be earlier than before.";
  if (p.lastDays !== undefined && !safeInteger(p.lastDays, 1, 3650)) return "lastDays must be an integer from 1 to 3650.";
  if (p.lastDays !== undefined && (p.after !== undefined || p.before !== undefined)) return "Use lastDays by itself or an explicit after/before range, not both.";
  if (p.author !== undefined && (typeof p.author !== "string" || !/^@?[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,59}$/.test(p.author))) return "author must be one public forum username, optionally prefixed with @.";
  if (p.tags !== undefined && (!Array.isArray(p.tags) || p.tags.length < 1 || p.tags.length > 5 || !p.tags.every(t => typeof t === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(t)))) return "tags must contain 1–5 tag slugs; all specified tags must match.";
  return null;
}

export interface PlannedQuery {
  q: string;
  /** Short label shown to the agent so it knows what was actually searched. */
  label: string;
  weight: number;
  /** Optional queries only run when earlier ones found few topics. */
  fallback?: boolean;
  /** Body matches point at a reply; title matches point at the topic. */
  body: boolean;
}

/** Filters shared by every planned query. */
function filterSuffix(p: ToolParams, categoryId?: number): string {
  const status = searchStatus(p);
  // Discourse reads a bare number as "days ago" in forum time.
  const after = p.after ? String(p.after) : p.lastDays ? String(p.lastDays) : "";
  return [categoryId ? `category:${categoryId}` : "", status !== "any" ? `status:${status}` : "", after ? `after:${after}` : "",
    p.before ? `before:${p.before}` : "", author(p) ? `user:${author(p)}` : "", tags(p).length ? `tags:${tags(p).join("+")}` : "",
    p.topicId ? `topic:${p.topicId}` : ""].filter(Boolean).join(" ");
}

/**
 * Plan upstream searches. The forum's full-text ranking strongly favours very
 * recent posts, so "auto" leads with title searches (where the classic,
 * solved threads live), relaxes them by dropping one term, then adds a
 * post-text search for exact errors and replies.
 */
export function planSearch(p: ToolParams, categoryId?: number): {keywords: string[]; queries: PlannedQuery[]} {
  const raw = String(p.query).trim();
  const extracted = extractKeywords(raw);
  const keywords = extracted.length ? extracted : [raw.replace(/[^\p{L}\p{N}_ "-]+/gu, " ").trim()].filter(Boolean);
  const terms = keywords.join(" "), suffix = filterSuffix(p, categoryId);
  const join = (...parts: string[]) => parts.filter(Boolean).join(" ");
  const scope = searchScope(p), sort = String(p.sort ?? "relevance");
  const order = sort !== "relevance" ? `order:${sort}` : "";
  if (p.topicId) return {keywords, queries: [{q: join(terms, suffix, order), label: `posts in topic ${p.topicId}`, weight: 1, body: true}]};
  if (scope !== "auto" || sort !== "relevance") {
    const effective = scope === "auto" ? "all" : scope;
    const inFilter = effective === "titles" ? "in:title" : effective === "first_posts" ? "in:first" : "";
    return {keywords, queries: [{q: join(terms, suffix, inFilter, order), label: effective === "titles" ? "titles" : effective === "first_posts" ? "opening posts" : "post text", weight: 1, body: effective === "all"}]};
  }
  const queries: PlannedQuery[] = [{q: join(terms, suffix, "in:title"), label: "titles", weight: 3, body: false}];
  if (keywords.length >= 3) {
    queries.push({q: join(keywords.slice(0, -1).join(" "), suffix, "in:title"), label: `titles without "${keywords.at(-1)}"`, weight: 2, fallback: true, body: false});
    queries.push({q: join(keywords.slice(1).join(" "), suffix, "in:title"), label: `titles without "${keywords[0]}"`, weight: 2, fallback: true, body: false});
  } else if (keywords.length === 2 && !keywords.some(k => k.startsWith('"'))) {
    queries.push({q: join(keywords[0]!, suffix, "in:title"), label: `titles with "${keywords[0]}"`, weight: 1, fallback: true, body: false});
  }
  queries.push({q: join(terms, suffix), label: "post text", weight: keywords.some(k => k.startsWith('"')) ? 3 : 1, body: true});
  return {keywords, queries};
}


export function describeSearchFilters(p: ToolParams): Array<{label: string; value: string}> {
  const result: Array<{label: string; value: string}> = [];
  const add = (label: string, value: unknown) => {if (value !== undefined && value !== null && value !== "") result.push({label, value: String(value)});};
  const scope = searchScope(p), status = searchStatus(p);
  if (p.topicId) add("Topic", p.topicId);
  if (p.category) add("Category", p.category);
  if (scope === "titles") add("Search in", "Titles");
  if (scope === "first_posts") add("Search in", "Opening posts");
  if (scope === "all") add("Search in", "Post text");
  if (status !== "any") add("Status", status[0]!.toUpperCase() + status.slice(1));
  add("After", p.after); add("Before", p.before);
  if (p.lastDays) add("Date", `Last ${p.lastDays} days`);
  add("Author", author(p) ? `@${author(p)}` : undefined);
  if (tags(p).length) add("All tags", tags(p).join(", "));
  const labels: Record<string, string> = {latest: "Newest matching posts", oldest: "Oldest matching posts", latest_topic: "Newest topics", oldest_topic: "Oldest topics", likes: "Most liked", views: "Most viewed"};
  if (p.sort && p.sort !== "relevance") add("Sort", labels[String(p.sort)]);
  return result;
}
