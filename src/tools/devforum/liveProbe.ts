/** Opt in only: a handful of serial anonymous GETs. Never part of npm test. */
import { DevForumClient } from "./client.js";
import { isDevForumEvidence } from "./types.js";
import type { ToolParams } from "../../agent/types.js";

let outbound = 0;
const client = new DevForumClient({fetch: (input, init) => {outbound++; return fetch(input, init);}});
const samples: Array<[string, ToolParams]> = [
  ["search_devforum", {query: "raycast", solvedOnly: true, limit: 2}],
  ["read_devforum_topic", {topicId: 2006620, limit: 2}],
  ["read_devforum_post", {topicId: 2006620, postNumber: 5}],
];
if (process.argv.includes("--evaluate")) samples.push(
  ["search_devforum", {query: '"attempt to index nil"', limit: 2}],
  ["search_devforum", {query: "rendering", after: "2026-10-01", sort: "latest", limit: 2}],
  ["search_devforum", {query: "wright_no_such_thread_61ff0d91", limit: 2}],
  ["read_devforum_topic", {topicId: 4624565, page: 3}],
);
async function main(): Promise<void> {
try {
  for (const [name, params] of samples) {
    const start = Date.now(), before = outbound, result = await client.execute(name, params, 7000);
    if (!result.ok) {console.error(`${name}: ${result.code}: ${result.error}`); process.exitCode = 1; break;}
    if (!isDevForumEvidence(result.data)) throw new Error("Invalid evidence DTO");
    console.log(JSON.stringify({name, durationMs: Date.now() - start, displayLength: result.display.length, items: result.data.items.length,
      partial: result.data.partial, outbound: outbound - before, citations: result.data.citations.map(c => c.url), warnings: result.data.warnings,
      ...(process.argv.includes("--evaluate") ? {params, coverage: result.data.coverage, excerpts: result.data.items.map(item => ({title: item.title, date: item.createdAt, excerpt: (item.kind === "search" ? item.excerpt : item.content).slice(0, 350)}))} : {})}));
  }
} finally {client.close();}
}
void main().catch(error => {console.error(error); process.exitCode = 1;});
