import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const MAX_BYTES = 2 * 1024 * 1024;
const KEEP = 3;

/**
 * Mirror everything the host writes to stderr into `<dataDir>/logs/host.log`,
 * rotating at 2 MB and keeping three old files. Release builds otherwise keep
 * no record, because the desktop shell only forwards stderr to a dev console.
 *
 * The log carries the same metadata-only diagnostics as stderr: no prompts,
 * source code or credentials are written to stderr by the host.
 */
export function installHostLog(dataDir: string): string | null {
  const dir = join(dataDir, "logs");
  const file = join(dir, "host.log");
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return null;
  }
  let written = 0;
  try { written = statSync(file).size; } catch { /* new file */ }

  const rotate = () => {
    try {
      rmSync(`${file}.${KEEP}`, { force: true });
      for (let index = KEEP - 1; index >= 1; index--) {
        try { renameSync(`${file}.${index}`, `${file}.${index + 1}`); } catch { /* missing */ }
      }
      renameSync(file, `${file}.1`);
    } catch { /* keep appending to the current file */ }
    written = 0;
  };

  const append = (text: string) => {
    try {
      if (written + text.length > MAX_BYTES) rotate();
      appendFileSync(file, text);
      written += Buffer.byteLength(text);
    } catch { /* logging must never break the host */ }
  };

  const original = process.stderr.write.bind(process.stderr);
  let lineStart = true;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    // Timestamp each line once, even when a line arrives in pieces.
    let stamped = "";
    for (const piece of text.split(/(?<=\n)/)) {
      if (lineStart && piece.length > 0) stamped += `${new Date().toISOString()} `;
      stamped += piece;
      lineStart = piece.endsWith("\n");
    }
    append(stamped);
    return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;

  append(`${new Date().toISOString()} [host] started pid=${process.pid} node=${process.version}\n`);
  lineStart = true;
  return file;
}

export interface LogTail {
  text: string;
  /** Bytes of the file older than the returned tail, so the reader knows it is partial. */
  truncatedBytes: number;
}

/**
 * The end of a log file, for the exported debug bundle. Reads at most the
 * tail asked for, cut to a whole line. Never throws: a missing or unreadable
 * log is an empty tail, not a failed export.
 */
export function readLogTail(file: string, maxBytes: number): LogTail {
  try {
    const size = statSync(file).size;
    if (size <= 0) return { text: "", truncatedBytes: 0 };
    const start = Math.max(0, size - maxBytes);
    const whole = readFileSync(file);
    let tail = whole.subarray(start).toString("utf8");
    // The first line is usually cut mid-way; drop it unless it is the file's start.
    if (start > 0) {
      const newline = tail.indexOf("\n");
      tail = newline >= 0 ? tail.slice(newline + 1) : "";
    }
    return { text: tail, truncatedBytes: start };
  } catch {
    return { text: "", truncatedBytes: 0 };
  }
}
