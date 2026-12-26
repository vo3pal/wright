/**
 * The plan as the panel reads it: which plan a place belongs to, how its
 * notes are listed, what a [[link]] means. Pure, so the panel, the editor and
 * the tests share one definition. The host has the same rules in
 * src/host/plan/vault.ts; `npm test -- plan` checks the two agree.
 */
import { MAX_PLAN_PATH, type PlanIndex, type PlanNoteInfo, type PlanReference, type ProjectMeta } from "@/protocol/messages";

/** Which plan a place belongs to. Places of one published game share a universe, and so a plan. */
export function planKeyOf(project: Pick<ProjectMeta, "id" | "universeId">): string {
  return project.universeId > 0 ? `uni:${project.universeId}` : project.id;
}

const MAX_SEGMENT_CHARS = 80;
const RESERVED_FOLDERS = new Set(["assets", "sources"]);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\\/:*?"<>|#^[\]\u0000-\u001f\u007f]/;

export type CleanPath = { ok: true; path: string } | { ok: false; error: string };

/** A note's path as the plan accepts it: "Shop" or "Systems/Shop". */
export function cleanNotePath(raw: string): CleanPath {
  const segments = raw.trim().replace(/\\/g, "/").replace(/\.md$/i, "").split("/").map((segment) => segment.trim());
  if (segments.length === 0 || segments.some((segment) => !segment)) return { ok: false, error: "A note needs a name." };
  if (segments.join("/").length > MAX_PLAN_PATH) return { ok: false, error: `Keep the full note path within ${MAX_PLAN_PATH} characters.` };
  for (const segment of segments) {
    if (segment.length > MAX_SEGMENT_CHARS) return { ok: false, error: `Keep note and folder names within ${MAX_SEGMENT_CHARS} characters.` };
    if (segment.startsWith(".") || segment.endsWith(".")) return { ok: false, error: "A name cannot start or end with a full stop." };
    if (BAD_CHARS.test(segment)) return { ok: false, error: "A name cannot contain \\ / : * ? \" < > | # ^ [ or ]." };
    if (WINDOWS_RESERVED.test(segment)) return { ok: false, error: `"${segment}" is a name Windows keeps for itself. Choose another.` };
  }
  if (segments.length > 1 && RESERVED_FOLDERS.has(segments[0]!.toLowerCase())) {
    return { ok: false, error: `The folder "${segments[0]}" holds the plan's own files. Choose another folder name.` };
  }
  return { ok: true, path: segments.join("/") };
}

/** The note a [[link]] means: the note at that path, else the one note with that name in any folder. */
export function resolveLink(notes: readonly { path: string }[], target: string): string | undefined {
  const wanted = target.trim().replace(/\\/g, "/").replace(/\.md$/i, "").toLowerCase();
  if (!wanted) return undefined;
  const exact = notes.find((note) => note.path.toLowerCase() === wanted);
  if (exact) return exact.path;
  const named = notes.filter((note) => note.path.toLowerCase().split("/").pop() === wanted);
  return named.length === 1 ? named[0]!.path : undefined;
}

/** A picture kept in the plan, by the path a note's Markdown gives it. */
export const isPlanAsset = (path: string): boolean => /^assets\/[a-f0-9]{24}\.(png|jpg|webp)$/.test(path);
export const isSourceImage = (path: string): boolean => /^source:[a-f0-9]{16}$/.test(path);

export const noteTitle = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
export const noteFolder = (path: string): string => path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
export const isHub = (path: string): boolean => /\/overview$/i.test(path);
export const noteLabel = (path: string): string => noteTitle(isHub(path) ? noteFolder(path) : path);

/** Search the same names the plan panel shows, but keep the full path for the host. */
export function planMentions(projectId: string, notes: readonly Pick<PlanNoteInfo, "path" | "pinned">[], query: string): PlanReference[] {
  if (!notes.length) return [];
  const typed = query.trim().toLowerCase();
  const search = typed.replace(/^plan(?:\s+|:|\/|$)/, "").trim();
  const rows = notes.filter(({ path }) => path.toLowerCase().includes(search)).map(({ path, pinned }) => {
    const name = noteLabel(path);
    const label = name.toLowerCase();
    const rank = label === search ? 0 : label.startsWith(search) ? 1 : label.includes(search) ? 2 : 3;
    return { name, path, pinned, rank };
  });
  rows.sort((a, b) => a.rank - b.rank || Number(b.pinned) - Number(a.pinned));
  const matches: PlanReference[] = rows.map(({ path, name }) => ({
    kind: "plan", id: `plan:${path}`, projectId, path, name, parentPath: `Plan${noteFolder(path) ? ` / ${noteFolder(path)}` : ""}`,
  }));
  if (!search || "game plan".includes(typed)) {
    matches.unshift({ kind: "plan", id: "plan:", projectId, path: "", name: "Game plan", parentPath: "All notes" });
  }
  return matches;
}
export const subsystemParent = (path: string): string => isHub(path) ? noteFolder(path) : /^overview$/i.test(path) ? "Systems" : path;

