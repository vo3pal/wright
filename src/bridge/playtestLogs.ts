import type { LogEntry } from "./protocol.js";

/** A repeat updates an existing row. Older plugins only supplied the count. */
export function newerLog(entry: LogEntry, known: LogEntry): boolean {
  const revision = (entry.revision ?? 0) - (known.revision ?? 0);
  return revision > 0 || (revision === 0 && (entry.count ?? 1) > (known.count ?? 1));
}

/** The play server and client number their entries independently. */
export function mergePlaytestLogs(...sources: unknown[]): LogEntry[] {
  const byKey = new Map<string, LogEntry>();
  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const value of source) {
      if (!value || typeof value !== "object") continue;
      const entry = value as LogEntry;
      if (typeof entry.sessionId !== "string" || typeof entry.sequence !== "number" ||
          typeof entry.timestamp !== "number" || typeof entry.messageType !== "string" ||
          typeof entry.message !== "string") continue;
      const key = `${entry.sessionId}:${entry.source ?? ""}:${entry.sequence}`;
      const known = byKey.get(key);
      if (!known || newerLog(entry, known)) byKey.set(key, entry);
    }
  }
  return [...byKey.values()].sort((a, b) => a.timestamp - b.timestamp || a.sequence - b.sequence);
}

export function playtestCounts(logs: readonly LogEntry[]) {
  let errors = 0, warnings = 0, distinctErrors = 0, distinctWarnings = 0;
  for (const log of logs) {
    if (log.messageType === "MessageError") { errors += log.count ?? 1; distinctErrors += 1; }
    else if (log.messageType === "MessageWarning") { warnings += log.count ?? 1; distinctWarnings += 1; }
  }
  return { errors, warnings, distinctErrors, distinctWarnings };
}

/** Stop can return the last server entries before the next log push reaches Wright. */
export function playtestSummary(pushed: LogEntry[], reply: Record<string, unknown> = {}) {
  const logs = mergePlaytestLogs(pushed, reply.logs);
  const counts = playtestCounts(logs);
  return {
    logs,
    logCount: logs.length,
    errorCount: Math.max(counts.errors, typeof reply.errorCount === "number" ? reply.errorCount : 0),
    warningCount: Math.max(counts.warnings, typeof reply.warningCount === "number" ? reply.warningCount : 0),
    distinctErrors: counts.distinctErrors,
    distinctWarnings: counts.distinctWarnings,
  };
}
