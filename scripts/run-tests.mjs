#!/usr/bin/env node
// Runs every test suite listed in package.json's "test:*" groups and reports each
// one, instead of chaining them with && and stopping at the first failure.
//
//   npm test                 run every suite
//   npm test -- agent bridge run suites whose group name contains one of the words
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const scripts = pkg.scripts ?? {};

// The groups `npm test` covers. Live, packaged and Luau suites need external tools
// or a network and stay opt-in.
const GROUPS = [
  "test:cloud",
  "test:devforum", "test:roblox-docs", "test:approvals", "test:questions", "test:evidence", "test:craft-hints", "test:modules", "test:images", "test:studio-mcp", "test:attachments", "test:plan", "test:self-testing", "test:skills", "test:claude-code", "test:antigravity", "test:assets", "test:validation", "test:tool-drafts", "test:agent", "test:providers",
  "test:model-selector", "test:provider-bootstrap", "test:title", "test:bridge", "test:studio-places", "test:protocol", "test:rewind", "test:profiling",
  "test:references", "test:commands", "test:turn-reducer", "test:diff", "test:performance", "test:tool-values",
  "test:ui-tree", "test:host-frames", "test:layout", "test:windows", "test:sidebar", "test:ascii-field", "test:usage", "test:connection", "test:voice", "test:updates",
];

/** Expand a script into its individual commands, following `npm run x` references. */
function expand(name, seen = new Set()) {
  if (seen.has(name)) return [];
  seen.add(name);
  const body = scripts[name];
  if (!body) return [];
  return body.split("&&").map(part => part.trim()).filter(Boolean).flatMap(part => {
    const ref = /^npm run ([\w:-]+)$/.exec(part);
    return ref ? expand(ref[1], seen) : [{group: name, command: part}];
  });
}

const filters = process.argv.slice(2).map(arg => arg.toLowerCase());
const suites = [];
const seenCommands = new Set();
for (const group of GROUPS) {
  if (filters.length && !filters.some(word => group.toLowerCase().includes(word))) continue;
  for (const suite of expand(group)) {
    if (seenCommands.has(suite.command)) continue;
    seenCommands.add(suite.command);
    suites.push(suite);
  }
}

function run(command) {
  return new Promise(resolveRun => {
    const started = Date.now();
    const child = spawn(command, {cwd: root, shell: true, env: {...process.env, FORCE_COLOR: "0"}});
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.on("close", code => resolveRun({code: code ?? 1, output, ms: Date.now() - started}));
  });
}

const results = [];
for (const suite of suites) {
  const label = suite.command.replace(/^cross-env NODE_OPTIONS=\S+ /, "").replace(/^tsx (--tsconfig \S+ )?/, "");
  const tty = process.stdout.isTTY;
  if (tty) process.stdout.write(`… ${label}`);
  const result = await run(suite.command);
  results.push({...suite, label, ...result});
  process.stdout.write(`${tty ? "\r" : ""}${result.code === 0 ? "✓" : "✗"} ${label} (${(result.ms / 1000).toFixed(1)} s)\n`);
}

const failed = results.filter(result => result.code !== 0);
for (const result of failed) {
  const tail = result.output.trim().split(/\r?\n/).slice(-25).join("\n");
  console.log(`\n── ${result.label} (${result.group}) ──\n${tail}`);
}
console.log(`\n${results.length - failed.length} passed, ${failed.length} failed, ${results.length} suites.`);
process.exit(failed.length ? 1 : 0);
