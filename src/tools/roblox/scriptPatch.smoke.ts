import { strict as assert } from "node:assert";
import { planPatches, replaceLines, sameSource } from "./scriptPatch.js";

const source = [
  "local Shop = {}",
  "",
  "function Shop.buy(player, item)",
  "    local price = item.Price   ",
  "    if player.Coins < price then",
  "        return false",
  "    end",
  "    return true",
  "end",
  "",
  "return Shop",
].join("\n");

// Exact text still wins.
const exact = planPatches(source, [{ old: "return false", new: "return false, \"poor\"" }]);
assert.ok(exact.ok && exact.rules[0] === "exact" && exact.source.includes('return false, "poor"'));

// Trailing whitespace in the file (or in old) no longer blocks a match.
const trailing = planPatches(source, [{ old: "    local price = item.Price\n    if player.Coins < price then", new: "    local price = item.Price * 2\n    if player.Coins < price then" }]);
assert.ok(trailing.ok && trailing.rules[0] === "trailing_whitespace" && trailing.source.includes("item.Price * 2"));

// Wrong indentation in old matches, and new is re-indented to the file.
const indented = planPatches(source, [{ old: "if player.Coins < price then\n    return false\nend", new: "if player.Coins < price then\n    warn(\"too poor\")\n    return false\nend" }]);
assert.ok(indented.ok && indented.rules[0] === "indentation");
assert.ok(indented.ok && indented.source.includes("\n        warn(\"too poor\")\n"), indented.ok ? indented.source : "");

// A looser rule never picks one of several matches.
const twice = "a = 1\n  b = 2\na = 1\n    b = 2\n";
const ambiguous = planPatches(twice, [{ old: "a = 1\nb = 2", new: "x" }]);
assert.ok(!ambiguous.ok && ambiguous.reason === "ambiguous");
assert.ok(!planPatches(source, [{ old: "nothing like this", new: "x" }]).ok);

// CRLF files keep CRLF; CRLF in old matches an LF file.
const crlf = planPatches(source.replace(/\n/g, "\r\n"), [{ old: "return true", new: "return 1" }]);
assert.ok(crlf.ok && crlf.source.includes("return 1\r\nend") && !/[^\r]\n/.test(crlf.source));
assert.ok(planPatches(source, [{ old: "    return true\r\nend", new: "    return 1\nend" }]).ok);

// Line-range edits.
const ranged = replaceLines(source, 5, 7, "    if player.Coins < price then return false end");
assert.ok(ranged.ok && ranged.source.split("\n").length === 9 && ranged.source.split("\n")[4]!.includes("return false end"));
const inserted = replaceLines(source, 1, 0, "--!strict");
assert.ok(inserted.ok && inserted.source.startsWith("--!strict\nlocal Shop"));
assert.ok(!replaceLines(source, 20, 21, "x").ok);

assert.ok(sameSource("a\r\nb\r\n", "a\nb"));
assert.ok(!sameSource("a\nb", "a\nc"));
console.log("Script patching: exact, whitespace- and indentation-tolerant unique matches, CRLF and line ranges passed.");
