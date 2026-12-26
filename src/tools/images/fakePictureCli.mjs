// An ACP peer for the Nano Banana smoke. Run the actual installed hooks as a child
// would; no model, credentials, or network are involved.
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
assert(!args.includes("--agent") && !args.includes("--include-default-customizations=false"));
const home = args[args.indexOf("--gemini-dir") + 1];
assert.equal(JSON.parse(readFileSync(join(home, "antigravity-cli/settings.json"))).useG1Credits, false);
const hooks = JSON.parse(readFileSync(join(home, "config/hooks.json")))["wright-picture"];
const sessionId = "image-test-001";
const out = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const gate = (hookEventName, name, args = {}, error = "") => JSON.parse(execSync(hooks[hookEventName][0].hooks[0].command, {
  input: JSON.stringify({ hookEventName, toolCall: { name, args }, error }), encoding: "utf8", windowsHide: true,
}));

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
async function permission(name, expected) {
  out({ id: 999, method: "session/request_permission", params: { sessionId, toolCall: { title: `Run ${name}?` },
    options: [{ kind: "allow_once", optionId: "yes" }, { kind: "reject_once", optionId: "no" }] } });
  assert.equal(JSON.parse((await lines.next()).value).result.outcome.optionId, expected);
}
for await (const line of lines) {
  const msg = JSON.parse(line);
  let result = {};
  if (msg.method === "session/new") {
    assert.deepEqual(msg.params.mcpServers, []);
    result = { sessionId };
  } else if (msg.method === "session/prompt") {
    if (args.includes("no-artifact")) {
      out({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done: C:/outside/not-a-real-picture.png" } } } });
    } else {
      assert.equal(gate("PreToolUse", "run_command").decision, "deny");
      assert.equal(gate("PreToolUse", "invoke_subagent", { Subagents: [{ TypeName: "research" }] }).decision, "deny");
      const delegate = gate("PreToolUse", "invoke_subagent", { TypeName: "image-generator" });
      assert.equal(delegate.decision, "force_ask");
      assert.match(delegate.overwrite.Prompt, /quiet arctic outpost/);
      await permission("invoke_subagent", "yes");
      await permission("run_command", "no");
      const draw = gate("PreToolUse", "generate_image", { ImagePaths: ["not-approved.png"] });
      assert.equal(draw.decision, "force_ask");
      await permission("generate_image", "yes");
      await permission("generate_image", "no");
      assert.equal(draw.overwrite.Prompt, "A quiet arctic outpost");
      assert.equal(draw.overwrite.AspectRatio, "3:2");
      assert.equal(draw.overwrite.ImagePaths.length, 1);
      assert.equal(dirname(draw.overwrite.ImagePaths[0]), process.cwd());
      assert.equal(gate("PreToolUse", "generate_image").decision, "deny");
      gate("PostToolUse", "generate_image", {}, args.includes("quota") ? "RESOURCE_EXHAUSTED" : "");
      const brain = join(home, "antigravity-cli", "brain", sessionId);
      mkdirSync(brain, { recursive: true });
      writeFileSync(join(brain, "wright_art_123.jpg"), readFileSync(draw.overwrite.ImagePaths[0]));
    }
    result = { stopReason: "end_turn" };
  }
  out({ id: msg.id, result });
}
