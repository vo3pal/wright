// What lets several chats share one Studio.
//
// Studio records one undo step at a time, so edits from different runs take
// turns in a first-come lane, each holding it for a single command. Reads never
// wait. The gate also remembers which run started a playtest, and which paths
// each live run has changed so an overlap can be reported instead of passing
// silently.

/** Tool operations are named `session:run:toolCall[:phase]`; both ids are UUIDs. */
const TOOL_OPERATION = /^[0-9a-f]{8}-[0-9a-f-]{27}:([0-9a-f]{8}-[0-9a-f-]{27}):/i;

/** The run an operation belongs to, or null for host and UI operations. */
export function ownerOf(operationId: string | undefined): string | null {
  return operationId ? (TOOL_OPERATION.exec(operationId)?.[1] ?? null) : null;
}

function abortError(reason: unknown): Error {
  const error = new Error(typeof reason === "string" ? reason : "Cancelled.");
  error.name = "AbortError";
  return error;
}

interface LaneWaiter {
  operationId: string;
  grant: () => void;
}

/** A first-come lane: one holder at a time, waiters served in arrival order. */
export class EditLane {
  private holder: string | null = null;
  private readonly waiters: LaneWaiter[] = [];

  /** The operation holding the lane right now. */
  get heldBy(): string | null {
    return this.holder;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  /**
   * Wait for the lane and return the function that gives it back. `onWait`
   * fires once, with the current holder, if the lane is not free at once.
   */
  acquire(operationId: string, signal?: AbortSignal, onWait?: (heldBy: string) => void): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortError(signal.reason));
    const release = () => {
      if (this.holder !== operationId) return;
      this.holder = null;
      const next = this.waiters.shift();
      if (next) {
        this.holder = next.operationId;
        next.grant();
      }
    };
    if (this.holder === null) {
      this.holder = operationId;
      return Promise.resolve(release);
    }
    onWait?.(this.holder);
    return new Promise((resolve, reject) => {
      const waiter: LaneWaiter = {
        operationId,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(release);
        },
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(abortError(signal?.reason));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }
}

export interface Touch {
  path: string;
  /** Deleting or moving an instance also affects everything inside it. */
  structural: boolean;
}

const STRUCTURAL_COMMANDS = new Set(["delete_instance", "reparent_instance"]);
/** Keys that name where something new goes, not something that was changed. */
const DESTINATION_KEYS = new Set(["parentPath", "newParentPath"]);

function collectPaths(value: unknown, into: Set<string>, depth: number): void {
  if (!value || typeof value !== "object" || depth > 4) return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 200)) collectPaths(item, into, depth + 1);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (DESTINATION_KEYS.has(key)) continue;
    if (key === "path" && typeof child === "string" && child) into.add(child);
    else if (child && typeof child === "object") collectPaths(child, into, depth + 1);
  }
}

/**
 * The instance paths a finished command changed: the ones it was pointed at,
 * plus anything Studio reports it created.
 */
export function touchesOf(command: string, params: unknown, resultData: unknown): Touch[] {
  const paths = new Set<string>();
  collectPaths(params, paths, 0);
  collectPaths(resultData, paths, 0);
  let structural = STRUCTURAL_COMMANDS.has(command);
  if (command === "batch_ops" && params && typeof params === "object") {
    const ops = (params as { ops?: unknown }).ops;
    if (Array.isArray(ops)) {
      structural = ops.some((op) => op && typeof op === "object" && STRUCTURAL_COMMANDS.has(String((op as { tool?: unknown }).tool)));
    }
  }
  return [...paths].map((path) => ({ path, structural }));
}

/** Successful Studio operations between measurements. Never retain source,
 * property values, snippet bodies, or an entire plugin response here. */
export class EditTrail {
  private entries: { index: number; project: string; operationId: string; description: string }[] = [];
  private sequence = 0;

  get cursor(): number { return this.sequence; }

