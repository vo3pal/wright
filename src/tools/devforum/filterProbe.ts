/** Opt-in anonymous verification of typed filters against Roblox's deployment. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DevForumClient } from "./client.js";
import { isDevForumEvidence } from "./types.js";
import type { ToolParams } from "../../agent/types.js";

type Obj = Record<string, unknown>;
const obj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
async function main(): Promise<void> {
  const dir = process.argv.find(a => a.startsWith("--report-dir="))?.slice(13);
  const selectedCase = process.argv.find(a => a.startsWith("--case="))?.slice(7);
  if (!dir) throw new Error("Missing --report-dir");
  let raw: Obj | undefined, rateLimited = false;
  const client = new DevForumClient({searchPacingMs: 2500, fetch: async (input, init) => {
    const response = await fetch(input, init); if (response.status === 429) rateLimited = true;
    if (new URL(String(input)).pathname === "/search.json" && response.ok && response.headers.get("content-type")?.includes("application/json")) {
      const value: unknown = await response.clone().json(); if (obj(value)) raw = value;
    }
    return response;
  }});
  const cases: Array<{id: string; params: ToolParams}> = [
    {id: "historical-range-first-posts", params: {query: "raycast", after: "2023-01-01", before: "2023-02-01", scope: "first_posts", sort: "oldest"}},
    {id: "last-30-days-matching-posts", params: {query: "raycast", lastDays: 30, scope: "all", sort: "latest"}},
    {id: "solved-popular-min-posts", params: {query: "raycast", status: "solved", sort: "likes"}},
    {id: "unsolved-new-topics", params: {query: "raycast", status: "unsolved", scope: "first_posts", sort: "latest_topic"}},
    {id: "closed-old-topics", params: {query: "raycast", status: "closed", sort: "oldest_topic"}},
    {id: "open-most-viewed", params: {query: "raycast", status: "open", sort: "views"}},
    {id: "title-range-category", params: {query: "raycast", scope: "titles", after: "2026-01-01", before: "2026-11-01", category: "scripting-support", sort: "latest_topic"}},
    {id: "public-author", params: {query: "raycast", author: "@NotoriousPyro", sort: "latest"}},
    {id: "single-tag", params: {query: "raycast", tags: ["raycasting"]}},
    {id: "two-tags-and", params: {query: "raycast", tags: ["raycasting", "scripting"]}},
  ];
  const reports: unknown[] = [];
  await mkdir(dir, {recursive: true});
  try {
    if (selectedCase && !cases.some(c => c.id === selectedCase)) throw new Error(`Unknown case: ${selectedCase}`);
    for (const {id, params} of cases.filter(c => !selectedCase || c.id === selectedCase)) {
      if (rateLimited) {console.log("Stopped after rate limit."); break;}
      raw = undefined;
      const started = performance.now(), result = await client.execute("search_devforum", {...params, limit: 3}, 7000);
      const snapshot = raw as Obj | undefined;
      const posts: Obj[] = Array.isArray(snapshot?.posts) ? snapshot.posts.filter(obj) : [], topics: Obj[] = Array.isArray(snapshot?.topics) ? snapshot.topics.filter(obj) : [];
      const checks: Record<string, boolean | string> = {nonempty: posts.length > 0 && topics.length > 0};
      if (params.category === "scripting-support") checks.category = topics.every(t => t.category_id === 55);
      if (params.scope === "titles") checks.title = topics.every(t => /raycast/i.test(String(t.title)));
      const ascending = (values: number[]) => values.every((value, index) => index === 0 || value >= values[index - 1]!);
      if (params.sort === "latest_topic" || params.sort === "oldest_topic") {
        const dates = topics.map(t => Date.parse(String(t.created_at)));
        checks.topicOrder = ascending(params.sort === "latest_topic" ? dates.reverse() : dates);
      }
      if (params.sort === "latest" || params.sort === "oldest") {
        const dates = posts.map(p => Date.parse(String(p.created_at)));
        checks.postOrder = ascending(params.sort === "latest" ? dates.reverse() : dates);
      }
      if (params.sort === "likes") checks.likesOrder = ascending(posts.map(p => Number(p.like_count)).reverse());
      if (params.scope === "first_posts") checks.firstPosts = posts.every(p => p.post_number === 1);
      if (params.after) checks.after = posts.every(p => typeof p.created_at === "string" && p.created_at >= String(params.after));
      if (params.before) checks.before = posts.every(p => typeof p.created_at === "string" && p.created_at < String(params.before));
      if (params.lastDays) checks.lastDays = posts.every(p => typeof p.created_at === "string" && Date.parse(p.created_at) >= Date.now() - Number(params.lastDays) * 86400_000 - 86400_000);
      if (params.author) checks.author = posts.every(p => String(p.username).toLowerCase() === String(params.author).replace(/^@/, "").toLowerCase());
      if (params.status === "solved") checks.solved = topics.every(t => t.has_accepted_answer === true);
      if (params.status === "unsolved") checks.unsolved = topics.every(t => t.has_accepted_answer !== true);
      if (params.status === "closed") checks.closed = topics.every(t => t.closed === true);
      if (params.status === "open") checks.open = topics.every(t => t.closed === false && t.archived === false);
      if (Array.isArray(params.tags)) checks.tags = topics.length ? topics.every(t => Array.isArray(t.tags) && (params.tags as string[]).every(tag => (t.tags as unknown[]).some(value => value === tag || obj(value) && value.slug === tag))) : "No matching tags/topics; empty result does not prove tag availability.";
      const evidence = result.ok && isDevForumEvidence(result.data) ? result.data : undefined;
      const entry = {id, params, ok: result.ok, elapsedMs: Math.round(performance.now() - started), checks, rawPostsChecked: posts.length, rawTopicsChecked: topics.length,
        ...(result.ok ? {items: evidence?.items.map(i => ({title: i.title, url: i.url, matchedPostDate: i.createdAt, topicCreatedAt: i.kind === "search" ? i.topicCreatedAt : undefined})), filters: evidence?.filters, displayLength: result.display.length} : {code: result.code, error: result.error})};
      reports.push(entry); console.log(JSON.stringify(entry));
      if (!result.ok || Object.values(checks).includes(false)) process.exitCode = 1;
      await writeFile(join(dir, selectedCase ? `devforum-filter-${selectedCase}.json` : "devforum-filter-live.json"), JSON.stringify({testedAt: new Date().toISOString(), reports}, null, 2));
    }
  } finally {client.close();}
}
void main().catch(error => {console.error(error); process.exitCode = 1;});
