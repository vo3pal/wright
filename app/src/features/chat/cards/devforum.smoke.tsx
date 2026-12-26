import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { demoDevForumEvidence } from "@/bridge/demoDevForumFixture";
import { isDevForumEvidence } from "@/protocol/devforum";
import { TOOL_CATEGORIES, inspectLabel, createTurn, applyAgentEvent } from "@/state/turnReducer";
import type { AgentEvent } from "@/protocol/agentEvents";
import { DevForumEvidenceView, DevForumResult } from "./DevForumResult";

const data = demoDevForumEvidence("search");
assert.ok(isDevForumEvidence(data));
assert.ok(isDevForumEvidence(JSON.parse(JSON.stringify(data))));
assert.equal(isDevForumEvidence({...data, schemaVersion: 99}), false);
assert.equal(isDevForumEvidence({...data, items: [{...data.items[0], url: "javascript:alert(1)"}]}), false);
assert.equal(isDevForumEvidence({...data, items: [{...data.items[0], category: {malformed: true}}]}), false);
assert.equal(isDevForumEvidence({...data, items: [{...data.items[0], url: "https://evil.example/t/42"}]}), false);
assert.equal(TOOL_CATEGORIES.search_devforum, "inspect");
assert.equal(inspectLabel("search_devforum", {query: "raycast"}, "running"), "Searching DevForum: raycast");
assert.equal(inspectLabel("read_devforum_post", {postNumber: 5}, "done"), "Read DevForum post #5");
const turn = createTurn("forum-run", "Research", Date.now());
const base = {sessionId: "fixture", runId: "forum-run", timestamp: Date.now(), turn: 1, toolCallId: "forum-call", ordinal: 1, name: "search_devforum", params: {query: "raycast"}};
const attempt = {turn: 1, attempt: 1, attemptId: "forum-attempt", queueId: "forum-queue", index: 0};
const events: AgentEvent[] = [
  {...base, ...attempt, sequence: 1, type: "tool_call_announced"},
  {...base, ...attempt, sequence: 2, type: "tool_call_ready"},
  {...base, sequence: 3, type: "tool_start"},
  {...base, sequence: 4, type: "tool_end", ok: true, durationMs: 20, preview: "Sources", result: {ok: true, display: "Sources", data}},
];
for (const event of JSON.parse(JSON.stringify(events))) applyAgentEvent(turn, event);
const replayed = Object.values(turn.toolCalls).find(call => call.name === "search_devforum")!;
assert.equal(replayed.category, "inspect");
assert.equal(replayed.status, "done");
assert.ok(isDevForumEvidence(replayed.result?.data));
const escaped = renderToStaticMarkup(<DevForumEvidenceView data={{...data, items: [{...data.items[0], title: '<script>alert("x")</script>'}]}} />);
assert.doesNotMatch(escaped, /<script>/);
assert.match(escaped, /href="https:\/\/devforum.roblox.com\/t\/2006620\/5"/);
assert.match(escaped, /noopener noreferrer/);
assert.match(renderToStaticMarkup(<DevForumEvidenceView data={demoDevForumEvidence("topic")} />), /Code|RaycastParams/);
assert.match(renderToStaticMarkup(<DevForumEvidenceView data={demoDevForumEvidence("search", true)} />), /No matching public topics/);
const stopped = renderToStaticMarkup(<DevForumResult call={{...replayed, result: undefined, status: "failed", phase: "unconfirmed"}} />);
assert.match(stopped, /DevForum search stopped/); assert.doesNotMatch(stopped, /shimmer-/);
// Server rendering reads the store's initial state, so a completed card starts collapsed.
// Render the fallback while the card is still open (running) to check its body.
const fallback = renderToStaticMarkup(<DevForumResult call={{...replayed, status: "running", result: {ok: true, display: "Older saved result", data: {...data, schemaVersion: 99}}}} />);
assert.match(fallback, /Older saved result/);
const focused = demoDevForumEvidence("topic");
focused.items = focused.items.map(item => item.kind === "post" ? {...item, focused: true} : item);
focused.suggestedSearches = ['search_devforum({"query":"UI mobile scaling","titleOnly":true})'];
const focusHtml = renderToStaticMarkup(<DevForumEvidenceView data={focused} />);
assert.match(focusHtml, /Search match/); assert.doesNotMatch(focusHtml, /Alternative search terms/);
assert.ok(isDevForumEvidence(focused));
const filtered = {...data, filters: [{label: "After", value: "2026-01-01"}, {label: "Before", value: "2026-02-01"}],
  items: data.items.map(item => item.kind === "search" ? {...item, createdAt: "2026-01-15T12:00:00Z", topicCreatedAt: "2020-06-01T12:00:00Z"} : item)};
assert.ok(isDevForumEvidence(filtered));
const filterHtml = renderToStaticMarkup(<DevForumEvidenceView data={filtered} />);
assert.doesNotMatch(filterHtml, /Active search filters|Continuation details|Fetched|forum-footer/);
assert.match(filterHtml, /title="Scripting Support/);
assert.equal(isDevForumEvidence({...data, filters: [{label: "Date", value: {invalid: true}}]}), false);
assert.equal(isDevForumEvidence({...data, items: [{...data.items[0], topicCreatedAt: 42}]}), false);
console.log("DevForum UI: safe rendering, source links, DTO validation, replay and inspection labels passed.");