  record(project: string, operationId: string, command: string, data: unknown): void {
    if (!data || typeof data !== "object" || this.entries.some((row) => row.operationId === operationId)) return;
    const result = data as Record<string, unknown>;
    if (result.skipped || result.unmodified || result.rolledBack) return;
    const operations = command === "batch_ops" && Array.isArray(result.operations) ? result.operations : [result];
    for (const op of operations) {
      if (!op || op.skipped || op.rolledBack || op.ok === false) continue;
      const action = command === "batch_ops" ? op.tool : command;
      const path = typeof op.path === "string" ? op.path : "";
      const old = typeof op.oldPath === "string" && op.oldPath !== path ? `${op.oldPath} -> ` : "";
      const property = typeof op.property === "string" ? `.${op.property}` : "";
      const description = action === "run_luau" ? "run_luau (edit-mode snippet; effects unknown)"
        : `${action} ${old}${path}${property}`.trim().replace(/[\r\n]/g, " ").slice(0, 400);
      this.entries.push({ index: ++this.sequence, project, operationId, description });
      if (this.entries.length > 256) this.entries.shift();
    }
  }

  between(project: string, before: number, after: number): { operations: string[]; partial: boolean } {
    const entries = this.entries.filter((row) => row.project === project && row.index > before && row.index <= after);
    return {
      operations: entries.map((row) => row.description),
      partial: before < (this.entries[0]?.index ?? 1) - 1 && before < after,
    };
  }
}

function contains(ancestor: string, path: string): boolean {
  return path.length > ancestor.length && path.startsWith(ancestor) && path[ancestor.length] === ".";
}

export interface Overlap {
  path: string;
  /** The other run that changed the same place. */
  otherOwner: string;
  /** The path the other run changed, when it is not the same one. */
  otherPath: string;
}

interface OwnerRecord {
  startedAt: number;
  endedAt: number | null;
  touches: Map<string, boolean>;
}

/**
 * Which paths each run has changed. A change overlaps when another run that was
 * live at the same time changed the same instance, or deleted or moved an
 * instance that contains it (or the other way round).
 */
export class TouchLedger {
  private readonly owners = new Map<string, OwnerRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Note that a run is live, from its first Studio command. */
  begin(owner: string): void {
    if (!this.owners.has(owner)) this.owners.set(owner, { startedAt: this.now(), endedAt: null, touches: new Map() });
  }

  /** A run finished. Its changes stay comparable for runs that overlapped it. */
  end(owner: string): void {
    const record = this.owners.get(owner);
    if (!record || record.endedAt !== null) return;
    record.endedAt = this.now();
    this.prune();
  }

  /** Record a run's changes and return any overlap with other runs. */
  record(owner: string, touches: Touch[]): Overlap[] {
    this.begin(owner);
    const mine = this.owners.get(owner)!;
    const overlaps: Overlap[] = [];
    for (const touch of touches) {
      for (const [other, record] of this.owners) {
        if (other === owner) continue;
        // Only runs that were live while this one was count.
        if (record.endedAt !== null && record.endedAt <= mine.startedAt) continue;
        for (const [otherPath, otherStructural] of record.touches) {
          const same = otherPath === touch.path;
          const inside = otherStructural && contains(otherPath, touch.path);
          const around = touch.structural && contains(touch.path, otherPath);
          if (!same && !inside && !around) continue;
          if (!overlaps.some((found) => found.path === touch.path && found.otherOwner === other)) {
            overlaps.push({ path: touch.path, otherOwner: other, otherPath });
          }
          break;
        }
      }
      mine.touches.set(touch.path, (mine.touches.get(touch.path) ?? false) || touch.structural);
    }
    return overlaps;
  }

  get size(): number {
    return this.owners.size;
  }

  /** Forget finished runs that no live run overlapped. */
  private prune(): void {
    const live = [...this.owners.values()].filter((record) => record.endedAt === null);
    for (const [owner, record] of this.owners) {
      if (record.endedAt === null) continue;
      if (!live.some((other) => other.startedAt < record.endedAt!)) this.owners.delete(owner);
    }
  }
}

/** One line for the model when its change overlapped another chat's. */
export function overlapNote(overlaps: Overlap[]): string {
  const paths = [...new Set(overlaps.map((overlap) => overlap.path))].slice(0, 6);
  return `Note: another chat also changed ${paths.join(", ")} while this task was running. Read the current state again before relying on what you saw earlier, and do not undo the other chat's work unless the user asked for that.`;
}
