import assert from "node:assert/strict";
import type { Root, RootContent } from "hast";
import { MarkdownBlockCache, parseMarkdown } from "./markdownPipeline";
import { normalizeReasoningText } from "./reasoningText";

const request = { id: 1, revision: 1, text: "" };
function elements(tree: Root | RootContent): Array<Extract<RootContent, { type: "element" }>> {
  return [...(tree.type === "element" ? [tree] : []), ...("children" in tree ? tree.children.flatMap(elements) : [])];
}
function textContent(tree: Root | RootContent): string {
  return tree.type === "text" ? tree.value : "children" in tree ? tree.children.map(textContent).join("") : "";
}
const document = "# Review\n\n| Name | Value |\n| --- | --- |\n| A | **bold** |\n\n- [x] Keep tasks\n- Math $x^2$\n\n```lua\nprint('hello')\n```\n\n[Reference][ref]\n\n[ref]: https://example.com\n\n@LobbySpawn";
const parsed = parseMarkdown({ ...request, text: document, references: [{ name: "LobbySpawn", path: "Workspace.LobbySpawn" }] });
const nodes = elements(parsed.tree);
for (const tag of ["h1", "table", "ul", "input", "pre", "code", "strong", "math"]) assert(nodes.some((node) => node.tagName === tag), `${tag} survives worker parsing`);
assert(nodes.some((node) => node.properties.href === "https://example.com/"));
assert(nodes.some((node) => String(node.properties.href).startsWith("studio:")));
console.log("  ok - worker parsing preserves Markdown, math, code, references, and Studio mentions");
const codeLinks = elements(parseMarkdown({ ...request, text: "Why `[@Plane](studio:Workspace.Planes.Plane)` works, `[@Isle](studio:Workspace.Isle \"Model\")`, `targetX` stays code and so does `[x](https://e.com)`." }).tree);
assert.deepEqual(codeLinks.filter((node) => node.tagName === "a").map((node) => node.properties.href), ["studio:Workspace.Planes.Plane", "studio:Workspace.Isle"]);
assert.deepEqual(codeLinks.filter((node) => node.tagName === "code").map(textContent), ["targetX", "[x](https://e.com)"]);
console.log("  ok - a Studio link wrapped in backticks becomes a link; other code spans stay code");
const unsafe = elements(parseMarkdown({ ...request, text: "[unsafe](javascript:alert)\n\n![bad](file:///secret)\n\n<script>alert(1)</script>" }).tree);
assert(!unsafe.some((node) => node.tagName === "script"));
assert(!unsafe.some((node) => String(node.properties.href ?? node.properties.src ?? "").match(/javascript:|file:/)));
const separated = parseMarkdown({ ...request, text: "Before.\n\n<div>Not Markdown</div>\n\nAfter." }).tree;
assert.equal(textContent(separated), "Before.\n\nAfter.", "skipping HTML preserves the surrounding paragraph breaks");
const plain = elements(parseMarkdown({ ...request, text: "@LobbySpawn" }).tree);
assert(!plain.some((node) => node.tagName === "a"), "a saved reply must not inherit another chat's Studio references");
console.log("  ok - the worker keeps HTML and URL safety rules");
const ref = "chat:0123456789abcdef01234567";
const scoped = elements(parseMarkdown({ ...request, text: `![Potion](${ref}) [Sketch](${ref}) ![bad](chat:../x) [bad](chat://other-thread/123)` }).tree);
assert.deepEqual(scoped.filter((n) => n.tagName === "img").map((n) => n.properties.src), [ref, ""]);
assert.deepEqual(scoped.filter((n) => n.tagName === "a").map((n) => n.properties.href), [ref, ""]);
console.log("  ok - only exact opaque chat IDs survive as local image and file references");

