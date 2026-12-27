import type { StudioBridge } from "../../bridge/studioBridge.js";
import type { ToolExecutionContext } from "../../agent/types.js";
import { changedOldHunks, hasCompleteScriptRead, observeScriptRead, observeScriptWrite, unreadChangedRanges } from "./scriptObservations.js";

let failed = 0;
function check(name: string, condition: boolean, detail?: unknown): void {
  if (condition) console.log(`  ok   - ${name}`);
  else { failed++; console.error(`  FAIL - ${name}`, detail ?? ""); }
}

const bridge = {} as StudioBridge;
const context = { sessionId: "s", runId: "r" } as ToolExecutionContext;
const path = "ReplicatedStorage.Net.SchemaTests";
const before = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";
const edit = (mutate: (rows: string[]) => void) => {
  const rows = before.trimEnd().split("\n"); mutate(rows); return rows.join("\n") + "\n";
};

check("identical sources have no hunks", changedOldHunks(before, before).length === 0);
check("CRLF-only differences are ignored", changedOldHunks(before, before.replace(/\n/g, "\r\n")).length === 0);
const twoEdits = changedOldHunks(before, edit((rows) => { rows[9] = "changed"; rows[149] = "changed"; }));
check("separate edits stay separate hunks", twoEdits.length === 2 && twoEdits[0]!.start === 10 && twoEdits[1]!.start === 150, twoEdits);

// The model read lines 60-140 only (as in the screenshot: an edit near line 99).
observeScriptRead(bridge, context, path, { sourceRevision: "rev1", totalLines: 200, startLine: 60, endLine: 140, source: "" });

const inside = edit((rows) => rows.splice(98, 1, "local counts = Schema.map(", "\tSchema.string(),", "\tSchema.number({ integer = true })", ")"));
check("an edit inside the read range is allowed", unreadChangedRanges(bridge, context, path, "rev1", before, inside)?.length === 0);

const outside = edit((rows) => { rows[19] = "changed"; });
const outsideResult = unreadChangedRanges(bridge, context, path, "rev1", before, outside);
check("an edit to an unread line is reported", outsideResult?.length === 1 && outsideResult[0]![0] === 20, outsideResult);

// A model that rebuilt the file from what it saw drops the unread tail.
const truncated = edit((rows) => rows.splice(150));
const truncatedResult = unreadChangedRanges(bridge, context, path, "rev1", before, truncated);
check("dropping unread lines is reported", truncatedResult?.[0]?.[0] === 151 && truncatedResult[0]![1] === 200, truncatedResult);

const insertedNextToRead = edit((rows) => rows.splice(140, 0, "-- appended after line 140"));
check("an insertion beside a read line is allowed", unreadChangedRanges(bridge, context, path, "rev1", before, insertedNextToRead)?.length === 0);

const insertedBlind = edit((rows) => rows.splice(10, 0, "-- inserted at line 11"));
check("an insertion between unread lines is reported", (unreadChangedRanges(bridge, context, path, "rev1", before, insertedBlind)?.length ?? 0) > 0);

const unreadRevision = unreadChangedRanges(bridge, context, path, "rev2", before, inside);
check("with no read of a revision, every changed line is unseen", unreadRevision.length === 1 && unreadRevision[0]![0] === 99 && unreadRevision[0]![1] === 99, unreadRevision);

observeScriptWrite(bridge, context, [path, undefined], "rev3", before);
check("what the run itself saved counts as a complete read", hasCompleteScriptRead(bridge, context, path, "rev3") &&
  unreadChangedRanges(bridge, context, path, "rev3", before, outside).length === 0);
check("but only in that run", !hasCompleteScriptRead(bridge, { ...context, runId: "other" } as ToolExecutionContext, path, "rev3"));

process.exit(failed === 0 ? 0 : 1);
