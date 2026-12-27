import { useEffect, useRef, useState } from "react";
import type { RootContent } from "hast";
import type { MarkdownParseRequest, MarkdownParseResult } from "./markdownPipeline";

type Reply = MarkdownParseResult | { id: number; revision: number; error: true };
let worker: Worker | null = null;
let unavailable = false;
let nextId = 0;
let processing = false;
const pending = new Map<number, MarkdownParseRequest>();
const listeners = new Map<number, (reply: Reply) => void>();
function pump() {
  if (processing || !worker) return;
  const next = pending.values().next().value;
  if (!next) return;
  pending.delete(next.id);
  processing = true;
  worker.postMessage(next);
}
function getWorker(): Worker | null {
  if (worker || unavailable) return worker;
  try {
    worker = new Worker(new URL("./markdown.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (event: MessageEvent<Reply>) => {
      processing = false;
      listeners.get(event.data.id)?.(event.data);
      pump();
    };
    worker.onerror = (event) => {
      console.warn("Markdown worker unavailable:", event.message);
      unavailable = true; worker?.terminate(); worker = null; processing = false;
      for (const [id, listener] of listeners) listener({ id, revision: -1, error: true });
      pending.clear();
    };
  } catch (error) { console.warn("Markdown worker could not start:", error); unavailable = true; }
  return worker;
}

/** One worker for the window, with at most one queued update per document. */
export function useParsedMarkdown(request: Omit<MarkdownParseRequest, "id" | "revision">) {
  const [id] = useState(() => ++nextId);
  const revision = useRef(0);
  const parsedLength = useRef<number | undefined>(undefined);
  const [blocks, setBlocks] = useState<RootContent[] | null>(null);
  const [fallback, setFallback] = useState(unavailable);
  const { text, reasoning, fadeFrom, references } = request;
  useEffect(() => {
    if (fallback) return;
    const parser = getWorker();
    if (!parser) { setFallback(true); return; }
    listeners.set(id, (reply) => {
      if ("error" in reply) { setFallback(true); return; }
      parsedLength.current = reply.textLength;
      // Deltas are relative to the previous reply, even if React batches two updates.
      setBlocks((previous) => reply.blocks.map((node, index) => node ?? previous![index]!));
    });
    return () => {
      listeners.delete(id);
      pending.delete(id);
      parser.postMessage({ release: id });
    };
  }, [fallback, id]);
  useEffect(() => {
    const request = { id, revision: ++revision.current, text, reasoning, references, fadeFrom };
    if (fallback) {
      // Only load the parser on the UI thread when the worker cannot render.
      let active = true;
      void import("./markdownPipeline").then(({ parseMarkdown }) => {
        if (active) setBlocks(parseMarkdown(request).tree.children);
      }).catch((error) => {
        if (!active) return;
        console.warn("Markdown unavailable; displaying plain text:", error);
        setBlocks(null);
      });
      return () => { active = false; };
    }
    if (unavailable) return;
    if (fadeFrom !== undefined) {
      request.fadeFrom = parsedLength.current ?? (fadeFrom >= text.length ? Number.MAX_SAFE_INTEGER : fadeFrom);
    }
    pending.set(id, request);
    pump();
  }, [id, text, reasoning, fadeFrom, references, fallback]);
  return { blocks, plainText: fallback && !blocks };
}
