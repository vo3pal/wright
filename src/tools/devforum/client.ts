import { randomUUID } from "node:crypto";
import type { ToolExecutionContext, ToolParams, ToolResult } from "../../agent/types.js";
import { FORUM_ORIGIN, ForumError, ForumHttp, type Cached, type HttpOptions, type RequestScope } from "./http.js";
import { chunkContent, fingerprint, finishEvidence, normalizeHtml, postUrl, renderEvidence, stripTemplate } from "./format.js";
import type { CommunityResource, DevForumEvidence, ForumPostItem, ForumSearchItem } from "./types.js";
import { describeSearchFilters, planSearch, validateSearchFilters, type PlannedQuery } from "./searchFilters.js";

type Obj = Record<string, unknown>;
const obj = (value: unknown): value is Obj => !!value && typeof value === "object" && !Array.isArray(value);
const id = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const count = (v: unknown): number | undefined => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;
const text = (v: unknown, max = 250): string => typeof v === "string" ? v.slice(0, max) : "";
const date = (v: unknown): string | undefined => typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : undefined;
const invalid = (): never => { throw new ForumError("devforum_invalid_response", "DevForum returned an incomplete or mismatched response. Try a specific public topic or post."); };
const reason = (error: unknown) => error instanceof ForumError ? error.message : "network failure";
/** Discourse sends tags as strings on older endpoints and {name} objects on newer ones. */
const tagList = (v: unknown): string[] => Array.isArray(v) ? v.map(t => typeof t === "string" ? t : obj(t) ? text(t.name, 64) : "").filter(Boolean).slice(0, 8) : [];

interface Post { id: number; topicId: number; number: number; author: string; cooked: string; createdAt?: string; updatedAt?: string; solution: boolean; likes: number; score: number; replyTo?: number; topicTitle?: string }
interface Topic { id: number; title: string; stream: number[]; posts: Post[]; solutionNumbers: number[]; categoryId?: number; tags: string[]; views?: number; postsCount: number; createdAt?: string; lastPostedAt?: string; closed: boolean }
interface Category { id: number; slug: string; name: string }
interface Search { topics: Obj[]; posts: Obj[]; more: boolean }
type Role = NonNullable<ForumPostItem["role"]>;

function parsePost(value: unknown, topicId: number, number?: number): Post {
  if (!obj(value) || !id(value.id) || !id(value.post_number) || value.topic_id !== topicId || (number && value.post_number !== number) || typeof value.cooked !== "string") return invalid();
  const likeAction = Array.isArray(value.actions_summary) ? value.actions_summary.find(a => obj(a) && a.id === 2) : undefined;
  const likes = count(obj(likeAction) ? likeAction.count : undefined) ?? count(value.like_count) ?? 0;
  return {id: value.id, topicId, number: value.post_number, cooked: value.cooked, author: text(value.username, 100) || "unknown",
    createdAt: date(value.created_at), updatedAt: date(value.updated_at), solution: value.accepted_answer === true, likes,
    score: typeof value.score === "number" && Number.isFinite(value.score) ? value.score : likes,
    replyTo: id(value.reply_to_post_number) ? value.reply_to_post_number : undefined, topicTitle: text(value.topic_title) || undefined};
}
function parseTopic(value: unknown, topicId: number): Topic {
  if (!obj(value) || value.id !== topicId || typeof value.title !== "string" || !obj(value.post_stream)
    || !Array.isArray(value.post_stream.stream) || !value.post_stream.stream.every(id) || !Array.isArray(value.post_stream.posts)) return invalid();
  const stream = value.post_stream.stream as number[];
  if (new Set(stream).size !== stream.length) return invalid();
  const posts = value.post_stream.posts.map(p => parsePost(p, topicId));
  // Roblox's forum reports solutions as accepted_answers[]; stock Discourse uses accepted_answer.
  const solutions = new Set<number>();
  if (Array.isArray(value.accepted_answers)) for (const a of value.accepted_answers) if (obj(a) && id(a.post_number)) solutions.add(a.post_number);
  if (obj(value.accepted_answer) && id(value.accepted_answer.post_number)) solutions.add(value.accepted_answer.post_number);
  for (const post of posts) if (post.solution) solutions.add(post.number);
  for (const post of posts) if (solutions.has(post.number)) post.solution = true;
  return {id: topicId, title: text(value.title), stream, posts, solutionNumbers: [...solutions].sort((a, b) => a - b),
    categoryId: id(value.category_id) ? value.category_id : undefined, tags: tagList(value.tags), views: count(value.views),
    postsCount: count(value.posts_count) ?? stream.length, createdAt: date(value.created_at), lastPostedAt: date(value.last_posted_at), closed: value.closed === true};
}
function parseSearch(value: unknown): Search {
  if (!obj(value) || !Array.isArray(value.posts) || !obj(value.grouped_search_result)) return invalid();
  if (value.grouped_search_result.error) throw new ForumError("devforum_unavailable", `DevForum search could not complete: ${text(value.grouped_search_result.error)}. Try a narrower query.`);
  // Discourse omits topics and returns null pagination flags for an empty search.
  const topics = value.topics === undefined && value.posts.length === 0 ? [] : value.topics;
  if (!Array.isArray(topics) || !topics.every(t => obj(t) && id(t.id) && typeof t.title === "string")
    || !value.posts.every(p => obj(p) && id(p.topic_id) && id(p.post_number))) return invalid();
  return {topics, posts: value.posts, more: value.grouped_search_result.more_full_page_results === true};
}
function parseCategories(value: unknown): Category[] {
  if (!obj(value) || !Array.isArray(value.categories) || !value.categories.every(c => obj(c) && id(c.id) && typeof c.slug === "string" && typeof c.name === "string")) return invalid();
  return value.categories.map(c => ({id: (c as Obj).id as number, slug: text((c as Obj).slug), name: text((c as Obj).name)}));
}

