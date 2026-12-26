/** Opt-in task workflows against public endpoints, with deterministic offline replay. */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DevForumClient } from "./client.js";
import { isDevForumEvidence, type DevForumEvidence, type ForumPostItem } from "./types.js";
import type { ToolExecutionContext, ToolParams, ToolResult } from "../../agent/types.js";
import { ForumError } from "./http.js";

interface Scenario {id: string; task: string; query: string; category?: string; solvedOnly?: boolean; after?: string; sort?: string; titleOnly?: boolean}
const cases: Scenario[] = [
  {id: "character-nil", task: "Fix Character being nil when a player respawns", query: '"Character" "nil" respawn', category: "scripting-support"},
  {id: "raycast-exclude", task: "Make a weapon raycast ignore the shooter's character", query: "RaycastParams FilterDescendantsInstances character", solvedOnly: true},
  {id: "datastore-throttle", task: "Handle DataStore request queue/throttling without losing saves", query: '"DataStore request was added to queue"'},
  {id: "remote-security", task: "Validate server RemoteEvents to prevent exploiters awarding currency", query: "RemoteEvent server validation exploits", category: "scripting-support"},
  {id: "pathfinding-stuck", task: "Fix NPC pathfinding that gets stuck behind a wall", query: "PathfindingService NPC stuck wall", solvedOnly: true},
  {id: "animation-owner", task: "Diagnose an animation that loads but does not play", query: '"AnimationTrack" "not playing"', category: "scripting-support"},
  {id: "touch-debounce", task: "Stop a Touched damage script firing several times", query: "Touched damage debounce", solvedOnly: true},
  {id: "viewport-camera", task: "Frame an arbitrary model in a ViewportFrame", query: "ViewportFrame camera fit model", solvedOnly: true},
  {id: "streaming-client", task: "Handle a model missing on the client with StreamingEnabled", query: "StreamingEnabled WaitForChild client model", category: "scripting-support"},
  {id: "profile-saving", task: "Understand saving data on shutdown with BindToClose", query: "BindToClose save data PlayerRemoving", solvedOnly: true},
  {id: "ui-mobile", task: "Keep a ScreenGui sized correctly on different screens", query: "UIScale UIAspectRatioConstraint mobile", category: "scripting-support"},
  {id: "recent-server-authority", task: "Find recent discussion of Server Authority changes", query: '"Server Authority"', after: "2026-09-01", sort: "latest"},
  {id: "exact-error", task: "Investigate an infinite yield warning", query: '"Infinite yield possible" "WaitForChild"'},
  {id: "long-tutorial", task: "Read usable code from a long tutorial on object pooling", query: "PartCache", category: "community-resources"},
  {id: "unknown-category", task: "Recover from a misspelled category", query: "raycast", category: "scripting-suport"},
  {id: "no-results", task: "Report honestly when no discussion matches", query: "wright_no_such_thread_61ff0d91"},
];
type Obj = Record<string, unknown>;
const obj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const pick = (v: Obj, keys: string[]) => Object.fromEntries(keys.filter(k => v[k] !== undefined).map(k => [k, v[k]]));
function compact(v: unknown): unknown {
  if (!obj(v)) return v;
  const fields = ["id", "title", "accepted_answer", "post_stream", "topics", "posts", "grouped_search_result", "categories", "topic_id", "post_number", "cooked", "username", "created_at", "updated_at"];
  const result = pick(v, fields);
  const post = (p: unknown) => obj(p) ? pick(p, ["id", "topic_id", "post_number", "cooked", "username", "created_at", "updated_at", "accepted_answer", "blurb"]) : p;
  if (obj(result.post_stream)) result.post_stream = {stream: result.post_stream.stream, posts: Array.isArray(result.post_stream.posts) ? result.post_stream.posts.map(post) : []};
  if (Array.isArray(result.posts)) result.posts = result.posts.map(post);
  if (Array.isArray(result.topics)) result.topics = result.topics.map(t => obj(t) ? pick(t, ["id", "title", "category_id", "created_at", "last_posted_at", "has_accepted_answer", "posts_count", "slug"]) : t);
  if (Array.isArray(result.categories)) result.categories = result.categories.map(c => obj(c) ? pick(c, ["id", "name", "slug", "parent_category_id"]) : c);
  return result;
}
type Capture = Record<string, {status: number; headers: Record<string, string>; body: unknown}>;
type Step = {name: string; params: ToolParams; elapsedMs: number; outbound: number; result: ToolResult};
async function main(): Promise<void> {
  const reportDir = process.argv.find(a => a.startsWith("--report-dir="))?.slice(13);
  if (!reportDir) throw new Error("--report-dir is required.");
  const replay = process.argv.includes("--replay"), refined = process.argv.includes("--refined"), label = process.argv.find(a => a.startsWith("--label="))?.slice(8) ?? (refined ? "refined" : replay ? "after" : "baseline");
  const path = join(reportDir, refined ? "devforum-practical-refined-capture.json" : "devforum-practical-capture.json");
  let captured: Capture = {};
  try {captured = JSON.parse(await readFile(path, "utf8"));} catch (error) {if (replay) throw error;}
  let outbound = 0, rateLimited = false;
  const client = new DevForumClient({searchPacingMs: replay ? 0 : 2500, fetch: async (input, init) => {
    const url = new URL(String(input)), key = url.pathname + url.search;
    if (replay) {
      const fixture = captured[key];
      if (!fixture) throw new ForumError("probe_fixture_missing", `No saved response for ${key}. This is a replay gap, not a production network failure.`);
      return new Response(JSON.stringify(fixture.body), {status: fixture.status, headers: fixture.headers});
    }
    outbound++;
    const response = await fetch(input, init);
    if (response.status === 429) rateLimited = true;
    if (response.headers.get("content-type")?.includes("application/json")) {
      const body = compact(await response.clone().json());
      captured[key] = {status: response.status, headers: {"content-type": "application/json", ...(response.headers.has("retry-after") ? {"retry-after": response.headers.get("retry-after")!} : {})}, body};
    }
    return response;
  }});
  const results: Array<{scenario: Scenario; steps: Step[]; metrics: Record<string, unknown>}> = [];
  await mkdir(reportDir, {recursive: true});
  try {
    const refinements: Record<string, string> = {"character-nil": "character respawn", "raycast-exclude": "raycast ignore character", "remote-security": "RemoteEvent security", "pathfinding-stuck": "NPC stuck wall", "animation-owner": "animation not playing", "touch-debounce": "Touched debounce", "viewport-camera": "ViewportFrame camera distance", "streaming-client": "StreamingEnabled parts", "ui-mobile": "UI mobile scaling", "long-tutorial": "PartCache"};
    const selected = process.argv.find(a => a.startsWith("--case="))?.slice(7);
    for (const original of cases.filter(s => !selected || s.id === selected)) {
      const scenario = refined && original.id in refinements ? {...original, query: refinements[original.id]!, titleOnly: true} : original;
      if (rateLimited) {console.log("Stopped public evaluation after a rate limit; no additional queries sent."); break;}
      const steps: Step[] = [], context: ToolExecutionContext = {signal: new AbortController().signal, runId: `practical-${scenario.id}`, sessionId: "public-probe", toolCallId: "probe", ordinal: 1, turn: 1};
      const call = async (name: string, params: ToolParams): Promise<DevForumEvidence | undefined> => {
        const start = performance.now(), before = outbound;
        const result = await client.execute(name, params, 7000, context);
        steps.push({name, params, elapsedMs: Math.round(performance.now() - start), outbound: outbound - before, result});
        return result.ok && isDevForumEvidence(result.data) ? result.data : undefined;
      };
      const params: ToolParams = {query: scenario.query, limit: 3};
      for (const key of ["category", "solvedOnly", "after", "sort", "titleOnly"] as const) if (scenario[key] !== undefined) params[key] = scenario[key]!;
      let search = await call("search_devforum", params);
      if (process.argv.includes("--recover") && scenario.id !== "no-results") {
        // Exercise the explicit alternatives returned to the model. This is a
        // test orchestrator, not an automatic hidden query rewrite in the tool.
        const alternatives = search?.suggestedSearches ?? [];
        for (const suggestion of alternatives.slice(0, 2)) {
          if (search?.items.length || rateLimited) break;
          const alternate = JSON.parse(suggestion.slice("search_devforum(".length, -1)) as ToolParams;
          search = await call("search_devforum", alternate);
        }
      }
      const topics: DevForumEvidence[] = [];
      for (const match of search?.items.slice(0, 2) ?? []) {
        const topic = await call("read_devforum_topic", {topicId: match.topicId, ...((refined || process.argv.includes("--focus")) && match.postNumber ? {focusPostNumber: match.postNumber} : {})});
        if (topic) topics.push(topic);
        // Verify the exact hit is actually present, rather than assuming a first page includes it.
        if (match.postNumber && !topic?.items.some(item => item.postNumber === match.postNumber)) await call("read_devforum_post", {topicId: match.topicId, postNumber: match.postNumber});
        const solution = topic?.items.find((item): item is ForumPostItem => item.kind === "post" && item.solution && item.excerpt);
        if (solution?.nextOffset) await call("read_devforum_post", {topicId: solution.topicId, postNumber: solution.postNumber});
        if (rateLimited) break;
      }
      const posts = topics.flatMap(t => t.items).filter((i): i is ForumPostItem => i.kind === "post");
      const metrics = {searchOk: !!search, hits: search?.items.map(i => ({title: i.title, url: i.url, excerpt: i.kind === "search" ? i.excerpt : ""})),
        errors: steps.filter(s => !s.result.ok).map(s => !s.result.ok ? {name: s.name, code: s.result.code, error: s.result.error} : {}),
        postsShown: posts.length, completePosts: posts.filter(p => !p.excerpt).length, completeSolutions: posts.filter(p => p.solution && !p.excerpt).length,
        codeFragments: posts.filter(p => p.codeFragment).length, usefulContentChars: posts.reduce((sum, p) => sum + p.content.length, 0),
        outbound: steps.reduce((sum, s) => sum + s.outbound, 0), elapsedMs: steps.reduce((sum, s) => sum + s.elapsedMs, 0), maxDisplay: Math.max(...steps.map(s => s.result.ok ? s.result.display.length : 0))};
      results.push({scenario, steps, metrics}); client.endRun(context.runId);
      console.log(JSON.stringify({id: scenario.id, ...metrics}));
      // Persist each completed task so interruptions do not discard useful evidence.
      await writeFile(join(reportDir, `devforum-practical-${label}.json`), JSON.stringify({replay, label, capturedAt: new Date().toISOString(), results}, null, 2));
      if (!replay) await writeFile(path, JSON.stringify(captured));
    }
  } finally {client.close();}
}
void main().catch(error => {console.error(error); process.exitCode = 1;});
