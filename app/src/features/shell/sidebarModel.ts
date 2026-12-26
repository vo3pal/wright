import { relativeTimeLong } from "@/lib/format";
import type { ConnectionInfoPayload, ProjectMeta, ThreadMeta } from "@/protocol/messages";

type NamedProject = Pick<ProjectMeta, "displayName" | "placeName" | "experienceName"> & { placeId?: number };

/**
 * Names nobody chose:
 * - Studio's defaults: "Place1", "Place2"…, "Game", "Untitled Experience".
 * - Roblox's text filter output: a run of "#" characters.
 * - Roblox catalog stand-ins for private or removed experiences, such as
 *   "[TITLE UNAVAILABLE]" or "[ Content Deleted ]".
 */
const PLACEHOLDER_NAME = /^(place\s*\d*|game|untitled(\s+(place|game|experience))?|#+|\[\s*(title unavailable|content deleted)\s*\])$/i;
export const UNTITLED_PLACE = "Unpublished experience";
export const UNTITLED_GAME = "Untitled game";

/** A trimmed name, or "" when it is a placeholder rather than a real title. */
export function meaningfulName(name: string | undefined): string {
  const trimmed = (name ?? "").trim();
  return trimmed && !PLACEHOLDER_NAME.test(trimmed) ? trimmed : "";
}

/** True while a place has no real name: not renamed, and neither Studio nor Roblox offers one. */
export function isUntitledPlace(project: NamedProject): boolean {
  return !project.displayName && !meaningfulName(project.placeName) && !meaningfulName(project.experienceName);
}

/** Published to Roblox: a stable identity across days and machines, even without a real name. */
export function isPublished(project: NamedProject): boolean {
  return (project.placeId ?? 0) > 0;
}

/**
 * Name precedence: the user's own label, then the published experience name,
 * then Studio's meaningful place name. Never leaks "Place1"/"Place2"/"Place3".
 */
export function projectName(project: NamedProject): string {
  return project.displayName || meaningfulName(project.experienceName) || meaningfulName(project.placeName)
    || (isPublished(project) ? UNTITLED_GAME : UNTITLED_PLACE);
}

/**
 * Resolve the display label for a live Studio connection, consulting stored
 * `projects` first and filtering Studio's placeholder tab counters ("Place1",
 * "Place2", …) everywhere in onboarding, menus, and settings.
 */
export function connectedPlaceName(
  info: ConnectionInfoPayload | null | undefined,
  projects?: readonly ProjectMeta[],
): string | null {
  if (!info) return null;
  const key = info.projectKey ?? info.projectId;
  const known = projects?.find((project) => project.id === key);
  if (known) return projectName(known);
  return meaningfulName(info.resolvedPlaceName)
    || meaningfulName(info.placeName)
    || ((info.placeId ?? 0) > 0 ? UNTITLED_GAME : UNTITLED_PLACE);
}

export function orderedThreads(threads: ThreadMeta[]) {
  return [...threads].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

export type SidebarRowState = "running" | "queued" | "waiting" | "activity" | null;

export function sidebarRowStatus(state: SidebarRowState, updatedAt: number, now = Date.now()): string {
  if (state === "running") return "Working";
  if (state === "queued") return "Queued";
  if (state === "waiting") return "Waiting for Studio";
  if (state === "activity") return "New activity";
  return relativeTimeLong(updatedAt, now);
}

export function sidebarRowMeta(state: SidebarRowState, updatedAt: number, context: string | undefined, now = Date.now()): string {
  return [sidebarRowStatus(state, updatedAt, now), context].filter(Boolean).join(" · ");
}

/** True for chats under a place the user never kept; they carry a deletion deadline. */
export function isScratchThread(thread: ThreadMeta): boolean {
  return thread.expiresAt !== undefined;
}

/** Days until a scratch chat is purged, floored at 0 for "last day" copy. */
export function scratchDaysLeft(thread: ThreadMeta, now = Date.now()): number {
  if (thread.expiresAt === undefined) return 0;
  return Math.max(0, Math.ceil((thread.expiresAt - now) / 86_400_000));
}

/** Key of the one group that collects every place without a real name. */
export const UNSAVED_GROUP = "unsaved";

export interface SidebarGroup {
  /** Experience key, project ID, or a shared bucket key. */
  key: string;
  /** The place its header actions target; absent for shared buckets. */
  project?: ProjectMeta;
  /** Every place folded into this group (one Roblox experience can span several). */
  members: ProjectMeta[];
  name: string;
  /** Tells same-named groups apart; empty when the name is unique. */
  suffix: string;
  live: boolean;
  /** True while no member place is kept — the group's chats are expiring scratch work. */
  scratch: boolean;
  /** What the header's + and … act on: the group's place, or the place open in Studio. */
  actionProject?: ProjectMeta;
  threads: ThreadMeta[];
  /** Newest activity in the group, used for ordering. */
  updatedAt: number;
}

/**
 * Places that belong to the same Roblox experience share a universe ID, so a
 * lobby and its arena live under one project heading instead of two lookalike
 * rows. Unpublished places always keep their own key.
 */
function experienceKey(project: ProjectMeta): string {
  return project.universeId > 0 ? `uni:${project.universeId}` : `proj:${project.id}`;
}

/** Group label: the published experience title when Roblox gives one, else the place's own name. */
function experienceName(members: ProjectMeta[]): string {
  const named = members.find((member) => meaningfulName(member.experienceName))
    ?? members.find((member) => !isUntitledPlace(member))
    ?? members[0];
  return named ? (meaningfulName(named.experienceName) || projectName(named)) : "Untitled";
}

function collect<T>(groups: Map<string, T[]>, key: string, item: T): void {
  const group = groups.get(key);
  if (group) group.push(item);
  else groups.set(key, [item]);
}

/**
 * The Projects view's structure: one group per Roblox experience (a lobby and
 * its arena share a universe ID and fold together), plus a shared "Untitled"
 * group for unpublished places without a real name. A published place always
 * has its own game's group, called "Untitled game" until a name is known.
 *
 * - Every named place gets a group when it is kept, connected, or has chats —
 *   so history never vanishes from view just because a place isn't kept.
 * - Groups under places nobody kept are marked `scratch`; their chats expire.
 * - Order: the live group first, then by most recent chat. Selecting a chat
 *   never reorders anything.
 */
export function sidebarGroups(
  projects: ProjectMeta[],
  threads: ThreadMeta[],
  /** The place open in Studio right now, if any. */
  connected: string | null,
): SidebarGroup[] {
  const isLive = (projectId: string) => projectId === connected;
  const bucketed = (project: ProjectMeta) => !isPublished(project) && isUntitledPlace(project);
  const byProject = new Map<string, ThreadMeta[]>();
  for (const thread of threads) collect(byProject, thread.projectId, thread);
  const groupThreads = (members: ProjectMeta[]) =>
    orderedThreads(members.flatMap((member) => byProject.get(member.id) ?? []));

  const untitled: ProjectMeta[] = [];
  const byExperience = new Map<string, ProjectMeta[]>();
  for (const project of projects) {
    if (bucketed(project)) untitled.push(project);
    else collect(byExperience, experienceKey(project), project);
  }

  const groups: SidebarGroup[] = [];
  for (const [key, members] of byExperience) {
    const orderedMembers = [...members].sort((a, b) => b.lastConnectedAt - a.lastConnectedAt || a.id.localeCompare(b.id));
    const live = members.some((member) => isLive(member.id));
    const groupThreadsList = groupThreads(members);
    const kept = members.some((member) => member.kept);
    // A place that was never kept and never used is just connection noise.
    if (!kept && !live && groupThreadsList.length === 0) continue;
    const name = experienceName(orderedMembers);
    const actionProject = orderedMembers.find((member) => isLive(member.id)) ?? orderedMembers[0];
    groups.push({
      key,
      project: actionProject,
      members: orderedMembers,
      name,
      suffix: "",
      live,
      scratch: !kept,
      actionProject,
      threads: groupThreadsList,
      updatedAt: groupThreadsList[0]?.updatedAt ?? Math.max(...members.map((member) => member.lastConnectedAt)),
    });
  }

  const untitledThreads = groupThreads(untitled);
  const untitledLive = untitled.some((project) => isLive(project.id));
  if (untitled.length && (untitledLive || untitled.some((project) => project.kept) || untitledThreads.length)) {
    groups.push({
      key: UNSAVED_GROUP,
      members: untitled,
      name: UNTITLED_PLACE,
      suffix: "",
      live: untitledLive,
      scratch: !untitled.some((project) => project.kept),
      actionProject: untitled.find((project) => isLive(project.id)),
      threads: untitledThreads,
      updatedAt: untitledThreads[0]?.updatedAt ?? Math.max(...untitled.map((project) => project.lastConnectedAt)),
    });
  }

  // Compare the visible headings, after filtering and choosing the most recent place.
  const names = new Map<string, number>();
  for (const group of groups) names.set(group.name, (names.get(group.name) ?? 0) + 1);
  for (const group of groups) {
    if (names.get(group.name)! > 1) group.suffix = group.key.replace(/^(uni|proj):/, "").slice(-6);
  }
  return groups.sort(
    (a, b) => Number(b.live) - Number(a.live) || b.updatedAt - a.updatedAt || a.key.localeCompare(b.key),
  );
}

export interface RecentSection {
  key: "today" | "yesterday" | "week" | "older";
  label: string;
  threads: ThreadMeta[];
}

/** Midnight at the start of the local calendar day containing `timestamp`. */
export function dayStart(timestamp: number): number {
  return new Date(timestamp).setHours(0, 0, 0, 0);
}

/**
 * The Chats view: kept conversations across every project, newest activity
 * first, under local-calendar headings. Scratch chats are deliberately absent;
 * they live in Temporary instead of masquerading as saved work.
 */
export function recentSections(threads: ThreadMeta[], now = Date.now()): RecentSection[] {
  const kept = orderedThreads(threads.filter((thread) => !thread.archived && !isScratchThread(thread)));
  const today = dayStart(now);
  const boundary = new Date(today);
  const yesterday = boundary.setDate(boundary.getDate() - 1);
  const weekStart = boundary.setDate(boundary.getDate() - 7);
  const sections: RecentSection[] = [
    { key: "today", label: "Today", threads: [] },
    { key: "yesterday", label: "Yesterday", threads: [] },
    { key: "week", label: "Previous 7 days", threads: [] },
    { key: "older", label: "Older", threads: [] },
  ];
  for (const thread of kept) {
    const section = thread.updatedAt >= today ? sections[0]!
      : thread.updatedAt >= yesterday ? sections[1]!
      : thread.updatedAt >= weekStart ? sections[2]!
      : sections[3]!;
    section.threads.push(thread);
  }
  return sections.filter((section) => section.threads.length > 0);
}
