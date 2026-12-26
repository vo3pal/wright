import { randomUUID } from "node:crypto";

// Each physical NDJSON line stays well below the native reader's 8 MiB limit.
const CHUNK_BYTES = 512 * 1024;
const DIRECT_FRAME_BYTES = 1024 * 1024;

export function writeHostEvent(event: unknown, write: (line: string) => void): void {
  const json = JSON.stringify(event);
  const bytes = Buffer.from(json, "utf8");
  if (bytes.length <= DIRECT_FRAME_BYTES) {
    write(`${json}\n`);
    return;
  }
  const id = randomUUID();
  const total = Math.ceil(bytes.length / CHUNK_BYTES);
  for (let index = 0; index < total; index++) {
    const payload = bytes.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES).toString("base64");
    write(`${JSON.stringify({ type: "host_chunk", id, index, total, payload })}\n`);
  }
}