// Reproduce the networking trace: an orphan closing fence before prose, then
// several Lua blocks whose closing fences arrive glued to the next paragraph.
const networkingReasoning = [
  "Structure:\n\nReplicatedStorage\n  Shared\n    Networking",
  "```Actually, let me design a clean system.",
  "1. **`NetConfig`** (shared) — remote definitions.",
  "```lua\nNet.define({ name = \"PurchaseItem\" })\n```Hmm but defining on both sides must match.",
  "**Server usage:**\n```lua\nNet.fire(client, \"Notify\", \"Hello\")\n```**Client usage:**",
  "```lua\nNet.on(\"Notify\", function(message)\nend)\n```That's genuinely easy.",
  "### Types module\n\n```lua\nlocal Types = {}\n```Validation returns ok + sanitized.",
  "```lua\nreturn RateLimiter\n```Key = player.UserId .. \":\" .. remoteName. Cleanup on PlayerRemoving.",
].join("\n\n");
const repairedReasoning = normalizeReasoningText(networkingReasoning);
const reasoningNodes = elements(parseMarkdown({ ...request, text: networkingReasoning, reasoning: true }).tree);
assert.equal(reasoningNodes.filter((node) => node.tagName === "pre").length, 5);
for (const paragraph of ["Actually, let me design a clean system.", "Hmm but defining on both sides must match.", "That's genuinely easy.", "Validation returns ok + sanitized.", "Key = player.UserId .. \":\" .. remoteName. Cleanup on PlayerRemoving."]) {
  assert(reasoningNodes.some((node) => node.tagName === "p" && textContent(node) === paragraph), `${paragraph} must remain prose`);
}
assert(reasoningNodes.some((node) => node.tagName === "ol"));
assert(reasoningNodes.some((node) => node.tagName === "strong" && textContent(node) === "Client usage:"));
assert(reasoningNodes.some((node) => node.tagName === "h3" && textContent(node) === "Types module"));
assert(!reasoningNodes.some((node) => node.tagName === "code" && /Actually|Hmm but|Client usage:|genuinely easy|Validation returns/.test(textContent(node))));
assert.equal(normalizeReasoningText(repairedReasoning), repairedReasoning, "fence repairs must be idempotent");
assert.equal(elements(parseMarkdown({ ...request, text: networkingReasoning }).tree).filter((node) => node.tagName === "pre").length, 1, "repairs apply only to reasoning");
console.log("  ok - glued and orphan reasoning fences preserve separate code, prose, headings, and lists");

const validReasoning = [
  "```lua\nprint('Script)2.Test')\n```\n\nThen continue reasoning.",
  "```lua\nreturn {}\n```\nA paragraph without a blank line.",
  "```lua title=\"Net module\"\nlocal label = '**First****Second**'\n```\n\nNext paragraph.",
  "````markdown\n```lua\nprint('Script)2.Test')\n```\n````\n\nNext paragraph.",
  "~~~~markdown\n~~~lua\nprint('Script)2.Test')\n~~~\n~~~~\n\nNext paragraph.",
  "> ```lua\n> print('Script)2.Test')\n> ```\n\nNext paragraph.",
  "- Example:\n\n    ```lua\n    print('Script)2.Test')\n    ```\n\nNext paragraph.",
  "Use `Net.on()` and `` `literal` `` alongside ```inline code```.",
  "```Actually, an inline code span``` followed by prose.",
  "```lua\nlocal fence = '```'\nlocal label = '**First****Second**'\n``",
];
for (const text of validReasoning) {
  assert.equal(normalizeReasoningText(text), text, "valid fences, inline code, and unfinished code must keep their text");
}
console.log("  ok - valid, nested, longer, and unfinished code fences retain their contents and paragraph boundaries");

const streamingFence = new MarkdownBlockCache();
const unfinishedCode = "Planning.\n\n```lua\nreturn {}\n";
let streamedBlocks: RootContent[] = [];
for (const [revision, tail] of ["`", "``", "```", "```**Client usage:**"].entries()) {
  const reply = streamingFence.update({ ...request, revision, text: unfinishedCode + tail, reasoning: true });
  streamedBlocks = reply.blocks.map((block, index) => block ?? streamedBlocks[index]!);
}
const streamedNodes = elements({ type: "root", children: streamedBlocks });
assert.equal(streamedNodes.filter((node) => node.tagName === "pre").length, 1);
assert.equal(textContent(streamedNodes.find((node) => node.tagName === "pre")!), "return {}\n");
assert(streamedNodes.some((node) => node.tagName === "strong" && textContent(node) === "Client usage:"));
console.log("  ok - streamed closing backticks move the following heading out of the code block");

const cache = new MarkdownBlockCache();
const first = cache.update({ ...request, text: "Settled paragraph.\n\nNew" });
assert(first.blocks[0]);
const next = cache.update({ ...request, revision: 2, text: "Settled paragraph.\n\nNew words." });
assert.equal(next.blocks[0], null);
assert(next.blocks.at(-1), "the growing tail must be replaced");
const refs = new MarkdownBlockCache();
refs.update({ ...request, text: "[Reference][ref]\n\nTail" });
assert(refs.update({ ...request, revision: 2, text: "[Reference][ref]\n\nTail\n\n[ref]: https://example.com" }).blocks[0], "late definitions must update an earlier block");
console.log("  ok - settled blocks reuse their DOM and late reference definitions still update correctly");

const long = Array.from({ length: 200 }, (_, i) => `Reasoning paragraph ${i}: ${"already considered words ".repeat(20)}.`).join("\n\n");
const longCache = new MarkdownBlockCache();
longCache.update({ ...request, text: long, reasoning: true, fadeFrom: long.length });
const update = longCache.update({ ...request, revision: 2, text: `${long}\n\nOnly this tail changes.`, reasoning: true, fadeFrom: long.length });
assert.equal(update.blocks.filter((node) => node !== null).length, 2, "only a separator and the new paragraph cross the worker boundary");
console.log("  ok - a 100 KB reasoning trace updates only its new paragraph");
