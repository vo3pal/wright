import { coerceParams } from "./validation.js";
import type { Tool } from "./types.js";

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean): void {
  if (condition) {
    passed++;
    console.log(`  ok   - ${name}`);
  } else {
    failed++;
    console.error(`  FAIL - ${name}`);
  }
}

const tool: Tool = {
  name: "demo",
  description: "demo",
  parameters: [
    { name: "name", description: "a string", required: true, type: "string" },
    { name: "count", description: "a number", required: false, type: "number" },
    { name: "level", description: "an integer", required: false, type: "integer" },
    { name: "active", description: "a boolean", required: false, type: "boolean" },
    {
      name: "mode",
      description: "an enum",
      required: false,
      type: "enum",
      enumValues: ["read", "write"],
    },
    { name: "properties", description: "Roblox properties", required: false, type: "object" },
    { name: "patches", description: "source patches", required: false, type: "array" },
    { name: "value", description: "any native JSON value", required: false, type: "json" },
  ],
  execute: () => "ok",
};

const r1 = coerceParams(tool, { name: "hello" });
check("string passes through", r1.ok && r1.values.name === "hello");

const r2 = coerceParams(tool, { name: "x", count: "3.14" });
check("number coerces to float", r2.ok && r2.values.count === 3.14);

const r3 = coerceParams(tool, { name: "x", count: "abc" });
check("non-numeric number rejected", !r3.ok);

const r4 = coerceParams(tool, { name: "x", level: "42" });
check("integer coerces", r4.ok && r4.values.level === 42);

const r5 = coerceParams(tool, { name: "x", level: "4.5" });
check("non-integer rejected", !r5.ok);

const r6 = coerceParams(tool, { name: "x", active: "true" });
check("boolean true coerces", r6.ok && r6.values.active === true);

const r7 = coerceParams(tool, { name: "x", active: "no" });
check("boolean no -> false", r7.ok && r7.values.active === false);

const r8 = coerceParams(tool, { name: "x", active: "maybe" });
check("invalid boolean rejected", !r8.ok);

const r9 = coerceParams(tool, { name: "x", mode: "write" });
check("valid enum passes", r9.ok && r9.values.mode === "write");

const r10 = coerceParams(tool, { name: "x", mode: "delete" });
check("invalid enum rejected", !r10.ok);

const r11 = coerceParams(tool, { name: "x" });
check("absent optional params are omitted", r11.ok && !("count" in r11.values));

const r12 = coerceParams(tool, { name: "x", count: "1", mode: "bad" });
check("error message names the bad param", !r12.ok && r12.message.includes("mode"));

const r13 = coerceParams(tool, {
  name: "part",
  properties: { Position: [0, 5, -20], Orientation: [0, 90, 0] },
  patches: [{ old: "x", new: "y" }],
});
check(
  "native JSON objects and arrays survive validation",
  r13.ok && Array.isArray((r13.values.properties as { Position: unknown[] }).Position) && Array.isArray(r13.values.patches),
);

const r14 = coerceParams(tool, { name: "part", value: [1, 0, 0, 60] });
check("polymorphic JSON values retain their native type", r14.ok && Array.isArray(r14.values.value));

const r15 = coerceParams(tool, { name: "part", cout: 3 });
check("unknown parameter names are rejected instead of ignored", !r15.ok && r15.message.includes("cout"));

// Weaker models send "" / null for every optional field they do not use.
const pagedTool: Tool = {
  name: "page",
  description: "demo",
  parameters: [
    { name: "path", description: "root", required: false, type: "string" },
    { name: "cursor", description: "page cursor", required: false, type: "string" },
    { name: "limit", description: "page size", required: false, type: "integer" },
    { name: "new", description: "replacement", required: false, type: "string", allowEmpty: true },
    { name: "query", description: "search text", required: true, type: "string" },
  ],
  execute: () => "ok",
};

const r16 = coerceParams(pagedTool, { query: "x", path: "", cursor: "", limit: null });
check(
  "empty or null optional arguments count as omitted",
  r16.ok && !("path" in r16.values) && !("cursor" in r16.values) && !("limit" in r16.values),
);

const r17 = coerceParams(pagedTool, { query: "x", new: "" });
check("allowEmpty keeps a meaningful empty string", r17.ok && r17.values.new === "");

const r18 = coerceParams(pagedTool, { query: "" });
check("required arguments keep their empty value", r18.ok && r18.values.query === "");

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
