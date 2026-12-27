import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { appendFile, open, readFile, rename, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Message } from "../agent/types.js";
import type { SearchableEvent } from "./threadSearch.js";

const key = (id: string) => createHash("sha256").update(id).digest("hex");

/** Small global index, independently persisted threads, append-only operation
 * checkpoints, and immutable retrievable context. Legacy storage is retained. */
export class ThreadStorage {
  readonly indexPath: string;
  private readonly threadDir: string;
  private readonly contextDir: string;
  private readonly blobDir: string;
  private readonly journalHeads = new Map<string, string[]>();
  private readonly journalEpochs = new Map<string, string | null>();
  private readonly journalSizes = new Map<string, number>();
  private readonly pendingContexts = new Map<string, string>();
  private writes: Promise<void> = Promise.resolve();

  constructor(dir: string) {
    this.indexPath = join(dir, "wright-index.json");
    this.threadDir = join(dir, "threads"); this.contextDir = join(dir, "context");
    this.blobDir = join(dir, "blobs");
    mkdirSync(this.threadDir, {recursive: true}); mkdirSync(this.contextDir, {recursive: true});
    mkdirSync(this.blobDir, {recursive: true});
  }
  private encode(value: unknown, journalEpoch?: string): {content: string; blobs: Map<string, string>} {
    const blobs = new Map<string, string>();
    const references: Record<string, string> = {};
    const walk = (item: unknown, path: string): unknown => {
      if (typeof item === "string" && item.length >= 16_000) {
        const ref = key(item); blobs.set(ref, item); references[path] = ref; return null;
      }
      if (Array.isArray(item)) return item.map((child, index) => walk(child, path + "/" + index));
      if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([name, child]) => [name, walk(child, path + "/" + name.replaceAll("~", "~0").replaceAll("/", "~1"))]));
      return item;
    };
    const payload = walk(value, "");
    const content = JSON.stringify({wrightEncoding: 1, payload, references, ...(journalEpoch ? {journalEpoch} : {})});
    return {content, blobs};
  }
  private decode<T>(content: string): T {
    const loaded = new Map<string, string>();
    const envelope = JSON.parse(content);
    if (envelope.wrightEncoding !== 1) return envelope as T; // Legacy plain snapshots/journals.
    const walk = (item: unknown, path: string): unknown => {
      const ref = envelope.references[path];
      if (ref === undefined) {
        if (Array.isArray(item)) return item.map((child, index) => walk(child, path + "/" + index));
        if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([name, child]) => [name, walk(child, path + "/" + name.replaceAll("~", "~0").replaceAll("/", "~1"))]));
        return item;
      }
      if (!/^[a-f0-9]{64}$/.test(ref)) throw new Error("Invalid saved-source reference.");
      let value = loaded.get(ref);
      if (value === undefined) {
        value = readFileSync(join(this.blobDir, ref + ".txt"), "utf8");
        if (key(value) !== ref) throw new Error("Saved-source checksum mismatch. Original files were preserved.");
        loaded.set(ref, value);
      }
      return value;
    };
    return walk(envelope.payload, "") as T;
  }
  private async writeBlobs(blobs: Map<string, string>): Promise<void> {
    for (const [ref, content] of blobs) {
      const path = join(this.blobDir, ref + ".txt");
      if (!existsSync(path)) await this.atomic(path, content);
    }
  }
  private threadPath(id: string) { return join(this.threadDir, key(id) + ".json"); }
  private journalPath(id: string) { return join(this.threadDir, key(id) + ".journal.jsonl"); }
  hasThreadSnapshot(id: string): boolean { return existsSync(this.threadPath(id)); }
  private snapshotEpoch(content: string): string | null {
    const envelope = JSON.parse(content);
    if (envelope.wrightEncoding !== 1 || envelope.journalEpoch === undefined) return null;
    if (typeof envelope.journalEpoch !== "string" || !/^[a-f0-9-]{36}$/.test(envelope.journalEpoch)) throw new Error("Invalid snapshot journal generation.");
    return envelope.journalEpoch;
  }
  readIndex<T>(): T | undefined {
    return existsSync(this.indexPath) ? JSON.parse(readFileSync(this.indexPath, "utf8")) as T : undefined;
  }
  readThread<T extends {messages: Message[]}>(id: string): T | undefined {
    const path = this.threadPath(id);
    const snapshot = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    let thread = snapshot ? this.decode<T>(snapshot) : undefined;
    const epoch = snapshot ? this.snapshotEpoch(snapshot) : null;
    const journal = this.journalPath(id);
    if (thread && existsSync(journal)) {
      const entries = readFileSync(journal, "utf8").split("\n");
      for (let index = 0; index < entries.length; index++) {
        const line = entries[index]!;
        if (!line) continue;
        try {
          const record = this.decode<{epoch?: string; base: number; messages: Message[]; historyProviderId?: string | null}>(line);
          // A crash after publishing a snapshot can leave its old journal on
          // disk. Only records belonging to that snapshot may change it.
          if (epoch !== null && record.epoch !== epoch) continue;
          if (!Number.isInteger(record.base) || record.base < 0 || record.base > thread.messages.length || !Array.isArray(record.messages)) throw new Error("Invalid checkpoint record.");
          thread.messages = [...thread.messages.slice(0, record.base), ...record.messages];
          if (record.historyProviderId !== undefined) Object.assign(thread, {historyProviderId: record.historyProviderId});
        } catch (error) {
          // Only an interrupted final append is recoverable. Mid-file corruption
          // must be reported instead of silently fabricating an empty history.
          if (!(error instanceof SyntaxError) || index !== entries.length - 1) throw new Error(`Corrupt checkpoint journal for chat ${id}. Original files were preserved.`);
        }
      }
    }
    return thread;
  }
  /**
   * Read only the visible user/assistant text events of a persisted thread
   * for search, skipping provider messages, tool results, and image blobs.
   */
  readThreadTextEvents(id: string): SearchableEvent[] {
    const path = this.threadPath(id);
    if (!existsSync(path)) return [];
    let envelope: Record<string, unknown>;
    try {
      envelope = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {
      return [];
    }
    const encoded = envelope.wrightEncoding === 1;
    const payload = (encoded ? envelope.payload : envelope) as { events?: unknown } | undefined;
    const references = encoded && envelope.references && typeof envelope.references === "object"
      ? envelope.references as Record<string, unknown>
      : undefined;
    const events = payload?.events;
    if (!Array.isArray(events)) return [];

    const readString = (value: unknown, refPath: string): string | null => {
      if (typeof value === "string") return value;
      const ref = references?.[refPath];
      if (typeof ref !== "string" || !/^[a-f0-9]{64}$/.test(ref)) return null;
      try {
        const blob = readFileSync(join(this.blobDir, ref + ".txt"), "utf8");
        return key(blob) === ref ? blob : null;
      } catch {
        return null;
      }
    };

    const out: SearchableEvent[] = [];
    for (let index = 0; index < events.length; index++) {
      const record = events[index] as Record<string, unknown> | null | undefined;
      if (!record || typeof record !== "object") continue;
      if (record.kind === "user") {
        const text = readString(record.text, `/events/${index}/text`);
        if (text && typeof record.runId === "string") {
          out.push({
            kind: "user",
            runId: record.runId,
            text,
            ...(typeof record.timestamp === "number" ? { timestamp: record.timestamp } : {}),
            ...(typeof record.origin === "string" ? { origin: record.origin } : {}),
          });
        }
        continue;
      }
      if (record.kind !== "agent" || !record.event || typeof record.event !== "object") continue;
      const ev = record.event as Record<string, unknown>;
      if (ev.type === "assistant_delta") {
        const text = readString(ev.text, `/events/${index}/event/text`);
        if (text && typeof ev.runId === "string" && typeof ev.turn === "number" && typeof ev.attemptId === "string") {
          out.push({
            kind: "assistant_delta",
            runId: ev.runId,
            turn: ev.turn,
            attemptId: ev.attemptId,
            text,
            ...(typeof ev.timestamp === "number" ? { timestamp: ev.timestamp } : {}),
          });
        }
      } else if (ev.type === "final") {
        const text = readString(ev.text, `/events/${index}/event/text`);
        if (text && typeof ev.runId === "string" && typeof ev.turn === "number") {
          out.push({
            kind: "final",
            runId: ev.runId,
            turn: ev.turn,
            text,
            ...(typeof ev.timestamp === "number" ? { timestamp: ev.timestamp } : {}),
          });
        }
      } else if (ev.type === "model_attempt_discarded") {
        if (typeof ev.runId === "string" && typeof ev.attemptId === "string") {
          out.push({ kind: "discard", runId: ev.runId, attemptId: ev.attemptId });
        }
      } else if (ev.type === "tool_start" || ev.type === "tool_end" || ev.type === "reasoning_delta") {
        out.push({ kind: "break" });
      }
    }
    return out;
  }
  private enqueue(task: () => Promise<void>): Promise<void> {
    const pending = this.writes.catch(() => {}).then(task);
    this.writes = pending;
    return pending;
  }
  private async atomic(path: string, content: string | Buffer) {
    const temporary = path + ".tmp";
    await writeFile(temporary, content, "utf8");
    const file = await open(temporary, "r+"); try { await file.sync(); } finally { await file.close(); }
    await rename(temporary, path);
  }
  writeThread(id: string, value: unknown): Promise<void> {
    const epoch = randomUUID();
    const {content, blobs} = this.encode(value, epoch);
    return this.enqueue(async () => {
      await this.writeBlobs(blobs);
      await this.atomic(this.threadPath(id), content);
      this.journalEpochs.set(id, epoch);
      this.journalHeads.delete(id);
      this.journalSizes.delete(id);
      await writeFile(this.journalPath(id), "", "utf8");
      this.journalSizes.set(id, 0);
    });
  }
  writeIndex(value: unknown): Promise<void> {
    const content = JSON.stringify(value);
    return this.enqueue(() => this.atomic(this.indexPath, content));
  }
  checkpoint(id: string, messages: Message[], historyProviderId?: string | null): Promise<void> {
    // Capture values at admission, including mutations to existing message
    // objects. Delta bases are chosen inside the serialized write queue and
    // advanced only after the preceding append is durable.
    const head = messages.map(message => JSON.stringify(message));
    const fingerprints = head.map(key);
    return this.enqueue(async () => {
      if (!this.hasThreadSnapshot(id)) throw new Error(`Cannot checkpoint chat ${id} before its initial snapshot is saved.`);
      const path = this.journalPath(id);
      const priorSize = await this.prepareJournalAppend(id);
      let epoch = this.journalEpochs.get(id);
      if (epoch === undefined) {
        epoch = this.snapshotEpoch(await readFile(this.threadPath(id), "utf8"));
        this.journalEpochs.set(id, epoch);
      }
      const previous = this.journalHeads.get(id) ?? [];
      let base = 0;
      while (base < previous.length && base < head.length && previous[base] === fingerprints[base]) base++;
      const {content, blobs} = this.encode({epoch: epoch ?? undefined, base,
        messages: head.slice(base).map(message => JSON.parse(message)), historyProviderId});
      await this.writeBlobs(blobs);
      await appendFile(path, content + "\n", "utf8");
      const file = await open(path, "r+"); try { await file.sync(); } finally { await file.close(); }
      // Retain digests rather than a second permanent copy of every source
      // string in every hydrated chat.
      this.journalHeads.set(id, fingerprints);
      this.journalSizes.set(id, priorSize + Buffer.byteLength(content + "\n"));
    }).catch((error) => {this.journalSizes.delete(id); throw error;});
  }
  private async prepareJournalAppend(id: string): Promise<number> {
    const path = this.journalPath(id);
    const size = await stat(path).then(value => value.size).catch(error => {
      if (error.code === "ENOENT") return 0;
      throw error;
    });
    if (this.journalSizes.get(id) === size) return size;
    // Validate existing data before adding anything. Mid-file corruption stays
    // an error; only the recoverable final fragment may be repaired.
    this.readThread(id);
    if (size === 0) return 0;
    const content = await readFile(path);
    if (content.at(-1) === 10) return size;
    const boundary = content.lastIndexOf(10) + 1;
    const tail = content.subarray(boundary);
    try {JSON.parse(tail.toString("utf8"));}
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Preserve the interrupted fragment before truncating it, so recovery
      // never destroys the only copy of the original bytes.
      await this.atomic(path + ".torn-" + randomUUID(), tail);
      const file = await open(path, "r+");
      try {await file.truncate(boundary); await file.sync();} finally {await file.close();}
      return boundary;
    }
    // The final append may have finished its JSON but lost the delimiter.
    await appendFile(path, "\n", "utf8");
    const file = await open(path, "r+"); try {await file.sync();} finally {await file.close();}
    return size + 1;
  }
  archive(scope: string, messages: Message[]): string {
    const content = JSON.stringify(messages);
    const ref = key(scope + "\n" + content);
    if (!this.pendingContexts.has(ref)) this.pendingContexts.set(ref, content);
    return ref;
  }
  async flushContexts(): Promise<void> {
    const contexts = [...this.pendingContexts];
    await this.enqueue(async () => {
      for (const [ref, content] of contexts) {
        const path = join(this.contextDir, ref + ".json");
        if (!existsSync(path)) {
          const encoded = this.encode(JSON.parse(content));
          await this.writeBlobs(encoded.blobs);
          await this.atomic(path, encoded.content);
        }
        this.pendingContexts.delete(ref);
      }
    });
  }
  async readContext(scope: string, ref: string): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(ref)) throw new Error("Invalid context reference.");
    const content = this.pendingContexts.get(ref) ?? JSON.stringify(this.decode<Message[]>(await readFile(join(this.contextDir, ref + ".json"), "utf8")));
    if (key(scope + "\n" + content) !== ref) throw new Error("Context reference belongs to a different chat.");
    return content;
  }
  async flush(): Promise<void> { await this.writes; }
}
