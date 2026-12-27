import assert from "node:assert/strict";
import type { Turn } from "@/state/turnReducer";
import { portableReply, snapshots, visual, type Snapshot } from "./richReply";

const data: Snapshot = {
  version: 1, runId: "first", ref: "source", title: "First | visit", unit: "ratio", game: "Demo", universeId: 123,
  labels: ["Jan 8", "Jan 9"], previousDates: ["Jan 6", "Jan 7"], period: "Jan 8-9", asOf: "2026-01-10T00:00:00Z",
  kind: "line", series: [{ name: "Current", values: [0, null] }, { name: "Previous", values: [0.125, 0.225] }],
};
const call = { name: "read_analytics", status: "done", result: { ok: true, data } };
const turn = JSON.parse(JSON.stringify({ runId: "first", toolCalls: { call } })) as Turn;
const reports = snapshots(turn);
const body = '{"view":"comparison","ref":"source"}';
const text = "Here:\n\n```wright-v1\n" + body + "\n```";
assert(visual(body, reports));
assert.match(portableReply(text, turn), /Jan 8 vs Jan 6 \| 0% \| 12.5%/);
assert.match(portableReply(text, turn), /Jan 9 vs Jan 7 \| Unavailable/);
assert.equal(portableReply(text, { ...turn, runId: "second" }), text);
assert.equal(snapshots({ ...turn, cloud: { universeId: 456, link: "demo".repeat(10), projectId: "other" } }).size, 0);
for (const wrong of [{ ...call, status: "failed" }, { ...call, name: "read_script" },
  { ...call, result: { ok: true, data: { ...data, labels: Array(101).fill("x") } } }]) {
  assert.equal(snapshots({ ...turn, toolCalls: { wrong } } as unknown as Turn).size, 0);
}
const another = { ...call, result: { ok: true, data: { ...data, ref: "other", universeId: 456 } } };
assert.equal(snapshots({ ...turn, toolCalls: { call, another } } as unknown as Turn).size, 0);
for (const invalid of ['{"view":"line"', '{"view":"line","ref":"source","values":[12]}', '{"view":"funnel","ref":"source"}',
  '{"view":"svg","text":"<script>"}', JSON.stringify({ view: "flow", steps: Array(13).fill("x") })]) {
  assert.equal(visual(invalid, reports), undefined);
}
assert.deepEqual(visual('{"view":"flow","steps":["Join","Buy"]}', reports), { view: "flow", steps: ["Join", "Buy"] });
console.log("Rich reply provenance, limits, replay and portable copy passed.");