/** How a link to a note is best written: its bare name when no other note shares it. */
export function linkTextFor(notes: readonly { path: string }[], path: string): string {
  const name = noteTitle(path);
  if (isHub(path)) return `${path}|${noteLabel(path)}`;
  return notes.filter((note) => noteTitle(note.path).toLowerCase() === name.toLowerCase()).length > 1 ? path : name;
}

export interface NoteBranch {
  path: string;
  notes: PlanNoteInfo[];
  folders: NoteBranch[];
  total: number;
  done: number;
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
const noteRank = (note: PlanNoteInfo, title: string) => note.pinned ? 0 : title.toLowerCase() === "overview" ? 1 : 2;
const byNote = (label: (path: string) => string) => (a: PlanNoteInfo, b: PlanNoteInfo) => {
  const left = label(a.path), right = label(b.path);
  return noteRank(a, left) - noteRank(b, right) || byName(left, right);
};

/** Folders are derived from Markdown paths; there is no second tree to synchronize. */
export function noteList(notes: readonly PlanNoteInfo[]): NoteBranch {
  const branch = (path: string): NoteBranch => ({ path, notes: [], folders: [], total: 0, done: 0 });
  const root = branch("");
  const paths = new Map([["", root]]);
  for (const note of notes) {
    let parent = root;
    for (const segment of note.path.split("/").slice(0, -1)) {
      const path = parent.path ? `${parent.path}/${segment}` : segment;
      let child = paths.get(path.toLowerCase());
      if (!child) {
        child = branch(path);
        paths.set(path.toLowerCase(), child);
        parent.folders.push(child);
      }
      parent.total += note.total;
      parent.done += note.done;
      parent = child;
    }
    parent.notes.push(note);
    parent.total += note.total;
    parent.done += note.done;
  }
  for (const node of paths.values()) {
    node.notes.sort(byNote(noteTitle));
    node.folders.sort((a, b) => byName(noteTitle(a.path), noteTitle(b.path)));
  }
  return root;
}

/** A system with only an Overview looks like a note, but keeps its system actions. */
export function noteRows(parent: NoteBranch): Array<{ branch: NoteBranch; hub?: PlanNoteInfo } | { note: PlanNoteInfo }> {
  const folders: { branch: NoteBranch; hub?: PlanNoteInfo }[] = [];
  const overview = parent.notes.find((note) => note.path.toLowerCase() === "overview");
  const notes = parent.notes.filter((note) => note !== overview && !isHub(note.path));
  for (const branch of parent.folders) {
    const hub = branch.notes.find((note) => isHub(note.path));
    if (hub && !branch.folders.length && branch.notes.length === 1) notes.push(hub);
    else folders.push({ branch, hub });
  }
  if (folders.length < parent.folders.length) notes.sort(byNote(noteLabel));
  const rows = [...folders, ...notes.map((note) => ({ note }))];
  if (overview) rows.unshift({ note: overview });
  return rows;
}

export function folderPaths(tree: NoteBranch): string[] {
  return tree.folders.flatMap((child) => [child.path, ...folderPaths(child)]);
}

/** The note a plan opens on: the one it was last on, else "Overview", else a pinned note, else the first. */
export function homeNote(notes: readonly PlanNoteInfo[], remembered?: string | null): string | null {
  if (remembered) {
    const kept = notes.find((note) => note.path.toLowerCase() === remembered.toLowerCase());
    if (kept) return kept.path;
  }
  const first = (tree: NoteBranch): PlanNoteInfo | undefined => tree.notes[0] ?? (tree.folders[0] && first(tree.folders[0]));
  return (notes.find((note) => note.path.toLowerCase() === "overview") ?? notes.find((note) => note.pinned) ?? first(noteList(notes)))?.path ?? null;
}

/** A name for a new note that no note has yet: "Untitled", "Untitled 2", ... */
export function freeNoteName(notes: readonly { path: string }[], base = "Untitled", folder = ""): string {
  const prefix = folder ? `${folder}/` : "";
  const taken = new Set(notes.map((note) => note.path.toLowerCase()));
  for (let count = 1; ; count += 1) {
    const candidate = `${prefix}${count === 1 ? base : `${base} ${count}`}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export function planProgress(index: PlanIndex | undefined): { total: number; done: number; doing: number } {
  const sum = { total: 0, done: 0, doing: 0 };
  for (const note of index?.notes ?? []) {
    sum.total += note.total;
    sum.done += note.done;
    sum.doing += note.doing;
  }
  return sum;
}

/** Notes that link to `path`, for "Linked from". */
export function backlinks(notes: readonly PlanNoteInfo[], path: string): PlanNoteInfo[] {
  return notes.filter((note) => note.path !== path && note.links.some((link) => resolveLink(notes, link) === path));
}

const PLACEHOLDER_NAME = /^(place\s*\d*|game|untitled(\s+(place|game|experience))?|#+|\[\s*(title unavailable|content deleted)\s*\])$/i;
const meaningful = (name: string | undefined): string => {
  const trimmed = (name ?? "").trim();
  return trimmed && !PLACEHOLDER_NAME.test(trimmed) ? trimmed : "";
};

/** What a plan is called: the game's name, as the sidebar names its group. */
export function planTitle(projects: readonly ProjectMeta[], key: string): string {
  const members = projects.filter((project) => planKeyOf(project) === key).sort((a, b) => b.lastConnectedAt - a.lastConnectedAt);
  for (const member of members) {
    const name = meaningful(member.experienceName);
    if (name) return name;
  }
  for (const member of members) {
    const name = member.displayName || meaningful(member.placeName);
    if (name) return name;
  }
  return members.some((member) => member.placeId > 0) ? "Untitled game" : "Untitled place";
}

const PREVIEW_CHARS = 8_000;

/**
 * A note's Markdown as the chat's renderer can draw it, for showing a note
 * outside the editor: [[links]] become `plan:` links, an item in progress
 * says so, a callout gets its title, and a picture kept in the plan is named
 * instead of drawn. Code is left exactly as written.
 */
export function notePreviewMarkdown(text: string, limit = PREVIEW_CHARS, pictures?: Map<string, string>): string {
  let fenced = false;
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((line) => {
    if (/^ {0,3}(`{3,}|~{3,})/.test(line)) { fenced = !fenced; return line; }
    if (fenced) return line;
    // Inline code keeps its text; everything around it is rewritten.
    return line.split(/(`[^`]*`)/).map((part, index) => index % 2 === 1 ? part : part
      .replace(/!\[([^\]]*)\]\((assets\/[a-f0-9]{24}\.(?:png|jpg|webp)|source:[a-f0-9]{16})\)/g, (_whole, alt: string, path: string) => {
        const label = alt.trim() || "untitled";
        pictures?.set(path, label);
        return `*Picture: ${label}*`;
      })
      .replace(/\[\[([^\]|#\n]+)(?:#([^\]|\n]*))?(?:\|([^\]\n]*))?\]\]/g, (_whole, target: string, heading: string | undefined, label: string | undefined) => {
        const shown = (label ?? "").trim() || target.trim().split("/").pop()!;
        return `[${shown.replace(/([\[\]])/g, "\$1")}](plan:${encodeURIComponent(target.trim())}${heading?.trim() ? `#${encodeURIComponent(heading.trim())}` : ""})`;
      }),
    ).join("")
      .replace(/^(\s*(?:[-*+]|\d{1,9}[.)])\s+)\[\/\](\s+)(.*)$/, "$1[ ]$2$3 *(in progress)*")
      // A callout's first line becomes its title, on a line of its own.
      .replace(/^(\s*>\s*)\[!([A-Za-z]+)\][+-]?[ \t]*(.*)$/, (_whole, lead: string, kind: string, title: string) =>
        `${lead}**${title.trim() || kind.charAt(0).toUpperCase() + kind.slice(1).toLowerCase()}**  `);
  });
  const out = lines.join("\n").trim();
  if (out.length <= limit) return out;
  // Cut at a line end, and never inside a code fence.
  const cut = out.slice(0, out.lastIndexOf("\n", limit));
  const open = (cut.match(/^ {0,3}(`{3,}|~{3,})/gm) ?? []).length % 2 === 1;
  return `${cut}${open ? "\n```" : ""}\n\n*The note goes on. Open it in the plan to read the rest.*`;
}
