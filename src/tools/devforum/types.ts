/** Versioned, bounded evidence shared with the desktop. No upstream HTML. */
export interface ForumCitation {
  url: string;
  title: string;
  topicId: number;
  postNumber?: number;
}
export interface ForumSearchItem extends ForumCitation {
  kind: "search";
  excerpt: string;
  category?: string;
  createdAt?: string;
  topicCreatedAt?: string;
  updatedAt?: string;
  solved: boolean;
  /** Posts in the topic, including the opening post. */
  posts?: number;
  tags?: string[];
  /** Author of the matching post (topic-scoped searches). */
  author?: string;
}
export interface ForumPostItem extends ForumCitation {
  kind: "post";
  postNumber: number;
  author: string;
  createdAt?: string;
  updatedAt?: string;
  solution: boolean;
  /** Exact matching reply requested alongside the stream window. */
  focused?: boolean;
  likes?: number;
  replyTo?: number;
  role?: "question" | "solution" | "match" | "reply";
  outsideWindow: boolean;
  content: string;
  excerpt: boolean;
  codeFragment: boolean;
  offset: number;
  nextOffset?: number;
  totalLength: number;
  contentVersion: string;
}
export interface DevForumEvidence {
  schemaVersion: 1;
  source: "roblox_devforum";
  kind: "search" | "topic" | "post";
  title: string;
  query?: string;
  filters?: Array<{label: string; value: string}>;
  fetchedAt: string;
  cache: { hit: boolean; ageMs: number };
  partial: boolean;
  warnings: string[];
  citations: ForumCitation[];
  items: Array<ForumSearchItem | ForumPostItem>;
  coverage?: {
    offset: number; consumed: number; total: number;
    shownPostNumbers: number[]; missingPostIds: number[];
    streamVersion: string;
  };
  continuation?: { cursor?: string; nextOffset?: number; contentVersion?: string };
  /** Exact model tool call, also useful when reviewing a saved result. */
  followUp?: string;
  suggestedSearches?: string[];
  /** Terms actually sent upstream, and which searches ran. */
  keywords?: string[];
  searched?: string[];
  topic?: {
    posts: number; views?: number; likes?: number; category?: string; tags?: string[];
    createdAt?: string; lastPostedAt?: string; solutionPostNumbers: number[]; closed?: boolean;
  };
  /** Notable posts left out of this read. */
  notShown?: number[];
  /** Navigation hints for the agent; not shown as warnings in the desktop card. */
  hints?: string[];
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0;
const optionalText = (v: unknown): boolean => v === undefined || typeof v === "string";
const nonnegative = (v: unknown): boolean => Number.isSafeInteger(v) && Number(v) >= 0;
const safeCitation = (v: unknown): v is ForumCitation => {
  if (!record(v) || typeof v.title !== "string" || !positive(v.topicId) || typeof v.url !== "string") return false;
  if (v.postNumber !== undefined && !positive(v.postNumber)) return false;
  try {
    const url = new URL(v.url);
    return url.origin === "https://devforum.roblox.com" && !url.username && !url.password
      && url.pathname === `/t/${v.topicId}${v.postNumber ? `/${v.postNumber}` : ""}`;
  } catch { return false; }
};

/** Reject unknown saved versions and malformed items; callers use plain text. */
export function isDevForumEvidence(v: unknown): v is DevForumEvidence {
  if (!record(v) || v.schemaVersion !== 1 || v.source !== "roblox_devforum"
    || !["search", "topic", "post"].includes(String(v.kind)) || typeof v.title !== "string"
    || typeof v.fetchedAt !== "string" || !Number.isFinite(Date.parse(v.fetchedAt))
    || !record(v.cache) || typeof v.cache.hit !== "boolean" || typeof v.cache.ageMs !== "number"
    || typeof v.partial !== "boolean" || !Array.isArray(v.warnings) || !v.warnings.every(x => typeof x === "string")
    || !Array.isArray(v.citations) || !v.citations.every(safeCitation)
    || !Array.isArray(v.items) || v.items.length > 12 || (v.followUp !== undefined && typeof v.followUp !== "string")) return false;
  if (v.query !== undefined && typeof v.query !== "string") return false;
  if (v.filters !== undefined && (!Array.isArray(v.filters) || v.filters.length > 16 || !v.filters.every(f => record(f) && typeof f.label === "string" && typeof f.value === "string"))) return false;
  const strings = (x: unknown) => Array.isArray(x) && x.every(y => typeof y === "string");
  if ((v.keywords !== undefined && !strings(v.keywords)) || (v.searched !== undefined && !strings(v.searched)) || (v.hints !== undefined && !strings(v.hints))
    || (v.notShown !== undefined && (!Array.isArray(v.notShown) || !v.notShown.every(positive)))) return false;
  if (v.topic !== undefined && (!record(v.topic) || !nonnegative(v.topic.posts) || !Array.isArray(v.topic.solutionPostNumbers)
    || !v.topic.solutionPostNumbers.every(positive) || (v.topic.tags !== undefined && !strings(v.topic.tags)) || !optionalText(v.topic.category))) return false;
  if (v.suggestedSearches !== undefined && (!Array.isArray(v.suggestedSearches) || !v.suggestedSearches.every(x => typeof x === "string"))) return false;
  if (v.coverage !== undefined && (!record(v.coverage) || ![v.coverage.offset, v.coverage.consumed, v.coverage.total].every(x => Number.isSafeInteger(x) && Number(x) >= 0)
    || typeof v.coverage.streamVersion !== "string" || !Array.isArray(v.coverage.shownPostNumbers) || !v.coverage.shownPostNumbers.every(positive)
    || !Array.isArray(v.coverage.missingPostIds) || !v.coverage.missingPostIds.every(positive))) return false;
  if (v.continuation !== undefined && (!record(v.continuation) || !optionalText(v.continuation.cursor) || !optionalText(v.continuation.contentVersion)
    || (v.continuation.nextOffset !== undefined && !nonnegative(v.continuation.nextOffset)))) return false;
  return v.items.every(item => safeCitation(item) && record(item) && optionalText(item.createdAt) && optionalText(item.updatedAt) && (item.kind === "search"
    ? typeof item.excerpt === "string" && typeof item.solved === "boolean" && optionalText(item.category) && optionalText(item.topicCreatedAt)
      && (item.posts === undefined || nonnegative(item.posts)) && (item.tags === undefined || strings(item.tags)) && optionalText(item.author)
    : item.kind === "post" && positive(item.postNumber) && typeof item.author === "string" && typeof item.content === "string"
      && typeof item.solution === "boolean" && typeof item.outsideWindow === "boolean" && typeof item.excerpt === "boolean"
      && (item.focused === undefined || typeof item.focused === "boolean")
      && (item.likes === undefined || nonnegative(item.likes)) && (item.replyTo === undefined || positive(item.replyTo))
      && (item.role === undefined || ["question", "solution", "match", "reply"].includes(String(item.role)))
      && typeof item.codeFragment === "boolean" && typeof item.contentVersion === "string"
      && nonnegative(item.offset) && nonnegative(item.totalLength)
      && (item.nextOffset === undefined || nonnegative(item.nextOffset))));
}

/** A Community Resources thread found for a module search, with the install links its author posted. */
export interface CommunityResource {
  topicId: number;
  title: string;
  url: string;
  author: string;
  createdAt?: string;
  updatedAt?: string;
  /** Likes on the opening post. */
  likes: number;
  posts?: number;
  /** Links to github.com in the opening post, in the order they appear. */
  github: string[];
  /** Creator Store asset ids linked from the opening post. */
  assets: number[];
  /** The opening post's first words, as plain text. Untrusted forum content. */
  excerpt: string;
}
