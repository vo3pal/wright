import { strict as assert } from "node:assert";
import { writeHostEvent } from "./frameWriter.js";

const event = { type: "replay", events: ["🧩".repeat(1_000_000)] };
const lines: string[] = [];
writeHostEvent(event, (line) => lines.push(line));
assert.ok(lines.length > 1);
const chunks = lines.map((line) => JSON.parse(line) as {
  type: string; id: string; index: number; total: number; payload: string;
});
assert.ok(chunks.every((chunk, index) =>
  chunk.type === "host_chunk" && chunk.id === chunks[0]?.id &&
  chunk.index === index && chunk.total === chunks.length &&
  Buffer.byteLength(lines[index]!) < 8 * 1024 * 1024));
const recovered = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.payload, "base64"))).toString("utf8");
assert.deepEqual(JSON.parse(recovered), event);
console.log("large host event framing passed");
