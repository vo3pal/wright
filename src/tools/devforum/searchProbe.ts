/** Opt-in comparison of task-language/API/title searches. No account or model call. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DevForumClient } from "./client.js";
import { isDevForumEvidence } from "./types.js";
import type { ToolExecutionContext, ToolParams } from "../../agent/types.js";

const scenarios: Array<{id: string; queries: ToolParams[]}> = [
  {id: "character-nil", queries: [{query: "character nil", titleOnly: true}, {query: "CharacterAdded respawn"}]},
  {id: "raycast-exclude", queries: [{query: "raycast ignore character", titleOnly: true, solvedOnly: true}, {query: "raycast ignore", titleOnly: true, solvedOnly: true}]},
  {id: "datastore-throttle", queries: [{query: '"DataStore request was added to queue"', titleOnly: true}, {query: "datastore throttling", titleOnly: true}]},
  {id: "remote-security", queries: [{query: "RemoteEvent security", titleOnly: true}, {query: "remote events exploits"}]},
  {id: "pathfinding-stuck", queries: [{query: "pathfinding stuck", titleOnly: true, solvedOnly: true}, {query: "NPC stuck wall", titleOnly: true, solvedOnly: true}]},
  {id: "animation-owner", queries: [{query: "animation not playing", titleOnly: true}, {query: "AnimationTrack Play"}]},
  {id: "touch-debounce", queries: [{query: "Touched debounce", titleOnly: true, solvedOnly: true}, {query: "Touched multiple times", titleOnly: true, solvedOnly: true}]},
  {id: "viewport-camera", queries: [{query: "ViewportFrame fit", titleOnly: true, solvedOnly: true}, {query: "ViewportFrame camera", titleOnly: true}]},
  {id: "streaming-client", queries: [{query: "StreamingEnabled missing", titleOnly: true}, {query: "WaitForChild streaming"}]},
  {id: "ui-mobile", queries: [{query: "UIScale", titleOnly: true}, {query: "UI mobile scaling", titleOnly: true}]},
  {id: "long-tutorial", queries: [{query: "PartCache", titleOnly: true}, {query: "object pooling", titleOnly: true}]},
  {id: "recent-server-authority", queries: [{query: '"Server Authority"', titleOnly: true, sort: "latest", after: "2026-09-01"}, {query: '"Server Authority"', titleOnly: true}]},
];

async function main(): Promise<void> {
  const reportDir = process.argv.find(a => a.startsWith("--report-dir="))?.slice(13);
  if (!reportDir) throw new Error("--report-dir is required.");
  let outbound = 0, rateLimited = false;
  const client = new DevForumClient({searchPacingMs: 2500, fetch: async (input, init) => {outbound++; const response = await fetch(input, init); if (response.status === 429) rateLimited = true; return response;}});
  const results: unknown[] = [];
  await mkdir(reportDir, {recursive: true});
  try {
    for (const scenario of scenarios) {
      const context: ToolExecutionContext = {signal: new AbortController().signal, runId: `queries-${scenario.id}`, sessionId: "public-search-probe", toolCallId: "probe", ordinal: 1, turn: 1};
      for (const params of scenario.queries) {
        if (rateLimited) break;
        const start = performance.now(), before = outbound;
        const result = await client.execute("search_devforum", {...params, limit: 3}, 7000, context);
        const entry = {id: scenario.id, params, elapsedMs: Math.round(performance.now() - start), outbound: outbound - before, result};
        results.push(entry);
        console.log(JSON.stringify({id: scenario.id, params, ok: result.ok, elapsedMs: entry.elapsedMs, ...(!result.ok ? {code: result.code, error: result.error} : isDevForumEvidence(result.data) ? {hits: result.data.items.map(item => ({title: item.title, url: item.url, excerpt: item.kind === "search" ? item.excerpt : ""}))} : {})}));
        await writeFile(join(reportDir, "devforum-search-strategies.json"), JSON.stringify({capturedAt: new Date().toISOString(), results, outbound}, null, 2));
      }
      client.endRun(context.runId);
      if (rateLimited) {console.log("Stopped after a rate limit; no further public searches sent."); break;}
    }
  } finally {client.close();}
}
void main().catch(error => {console.error(error); process.exitCode = 1;});
