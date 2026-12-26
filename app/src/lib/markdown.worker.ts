import { MarkdownBlockCache, parseMarkdown, type MarkdownParseRequest } from "./markdownPipeline";

const caches = new Map<number, MarkdownBlockCache>();
self.onmessage = (event: MessageEvent<MarkdownParseRequest | { release: number }>) => {
  if ("release" in event.data) { caches.delete(event.data.release); return; }
  const request = event.data;
  const { id, revision, fadeFrom } = request;
  try {
    // Only streams need signatures. A saved reply is usually parsed just once.
    let cache = caches.get(id);
    if (!cache && fadeFrom === undefined) {
      const { tree, textLength } = parseMarkdown(request);
      self.postMessage({ id, revision, blocks: tree.children, textLength });
      return;
    }
    if (!cache) { cache = new MarkdownBlockCache(); caches.set(id, cache); }
    if (fadeFrom === undefined) caches.delete(id);
    self.postMessage(cache.update(request));
  } catch (error) {
    console.warn("Markdown parsing failed:", error);
    self.postMessage({ id, revision, error: true });
  }
};
