import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Message } from "../agent/types.js";
import { ThreadStorage } from "./threadStorage.js";

const tests: Array<[string, (dir: string) => Promise<void>]> = [];
const test = (name: string, run: (dir: string) => Promise<void>) => tests.push([name, run]);
const chat = "fixture-chat";
const stem = createHash("sha256").update(chat).digest("hex");
const journal = (dir: string) => join(dir, "threads", stem + ".journal.jsonl");
const snapshot = (dir: string) => join(dir, "threads", stem + ".json");
const user = (content: string): Message => ({role: "user", content});
type SavedThread = {messages: Message[]; historyProviderId?: string; events?: unknown[]};

test("a new snapshot cannot be overwritten by an obsolete journal after a crash", async dir => {
  const storage = new ThreadStorage(dir);
  await storage.writeThread(chat, {messages: [user("Original")]});
  await storage.checkpoint(chat, [user("Original"), user("Old history")]);
  const obsoleteJournal = await readFile(journal(dir), "utf8");
  const latest = [user("New corrected history")];
  await storage.writeThread(chat, {messages: latest});
  // Disk state after the snapshot rename succeeds but journal cleanup is lost.
  await writeFile(journal(dir), obsoleteJournal);
  const restarted = new ThreadStorage(dir);
  assert.deepEqual(restarted.readThread<SavedThread>(chat)?.messages, latest);
  await restarted.checkpoint(chat, [...latest, user("Confirmed next step")]);
  assert.deepEqual(new ThreadStorage(dir).readThread<SavedThread>(chat)?.messages, [...latest, user("Confirmed next step")]);
});

test("a torn append can be recovered and followed by another checkpoint", async dir => {
  const storage = new ThreadStorage(dir);
  const initial = [user("Start")];
  await storage.writeThread(chat, {messages: initial});
  const confirmed = [...initial, user("Confirmed operation")];
  await storage.checkpoint(chat, confirmed);
  await appendFile(journal(dir), '{"base":');
  const restarted = new ThreadStorage(dir);
  assert.deepEqual(restarted.readThread<SavedThread>(chat)?.messages, confirmed);
  const next = [...confirmed, user("Continue")];
  await restarted.checkpoint(chat, next);
  assert.deepEqual(new ThreadStorage(dir).readThread<SavedThread>(chat)?.messages, next);
  const preserved = (await readdir(join(dir, "threads"))).find(name => name.includes(".torn-"));
  assert(preserved, "Interrupted bytes must be preserved before repairing the journal");
  assert.equal(await readFile(join(dir, "threads", preserved), "utf8"), '{"base":');
});

test("a complete final record without a newline stays intact when resuming", async dir => {
  const storage = new ThreadStorage(dir);
  await storage.writeThread(chat, {messages: [user("Start")]});
  const first = [user("Start"), user("First")];
  await storage.checkpoint(chat, first);
  const contents = await readFile(journal(dir), "utf8");
  await writeFile(journal(dir), contents.trimEnd());
  const restarted = new ThreadStorage(dir);
  assert.deepEqual(restarted.readThread<SavedThread>(chat)?.messages, first);
  const next = [...first, user("Second")];
  await restarted.checkpoint(chat, next);
  assert.deepEqual(new ThreadStorage(dir).readThread<SavedThread>(chat)?.messages, next);
});

test("torn UTF-8 bytes are preserved exactly when repairing a journal", async dir => {
  const storage = new ThreadStorage(dir);
  const initial = [user("Confirmed 😀")];
  await storage.writeThread(chat, {messages: initial});
  await storage.checkpoint(chat, initial);
  const fragment = Buffer.concat([Buffer.from('{"unfinished":"'), Buffer.from([0xf0, 0x9f])]);
  await appendFile(journal(dir), fragment);
  const restarted = new ThreadStorage(dir);
  const next = [...initial, user("Resumed")];
  await restarted.checkpoint(chat, next);
  assert.deepEqual(new ThreadStorage(dir).readThread<SavedThread>(chat)?.messages, next);
  const backup = (await readdir(join(dir, "threads"))).find(name => name.includes(".torn-"));
  assert(backup);
  assert.deepEqual(await readFile(join(dir, "threads", backup)), fragment);
});

test("in-place history corrections are captured by subsequent checkpoints", async dir => {
  const storage = new ThreadStorage(dir);
  const messages = [user("Original")];
  await storage.writeThread(chat, {messages});
  await storage.checkpoint(chat, messages);
  messages[0]!.content = "Corrected";
  await storage.checkpoint(chat, messages);
  assert.deepEqual(new ThreadStorage(dir).readThread<SavedThread>(chat)?.messages, messages);
});

test("queued checkpoints and snapshot replacement use the correct generation", async dir => {
  const storage = new ThreadStorage(dir);
  await storage.writeThread(chat, {messages: [user("Original")]});
  const first = [user("Original"), user("First")];
  const changed = [user("Replaced"), user("First")];
  const final = [...changed, user("Latest")];
  await Promise.all([
    storage.checkpoint(chat, first),
    storage.writeThread(chat, {messages: changed}),
    storage.checkpoint(chat, final),
  ]);
  assert.deepEqual(new ThreadStorage(dir).readThread<SavedThread>(chat)?.messages, final);
});

test("legacy snapshots and journals migrate without losing history", async dir => {
  const storage = new ThreadStorage(dir);
  const initial = [user("Legacy")];
  await writeFile(snapshot(dir), JSON.stringify({messages: initial}));
  await writeFile(journal(dir), JSON.stringify({base: 1, messages: [user("Confirmed legacy result")]}) + "\n");
  const restored = storage.readThread<SavedThread>(chat)!;
  assert.equal(restored.messages.length, 2);
  await storage.writeThread(chat, restored);
  await storage.checkpoint(chat, [...restored.messages, user("Modern")]);
  assert.equal(new ThreadStorage(dir).readThread<SavedThread>(chat)?.messages.length, 3);
});

test("mid-file corruption remains an error and the original bytes are preserved", async dir => {
  const storage = new ThreadStorage(dir);
  await storage.writeThread(chat, {messages: [user("Start")]});
  const damaged = '{"torn":\n{"base":0,"messages":[]}\n';
  await writeFile(journal(dir), damaged);
  assert.throws(() => storage.readThread(chat), /Corrupt checkpoint journal/);
  await assert.rejects(storage.checkpoint(chat, [user("New")]), /Corrupt checkpoint journal/);
  assert.equal(await readFile(journal(dir), "utf8"), damaged);
});

test("a checkpoint needs an initial snapshot before accepting durable work", async dir => {
  const storage = new ThreadStorage(dir);
  await assert.rejects(storage.checkpoint(chat, [user("New chat")]), /initial snapshot/);
  assert.equal(storage.hasThreadSnapshot(chat), false);
  await storage.writeThread(chat, {messages: [user("New chat")]});
  await storage.checkpoint(chat, [user("New chat"), user("Confirmed")]);
  assert.equal(new ThreadStorage(dir).readThread<SavedThread>(chat)?.messages.length, 2);
});

let failures = 0;
for (const [name, run] of tests) {
  const root = resolve(tmpdir());
  const dir = await mkdtemp(join(root, "wright-storage-reliability-"));
  try {await run(dir); console.log(`ok - ${name}`);}
  catch (error) {failures++; console.error(`FAIL - ${name}`, error);}
  finally {
    assert.equal(dirname(resolve(dir)), root);
    assert(resolve(dir).startsWith(join(root, "wright-storage-reliability-")));
    await rm(dir, {recursive: true, force: true});
  }
}
assert.equal(failures, 0, `${failures} storage recovery regressions`);