/** Topic and post numbers from a DevForum link: /t/slug/123/4, /t/123/4 or /t/123. */
export function parseForumUrl(value: string): {topicId: number; postNumber?: number} | null {
  try {
    const url = new URL(value, FORUM_ORIGIN);
    if (url.origin !== FORUM_ORIGIN) return null;
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] !== "t") return null;
    const rest = /^\d+$/.test(parts[1] ?? "") ? parts.slice(1) : parts.slice(2);
    const topicId = Number(rest[0]), postNumber = rest[1] !== undefined ? Number(rest[1]) : undefined;
    if (!id(topicId) || (postNumber !== undefined && !id(postNumber))) return null;
    return {topicId, postNumber: postNumber && postNumber > 1 ? postNumber : undefined};
  } catch { return null; }
}
function target(p: ToolParams): {topicId: number; postNumber?: number} {
  if (id(p.topicId)) return {topicId: p.topicId, postNumber: undefined};
  const parsed = typeof p.url === "string" ? parseForumUrl(p.url) : null;
  if (!parsed) throw new ForumError("invalid_arguments", "Pass topicId or a devforum.roblox.com/t/… url.");
  return parsed;
}

export function validateForumArgs(name: string, p: ToolParams): string | null {
  const integer = (key: string, min: number, max = Number.MAX_SAFE_INTEGER) => p[key] === undefined || (typeof p[key] === "number" && Number.isSafeInteger(p[key]) && Number(p[key]) >= min && Number(p[key]) <= max);
  if (name === "search_devforum") {
    if (typeof p.query !== "string" || !p.query.trim() || p.query.trim().length > 300) return "query must contain 1–300 characters.";
    if (/(?:^|\s)-?(?:#\S+|(?:category|categories|in|status|after|before|order|user|username|tags?|topic|min_posts|min_post_count):\S+)/i.test(p.query)) return "Use the typed filters (category, status, after, sort, author, tags, topicId) instead of search operators in query.";
    if (p.category !== undefined && (typeof p.category !== "string" || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(p.category))) return "category must be a category slug such as scripting-support.";
    if (p.topicId !== undefined && !id(p.topicId)) return "topicId must be a positive integer.";
    const filterError = validateSearchFilters(p); if (filterError) return filterError;
    if (!integer("limit", 1, 10)) return "limit must be an integer from 1 to 10.";
    if (!integer("page", 1, 10)) return "page must be an integer from 1 to 10.";
    return null;
  }
  if (p.topicId === undefined && p.url === undefined) return "Pass topicId or a DevForum url.";
  if (p.topicId !== undefined && !id(p.topicId)) return "topicId must be a positive integer.";
  if (p.url !== undefined && (typeof p.url !== "string" || !parseForumUrl(p.url))) return "url must be a devforum.roblox.com/t/… topic or post link.";
  if (name === "read_devforum_topic") {
    if (p.focusPostNumber !== undefined && !id(p.focusPostNumber)) return "focusPostNumber must be a positive integer.";
    if (!integer("page", 1, 500)) return "page must be an integer from 1 to 500.";
    if (p.postNumbers !== undefined && (!Array.isArray(p.postNumbers) || p.postNumbers.length < 1 || p.postNumbers.length > 8 || !p.postNumbers.every(id))) return "postNumbers must list 1–8 positive post numbers.";
    if (p.postNumbers !== undefined && p.page !== undefined) return "Use postNumbers or page, not both.";
    return null;
  }
  const postNumber = p.postNumber ?? (typeof p.url === "string" ? parseForumUrl(p.url)?.postNumber ?? 1 : undefined);
  if (!id(postNumber)) return "postNumber must be a positive integer (the /N at the end of a post link).";
  if (!integer("offset", 0)) return "offset must be a nonnegative integer.";
  if (p.contentVersion !== undefined && (typeof p.contentVersion !== "string" || !/^[a-f0-9]{20}$/.test(p.contentVersion))) return "contentVersion must be the value from the previous chunk.";
  return null;
}

/** Words in the title that match the searched terms, tolerating plurals and suffixes. */
function titleCoverage(title: string, keywords: string[]): number {
  const words = keywords.flatMap(k => k.replace(/"/g, "").split(/\s+/)).filter(Boolean);
  if (!words.length) return 0;
  const lower = title.toLowerCase();
  return words.filter(w => lower.includes(w.toLowerCase().slice(0, Math.max(4, w.length - 2)))).length / words.length;
}

/** GitHub links and Creator Store asset ids in a post's HTML, each once, in order. */
export function resourceLinks(cooked: string): {github: string[]; assets: number[]} {
  const github: string[] = [], assets: number[] = [];
  for (const match of cooked.matchAll(/href="([^"]+)"/g)) {
    const href = match[1]!.replace(/&amp;/g, "&");
    let url: URL;
    try { url = new URL(href); } catch { continue; }
    if (/^(?:www\.)?github\.com$/i.test(url.hostname)) {
      const clean = `https://github.com${url.pathname.replace(/\/+$/, "")}`;
      if (url.pathname.split("/").filter(Boolean).length >= 2 && !github.includes(clean)) github.push(clean);
      continue;
    }
    const asset = /(?:^|\.)roblox\.com$/i.test(url.hostname) ? /\/(?:library|catalog|store\/asset|marketplace\/asset)\/(\d+)/i.exec(url.pathname) : null;
    if (asset && !assets.includes(Number(asset[1]))) assets.push(Number(asset[1]));
  }
  return {github: github.slice(0, 6), assets: assets.slice(0, 4)};
}

export class DevForumClient {
  readonly http: ForumHttp;
  private knownCategories: Category[] = [];
  constructor(options: HttpOptions = {}, private readonly deadlineMs = 25_000) { this.http = new ForumHttp(options); }
  close(): void { this.http.close(); }
  endRun(runId: string): void { this.http.endRun(runId); }
  async execute(name: string, p: ToolParams, budget: number, context?: ToolExecutionContext): Promise<ToolResult> {
    const validation = validateForumArgs(name, p);
    if (validation) return {ok: false, code: "invalid_arguments", error: validation};
    if (budget < 1500) return {ok: false, code: "devforum_output_budget", error: "DevForum evidence needs at least 1500 characters of tool output. Increase AGENT_MAX_TOOL_RESULT_LENGTH."};
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new ForumError("devforum_timeout", `DevForum exceeded its ${Math.round(this.deadlineMs / 1000)}-second deadline. Try one narrower query.`)), this.deadlineMs);
    const signal = AbortSignal.any([...(context ? [context.signal] : []), timeout.signal]);
    const scope: RequestScope = {signal, runId: context?.runId ?? randomUUID(), deadline: this.http.now() + this.deadlineMs};
    try {
      // Leave headroom so the agent's own result cap never cuts the middle out.
      const cap = budget - 150;
      return name === "search_devforum" ? await this.search(p, scope, cap) : name === "read_devforum_topic" ? await this.topic(p, scope, cap) : await this.post(p, scope, cap);
    } catch (error) {
      if (context?.signal.aborted) throw context.signal.reason;
      const failure = timeout.signal.aborted ? timeout.signal.reason : error;
      return {ok: false, code: failure instanceof ForumError ? failure.code : "devforum_network_error", error: failure instanceof ForumError ? failure.message : "DevForum could not be read. Check your connection and try again."};
    } finally { clearTimeout(timer); if (!context) this.endRun(scope.runId); }
  }
  private base(kind: DevForumEvidence["kind"], title: string, responses: Cached<unknown>[]): DevForumEvidence {
    const fetchedAt = Math.min(...responses.map(r => r.fetchedAt));
    return {schemaVersion: 1, source: "roblox_devforum", kind, title, fetchedAt: new Date(fetchedAt).toISOString(),
      cache: {hit: responses.every(r => r.hit), ageMs: Math.max(0, this.http.now() - fetchedAt)}, partial: false, warnings: [], citations: [], items: []};
  }
  /** Category names for display. Best effort: a failure only hides names. */
  private async categories(scope: RequestScope, required = false): Promise<Category[]> {
    try {
      this.knownCategories = (await this.http.get("/site.json", 86_400_000, parseCategories, scope)).value;
    } catch (error) {
      scope.signal.throwIfAborted();
      if (required) throw error;
    }
    return this.knownCategories;
  }
  private categoryName(categoryId: unknown): string | undefined {
    return this.knownCategories.find(c => c.id === categoryId)?.name;
  }

  private async search(p: ToolParams, scope: RequestScope, budget: number): Promise<ToolResult> {
    let category: Category | undefined;
    const categoriesLoaded = this.categories(scope, !!p.category);
    if (p.category) {
      const categories = await categoriesLoaded;
      category = categories.find(c => c.slug === p.category);
      if (!category) {
        const hint = String(p.category).split("-")[0]!;
        const suggestions = [...categories].sort((a, b) => Number(b.slug.includes(hint)) - Number(a.slug.includes(hint))).slice(0, 12);
        throw new ForumError("invalid_arguments", `Unknown category ${p.category}. Valid slugs include: ${suggestions.map(c => c.slug).join(", ")}.`);
      }
    }
    const {keywords, queries} = planSearch(p, category?.id);
    const results = new Map<PlannedQuery, Cached<Search>>(), failures: unknown[] = [];
    const run = (list: PlannedQuery[]) => Promise.all(list.map(async query => {
      try { results.set(query, await this.http.get(`/search.json?${new URLSearchParams({q: query.q})}`, 300_000, parseSearch, scope)); }
      catch (error) { scope.signal.throwIfAborted(); failures.push(error); }
    }));
    await run(queries.filter(q => !q.fallback));
    // Relaxed title searches only when the strict title search came back thin.
    // Post-text hits do not count: that ranking is dominated by recent, incidental mentions.
    const titleHits = new Set([...results].filter(([q]) => !q.body).flatMap(([, r]) => r.value.topics.map(t => t.id))).size;
    if (titleHits < 8) await run(queries.filter(q => q.fallback));
    await categoriesLoaded;
    if (!results.size) throw failures[0] ?? new ForumError("devforum_network_error", "DevForum search failed.");

    interface Candidate { topic: Obj; match?: Obj; blurb?: Obj; score: number }
    const candidates = new Map<number, Candidate>();
    const searched: string[] = [];
    for (const query of queries) {
      const result = results.get(query)?.value;
      if (!result) continue;
      searched.push(query.label);
      result.topics.forEach((topic, rank) => {
        const topicId = topic.id as number;
        const entry = candidates.get(topicId) ?? {topic, score: 0};
        entry.score += query.weight / (1 + rank * 0.12);
        const post = result.posts.find(item => item.topic_id === topicId);
        if (post && query.body && !entry.match) entry.match = post;
        if (post && !entry.blurb) entry.blurb = post;
        candidates.set(topicId, entry);
      });
    }
    const keepOrder = queries.length === 1;
    const ranked = [...candidates.values()];
    if (!keepOrder) {
      for (const entry of ranked) {
        const posts = count(entry.topic.posts_count) ?? 1;
        entry.score += 3 * titleCoverage(String(entry.topic.title), keywords) + (entry.topic.has_accepted_answer === true ? 1 : 0) + Math.min(1, Math.log10(posts) / 2);
      }
      ranked.sort((a, b) => b.score - a.score);
    }
    const toRow = ({topic, match, blurb}: Candidate): ForumSearchItem => {
      const topicId = topic.id as number, matchNumber = match && Number(match.post_number) > 1 ? Number(match.post_number) : undefined;
      const excerptSource = match ?? blurb;
      return {kind: "search", topicId, postNumber: matchNumber, title: text(topic.title), url: postUrl(topicId, matchNumber),
        excerpt: stripTemplate(normalizeHtml(text(excerptSource?.blurb, 2000))).replace(/\s+/g, " ").slice(0, 260),
        category: this.categoryName(topic.category_id), createdAt: date(excerptSource?.created_at) ?? date(topic.created_at), topicCreatedAt: date(topic.created_at),
        updatedAt: date(topic.last_posted_at), solved: topic.has_accepted_answer === true, posts: count(topic.posts_count),
        tags: tagList(topic.tags), author: matchNumber ? text(match?.username, 100) || undefined : undefined};
    };
    // Inside one topic every hit shares the topic, so each matching post is its own result.
    const scoped = p.topicId ? [...results.values()][0]?.value : undefined;
    const rows = scoped
      ? scoped.posts.flatMap(post => { const topic = scoped.topics.find(t => t.id === post.topic_id); return topic ? [toRow({topic, match: post, score: 0})] : []; })
      : ranked.map(toRow);

    const data = this.base("search", "DevForum search", [...results.values()]);
    data.query = String(p.query).trim(); data.filters = describeSearchFilters(p); data.keywords = keywords; data.searched = searched;
    if (failures.length) data.warnings.push(`${failures.length} of ${queries.length} searches failed (${reason(failures[0])}); results may be incomplete.`);
    const limit = Number(p.limit ?? 8), page = Number(p.page ?? 1), start = (page - 1) * limit;
    if (start >= rows.length && rows.length) throw new ForumError("invalid_arguments", `page ${page} is past the ${rows.length} results. Refine the query instead.`);
    const slice = rows.slice(start, start + limit);
    const more = start + slice.length < rows.length;
    data.followUp = more ? `search_devforum(${JSON.stringify({...p, page: page + 1})})` : undefined;
    data.partial = more;
    if (rows.length < 3 && page === 1) data.suggestedSearches = this.suggest(p, keywords);
    for (const row of slice) {
      data.items.push(row);
      if (renderEvidence(data).length > budget) { data.items.pop(); data.followUp = `search_devforum(${JSON.stringify({...p, page: page + 1})})`; break; }
    }
    if (slice.length && !data.items.length) throw new ForumError("devforum_output_budget", "Search results cannot fit the tool output allowance. Increase AGENT_MAX_TOOL_RESULT_LENGTH.");
    data.citations = data.items.map(({url, title, topicId, postNumber}) => ({url, title, topicId, postNumber}));
    return finishEvidence(data, budget);
  }
  /** Concrete retries built from the real keywords, never from filler words. */
  private suggest(p: ToolParams, keywords: string[]): string[] {
    const {page: _page, ...rest} = p, out: ToolParams[] = [];
    if (keywords.length > 2) out.push({...rest, query: keywords.slice(0, 2).join(" ")});
    const narrowed = ["category", "status", "solvedOnly", "author", "tags", "after", "before", "lastDays", "scope", "titleOnly"].filter(key => p[key] !== undefined);
    if (narrowed.length) out.push(Object.fromEntries(Object.entries(rest).filter(([key]) => !narrowed.includes(key))) as ToolParams);
    else if (keywords.length === 2) out.push({...rest, query: keywords[0]!});
    return out.slice(0, 2).map(args => `search_devforum(${JSON.stringify(args)})`);
  }

  /**
   * Community Resources threads for a need, each with the GitHub and Creator
   * Store links its author put in the opening post, so search_modules can offer
   * install-ready candidates in one call instead of a search and several reads.
   */
  async findResources(query: string, context?: ToolExecutionContext, limit = 5): Promise<CommunityResource[]> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new ForumError("devforum_timeout", `DevForum exceeded its ${Math.round(this.deadlineMs / 1000)}-second deadline.`)), this.deadlineMs);
    const signal = AbortSignal.any([...(context ? [context.signal] : []), timeout.signal]);
    const scope: RequestScope = {signal, runId: context?.runId ?? randomUUID(), deadline: this.http.now() + this.deadlineMs};
    try {
      const found = await this.search({query: query.slice(0, 300), category: "community-resources", limit: 8}, scope, 60_000) as {data: DevForumEvidence};
      const items = found.data.items.filter((item): item is ForumSearchItem => item.kind === "search").slice(0, limit);
      const openers = await Promise.all(items.map(item => this.getPost(item.topicId, 1, scope).then(response => response.value, () => null)));
      return items.map((item, index) => {
        const post = openers[index];
        const links = post ? resourceLinks(post.cooked) : {github: [], assets: []};
        const excerpt = post ? stripTemplate(normalizeHtml(post.cooked)).replace(/\s+/g, " ").trim().slice(0, 220) : item.excerpt.slice(0, 220);
        return {topicId: item.topicId, title: item.title, url: postUrl(item.topicId), author: post?.author ?? "unknown", createdAt: item.topicCreatedAt ?? item.createdAt,
          updatedAt: item.updatedAt, likes: post?.likes ?? 0, posts: item.posts, ...links, excerpt};
      });
    } catch (error) {
      if (context?.signal.aborted) throw context.signal.reason;
      throw timeout.signal.aborted ? timeout.signal.reason : error;
    } finally { clearTimeout(timer); if (!context) this.endRun(scope.runId); }
  }

  private getPost(topicId: number, postNumber: number, scope: RequestScope): Promise<Cached<Post>> {
    return this.http.get(`/posts/by_number/${topicId}/${postNumber}.json`, 120_000, v => parsePost(v, topicId, postNumber), scope);
  }
  private postItem(post: Post, title: string, role: Role, offset = 0): ForumPostItem {
    const content = stripTemplate(normalizeHtml(post.cooked));
    return {kind: "post", topicId: post.topicId, postNumber: post.number, title, url: postUrl(post.topicId, post.number), author: post.author,
      createdAt: post.createdAt, updatedAt: post.updatedAt, solution: post.solution, outsideWindow: false, content, excerpt: false, codeFragment: false,
      offset, totalLength: content.length, contentVersion: fingerprint(content), likes: post.likes, replyTo: post.replyTo, role,
      focused: role === "match" || undefined};
  }
  /**
   * Fit whole posts into the cap. Marked solutions and the requested match get
   * space first, the question is capped so a long problem script cannot crowd
   * out the answer, and the lowest-priority posts are dropped rather than
   * shrunk to nothing. Returns post numbers that did not fit.
   */
  private fitPosts(data: DevForumEvidence, full: ForumPostItem[], budget: number): number[] {
    // Lower rank = more important. Replies compete on likes, not position.
    const priority = (item: ForumPostItem, index: number) => (item.solution ? 0 : item.role === "match" ? 1 : item.role === "question" ? 2 : 3) * 1_000_000 - Math.min(item.likes ?? 0, 9_999) * 100 + index;
    let keep = full.map((item, index) => ({item, rank: priority(item, index)}));
    const dropped: number[] = [];
    for (;;) {
      const items = keep.map(k => k.item);
      data.items = items.map(item => ({...item, content: "", excerpt: true, nextOffset: item.totalLength > item.offset ? item.totalLength : undefined}));
      data.notShown = [...new Set([...(data.notShown ?? []), ...dropped])].sort((a, b) => a - b);
      const overhead = renderEvidence(data).length + 80;
      // A reply squeezed below ~900 characters rarely keeps its code; drop it to "not shown" instead.
      const minimum = items.map(item => Math.min(900, item.totalLength - item.offset));
      let available = budget - overhead - minimum.reduce((sum, n) => sum + n, 0);
      if (available < 0 && keep.length > 1) {
        const worst = keep.reduce((a, b) => b.rank > a.rank ? b : a);
        dropped.push(worst.item.postNumber); keep = keep.filter(k => k !== worst); continue;
      }
      if (available < 0) throw new ForumError("devforum_output_budget", "This post cannot fit the tool output allowance. Increase AGENT_MAX_TOOL_RESULT_LENGTH.");
      const allowances = [...minimum], content = available;
      const order = items.map((_, index) => ({index, rank: keep[index]!.rank})).sort((a, b) => a.rank - b.rank).map(x => x.index);
      for (const pass of [0, 1]) for (const index of order) {
        const item = items[index]!, remaining = item.totalLength - item.offset - allowances[index]!;
        const cap = pass === 0 && item.role === "question" && items.length > 1 ? Math.max(0, Math.floor(content * 0.35) - allowances[index]!) : Infinity;
        const extra = Math.max(0, Math.min(available, remaining, cap));
        allowances[index]! += extra; available -= extra;
      }
      data.items = items.map((item, index) => {
        const chunk = chunkContent(item.content, item.offset, allowances[index]!);
        return {...item, ...chunk, excerpt: item.offset > 0 || chunk.nextOffset !== undefined};
      });
      data.partial ||= dropped.length > 0 || data.items.some(item => item.kind === "post" && item.excerpt);
      data.citations = data.items.map(({url, title, topicId, postNumber}) => ({url, title, topicId, postNumber}));
      if (data.notShown && !data.notShown.length) delete data.notShown;
      return dropped;
    }
  }
  private async topic(p: ToolParams, scope: RequestScope, budget: number): Promise<ToolResult> {
    const {topicId, postNumber: linkedPost} = target(p);
    const categoriesLoaded = this.categories(scope);
    const response = await this.http.get(`/t/${topicId}.json`, 120_000, v => parseTopic(v, topicId), scope);
    const topic = response.value, responses: Cached<unknown>[] = [response], warnings: string[] = [], hints: string[] = [];
    const byNumber = new Map(topic.posts.map(post => [post.number, post]));
    const load = async (number: number): Promise<Post | undefined> => {
      if (byNumber.has(number)) return byNumber.get(number);
      try { const extra = await this.getPost(topicId, number, scope); responses.push(extra); byNumber.set(number, extra.value); return extra.value; }
      catch (error) { scope.signal.throwIfAborted(); warnings.push(`Post #${number} unavailable: ${reason(error)}`); return undefined; }
    };
    const solutions = new Set(topic.solutionNumbers);
    const roleOf = (post: Post, focus?: number): Role => post.number === 1 ? "question" : solutions.has(post.number) ? "solution" : post.number === focus ? "match" : "reply";
    let selected: Array<{post: Post; role: Role}> = [], notShown: number[] = [];
    let followUp: string | undefined;

    if (Array.isArray(p.postNumbers)) {
      for (const number of [...new Set(p.postNumbers as number[])]) {
        const post = await load(number);
        if (post) selected.push({post, role: roleOf(post, number)});
      }
    } else if (p.page !== undefined) {
      const size = 8, page = Number(p.page), pages = Math.max(1, Math.ceil(topic.stream.length / size));
      if (page > pages) throw new ForumError("invalid_arguments", `This topic has ${pages} page${pages === 1 ? "" : "s"} of ${size} posts. Use page 1–${pages}.`);
      const window = topic.stream.slice((page - 1) * size, page * size), byId = new Map(topic.posts.map(post => [post.id, post]));
      const missing = window.filter(postId => !byId.has(postId));
      if (missing.length) {
        try {
          const qs = new URLSearchParams(); missing.forEach(postId => qs.append("post_ids[]", String(postId)));
          const more = await this.http.get(`/t/${topicId}/posts.json?${qs}`, 120_000, v => {
            if (!obj(v) || !obj(v.post_stream) || !Array.isArray(v.post_stream.posts)) return invalid();
            return v.post_stream.posts.map(post => parsePost(post, topicId));
          }, scope);
          responses.push(more); more.value.forEach(post => byId.set(post.id, post));
        } catch (error) { scope.signal.throwIfAborted(); warnings.push(`Some posts on this page could not be loaded: ${reason(error)}`); }
      }
      selected = window.flatMap(postId => byId.has(postId) ? [{post: byId.get(postId)!, role: roleOf(byId.get(postId)!)}] : []);
      if (page < pages) followUp = `read_devforum_topic(${JSON.stringify({topicId, page: page + 1})})`;
      hints.push(`Page ${page} of ${pages} in posting order.`);
    } else {
      // Best view: question, marked solution, the requested match, then the
      // highest-rated replies. Long topics add the forum's own "top replies" set.
      const candidates = new Map(topic.posts.map(post => [post.number, post]));
      if (topic.postsCount > topic.posts.length) {
        // The topic JSON only carries the first 20 posts. A topic-scoped search
        // ordered by likes finds the most valued replies anywhere in the thread.
        try {
          const ranked = await this.http.get(`/search.json?${new URLSearchParams({q: `topic:${topicId} order:likes`})}`, 300_000, parseSearch, scope);
          responses.push(ranked);
          const wanted = ranked.value.posts.filter(post => id(post.id) && !candidates.has(Number(post.post_number)) && (count(post.like_count) ?? 0) > 0)
            .sort((a, b) => (count(b.like_count) ?? 0) - (count(a.like_count) ?? 0)).slice(0, 8).map(post => post.id as number);
          if (wanted.length) {
            const qs = new URLSearchParams(); wanted.forEach(postId => qs.append("post_ids[]", String(postId)));
            const more = await this.http.get(`/t/${topicId}/posts.json?${qs}`, 120_000, v => {
              if (!obj(v) || !obj(v.post_stream) || !Array.isArray(v.post_stream.posts)) return invalid();
              return v.post_stream.posts.map(post => parsePost(post, topicId));
            }, scope);
            responses.push(more); more.value.forEach(post => { candidates.set(post.number, post); byNumber.set(post.number, post); });
          }
        } catch (error) { scope.signal.throwIfAborted(); warnings.push(`Could not rank later replies (${reason(error)}); showing early replies only.`); }
        hints.push(`Long topic (${topic.postsCount} posts): showing the question, solution and highest-rated replies. Find specific discussion with search_devforum({"query":"…","topicId":${topicId}}) or read in order with page:N.`);
      }
      const focus = id(p.focusPostNumber) ? p.focusPostNumber : linkedPost;
      const first = await load(1);
      if (first) selected.push({post: first, role: "question"});
      for (const number of topic.solutionNumbers) { const post = await load(number); if (post && number !== 1) selected.push({post, role: "solution"}); }
      if (focus && !solutions.has(focus) && focus !== 1) { const post = await load(focus); if (post) selected.push({post, role: "match"}); }
      const chosen = new Set(selected.map(s => s.post.number));
      const replies = [...candidates.values()].filter(post => !chosen.has(post.number) && post.cooked.trim()).sort((a, b) => (b.likes - a.likes) || (b.score - a.score));
      const room = Math.max(0, 9 - selected.length);
      // Replies keep posting order so "reply to #n" reads naturally.
      selected.push(...replies.slice(0, room).sort((a, b) => a.number - b.number).map(post => ({post, role: "reply" as const})));
      notShown = replies.slice(room).sort((a, b) => (b.likes - a.likes) || (b.score - a.score)).slice(0, 12).map(post => post.number).sort((a, b) => a - b);
    }

    await categoriesLoaded;
    const data = this.base("topic", topic.title, responses);
    data.topic = {posts: topic.postsCount, views: topic.views, category: this.categoryName(topic.categoryId), tags: topic.tags.length ? topic.tags : undefined,
      createdAt: topic.createdAt, lastPostedAt: topic.lastPostedAt, solutionPostNumbers: topic.solutionNumbers, closed: topic.closed || undefined};
    data.warnings = warnings; data.followUp = followUp; if (hints.length) data.hints = hints; data.partial = !!followUp || topic.postsCount > selected.length;
    if (notShown.length) data.notShown = notShown;
    if (!selected.length && (Array.isArray(p.postNumbers) || !topic.posts.length)) throw new ForumError("devforum_not_found", "None of the requested posts are available.");
    this.fitPosts(data, selected.map(({post, role}) => this.postItem(post, topic.title, role)), budget);
    return finishEvidence(data, budget);
  }
  private async post(p: ToolParams, scope: RequestScope, budget: number): Promise<ToolResult> {
    const {topicId, postNumber: linked} = target(p);
    const postNumber = Number(p.postNumber ?? linked ?? 1), offset = Number(p.offset ?? 0);
    const response = await this.getPost(topicId, postNumber, scope);
    const post = response.value, title = post.topicTitle ?? `DevForum topic ${topicId}`;
    const item = this.postItem(post, title, postNumber === 1 ? "question" : post.solution ? "solution" : "reply", offset);
    if (p.contentVersion && p.contentVersion !== item.contentVersion) throw new ForumError("devforum_content_changed", "The post was edited since the previous chunk. Restart at offset:0.");
    if (offset > item.totalLength) throw new ForumError("invalid_arguments", `offset is past the end of this post (${item.totalLength} characters). Restart at offset:0.`);
    const data = this.base("post", title, [response]);
    this.fitPosts(data, [item], budget);
    const shown = data.items[0] as ForumPostItem;
    data.continuation = {nextOffset: shown.nextOffset, contentVersion: shown.contentVersion};
    return finishEvidence(data, budget);
  }
}
