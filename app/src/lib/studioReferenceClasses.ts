import type { Turn } from "@/state/turnReducer";

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): value is UnknownRecord {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Class names for assistant-authored Studio links, learned only from this
 * turn's Studio-backed references and tool results. Never infer a type merely
 * from an instance name ("Baseplate" could be a MeshPart, Model, etc.). */
export function studioReferenceClasses(turn: Pick<Turn, "references" | "cards" | "bulkCards" | "toolCalls">): ReadonlyMap<string, string> {
  const classes = new Map<string, string>();
  const add = (path: unknown, className: unknown) => {
    const normalizedPath = text(path);
    const normalizedClass = text(className);
    if (normalizedPath && normalizedClass) {
      // A later property edit may know only "Instance". Keep a class already
      // verified by an earlier create/read so its Roblox icon does not vanish.
      if (normalizedClass === "Instance" && classes.has(normalizedPath)) return;
      classes.set(normalizedPath, normalizedClass);
    }
  };

  for (const reference of turn.references) if (reference.kind !== "plan") add(reference.path, reference.className);
  for (const card of Object.values(turn.cards)) add(card.path, card.className);

  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
      return;
    }
    if (!record(value)) return;
    add(value.path, value.className ?? value.class);
    for (const child of Object.values(value)) visit(child);
  };
  for (const call of Object.values(turn.toolCalls)) {
    const data = call.result?.data;
    // get_properties returns the property bag without a path field. Pair its
    // verified ClassName with the path used for that successful read.
    if (call.result?.ok && record(data)) {
      add(call.params.path, data.ClassName ?? data.className ?? data.class);
    }
    visit(data);
  }

  // Bulk UI results retain the root path plus a compact child tree. Add those
  // paths as well, even when the bridge returned only the tree specification.
  const addTree = (node: { name: string; className: string; children: unknown[] }, parent: string) => {
    const path = parent ? `${parent}.${node.name}` : node.name;
    add(path, node.className);
    for (const child of node.children) {
      if (record(child) && text(child.name) && text(child.className) && Array.isArray(child.children)) {
        addTree(child as { name: string; className: string; children: unknown[] }, path);
      }
    }
  };
  for (const bulk of Object.values(turn.bulkCards)) {
    if (bulk.path && bulk.tree) addTree(bulk.tree, bulk.path.split(".").slice(0, -1).join("."));
  }

  // Top-level services are stable Studio types and make service links useful
  // even before a tool result has returned their metadata.
  const serviceClasses: Record<string, string> = {
    Workspace: "Workspace",
    Players: "Players",
    Lighting: "Lighting",
    ReplicatedFirst: "ReplicatedFirst",
    ReplicatedStorage: "ReplicatedStorage",
    ServerScriptService: "ServerScriptService",
    ServerStorage: "ServerStorage",
    StarterGui: "StarterGui",
    StarterPack: "StarterPack",
    StarterPlayer: "StarterPlayer",
    Teams: "Teams",
    SoundService: "SoundService",
    TextChatService: "TextChatService",
  };
  for (const [path, className] of Object.entries(serviceClasses)) {
    if (!classes.has(path)) classes.set(path, className);
  }
  return classes;
}

interface ReferenceClassEntry {
  runId: string;
  references: Turn["references"];
  cards: Array<readonly [string, string, string]>;
  bulkCards: Array<readonly [string, string | undefined, unknown]>;
  toolCalls: Array<readonly [string, unknown, unknown]>;
  classes: ReadonlyMap<string, string>;
}

export interface ReferenceClassSnapshot {
  entries: ReferenceClassEntry[];
  classes: ReadonlyMap<string, string>;
}

function sameSources(entry: ReferenceClassEntry | undefined, turn: Turn): entry is ReferenceClassEntry {
  if (!entry || entry.runId !== turn.runId || entry.references !== turn.references) return false;
  const cards = Object.entries(turn.cards);
  const bulkCards = Object.entries(turn.bulkCards);
  const calls = Object.entries(turn.toolCalls);
  return entry.cards.length === cards.length &&
    entry.bulkCards.length === bulkCards.length &&
    entry.toolCalls.length === calls.length &&
    cards.every(([key, card], index) =>
      entry.cards[index]?.[0] === key && entry.cards[index]?.[1] === card.path &&
      entry.cards[index]?.[2] === card.className) &&
    bulkCards.every(([key, bulk], index) =>
      entry.bulkCards[index]?.[0] === key && entry.bulkCards[index]?.[1] === bulk.path &&
      entry.bulkCards[index]?.[2] === bulk.tree) &&
    calls.every(([key, call], index) =>
      entry.toolCalls[index]?.[0] === key && entry.toolCalls[index]?.[1] === call.params.path &&
      entry.toolCalls[index]?.[2] === call.result);
}

/** Streamed prose changes the Turn object on every delta, but it does not
 * change Studio class metadata. Reuse the class map so completed transcript
 * items keep their memoized render trees while the active text grows. */
export function updateReferenceClassSnapshot(
  turns: readonly Turn[],
  previous?: ReferenceClassSnapshot,
): ReferenceClassSnapshot {
  let sourcesChanged = !previous || previous.entries.length !== turns.length;
  const entries = turns.map((turn, index): ReferenceClassEntry => {
    const old = previous?.entries[index];
    if (sameSources(old, turn)) {
      return old;
    }
    sourcesChanged = true;
    return {
      runId: turn.runId,
      references: turn.references,
      cards: Object.entries(turn.cards).map(([key, card]) => [key, card.path, card.className] as const),
      bulkCards: Object.entries(turn.bulkCards).map(([key, bulk]) => [key, bulk.path, bulk.tree] as const),
      toolCalls: Object.entries(turn.toolCalls).map(([key, call]) => [key, call.params.path, call.result] as const),
      classes: studioReferenceClasses(turn),
    };
  });
  if (!sourcesChanged && previous) return previous;

  const merged = new Map<string, string>();
  for (const entry of entries) {
    for (const [path, className] of entry.classes) {
      if (className !== "Instance" || !merged.has(path)) merged.set(path, className);
    }
  }
  const oldClasses = previous?.classes;
  const classes = oldClasses && oldClasses.size === merged.size &&
    [...merged].every(([path, className]) => oldClasses.get(path) === className)
      ? oldClasses
      : merged;
  return { entries, classes };
}
