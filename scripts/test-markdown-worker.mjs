import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { Worker } from "node:worker_threads";

const assets = new URL("../app/dist/assets/", import.meta.url);
const file = (await readdir(assets)).find((name) => /^markdown\.worker-.*\.js$/.test(name));
assert(file, "Build the app before testing its production Markdown worker.");
const worker = new Worker(`
  const { parentPort, workerData } = require('node:worker_threads');
  globalThis.self = { postMessage: value => parentPort.postMessage(value) };
  import(workerData).then(() => {
    parentPort.on('message', data => self.onmessage({ data }));
    parentPort.postMessage({ ready: true });
  });
`, { eval: true, workerData: new URL(file, assets).href });
const reply = () => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("Markdown worker did not respond.")), 5000);
  worker.once("message", (message) => { clearTimeout(timer); resolve(message); });
  worker.once("error", reject);
});
try {
  assert((await reply()).ready);
  const text = "# Reasoning\n\n" + "Settled paragraph with **formatting** and $x^2$.\n\n".repeat(200);
  const initial = reply();
  worker.postMessage({ id: 1, revision: 1, text, reasoning: true, fadeFrom: text.length });
  const first = await initial;
  assert(!first.error);
  assert(first.blocks.length > 200);
  assert(JSON.stringify(first.blocks).includes("katex"));
  const update = reply();
  worker.postMessage({ id: 1, revision: 2, text: text + "New words", reasoning: true, fadeFrom: text.length });
  const second = await update;
  assert(!second.error);
  assert(second.blocks.filter((node) => node !== null).length <= 2);
  const final = reply();
  worker.postMessage({ id: 1, revision: 3, text: text + "New words", reasoning: true });
  const settled = await final;
  assert.equal(settled.blocks[0], null, "the final render can reuse earlier blocks");
  assert(!JSON.stringify(settled.blocks).includes("stream-word"), "finished text no longer animates");
  const saved = reply();
  worker.postMessage({ id: 1, revision: 4, text: "# Reasoning\n\nA saved reply." });
  const history = await saved;
  assert.equal(history.blocks[0]?.tagName, "h1", "a saved reply is independent of the finished stream");
  assert(history.blocks.every(Boolean), "history must not require a previous snapshot");
  console.log("  ok - the shipped worker runs without DOM globals, preserves math, and transfers only changed blocks");
} finally { await worker.terminate(); }
