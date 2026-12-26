/** Deterministic local UI preview only; no production request or claimed live evidence. */
import type { DevForumEvidence } from "@/protocol/devforum";

export function demoDevForumEvidence(kind: "search" | "topic" | "post", empty = false): DevForumEvidence {
  const common = {schemaVersion: 1 as const, source: "roblox_devforum" as const, fetchedAt: "2026-10-15T07:00:00Z", cache: {hit: false, ageMs: 0}, warnings: [], citations: [], partial: true};
  if (kind === "search") return {...common, kind, title: "DevForum search", query: "raycast filtering", partial: !empty,
    filters: [{label: "Category", value: "scripting-support"}, {label: "Date", value: "Last 30 days (forum time)"}, {label: "Sort", value: "Newest matching posts"}],
    items: empty ? [] : [
      {kind: "search", title: "Raycast filtering with RaycastParams", topicId: 2006620, postNumber: 5, url: "https://devforum.roblox.com/t/2006620/5", excerpt: "Exclude the character by adding it to FilterDescendantsInstances.", category: "Scripting Support", createdAt: "2026-10-14T10:00:00Z", topicCreatedAt: "2022-10-04T17:38:23Z", solved: true},
      {kind: "search", title: "Understanding raycast exclusion lists", topicId: 4624565, postNumber: 21, url: "https://devforum.roblox.com/t/4624565/21", excerpt: "Later replies cover rebuilding the filter list when a character changes.", category: "Scripting Support", createdAt: "2026-10-12T10:00:00Z", topicCreatedAt: "2022-10-04T17:38:23Z", solved: false},
    ], followUp: empty ? undefined : 'search_devforum({"query":"raycast filtering","category":"scripting-support","lastDays":30,"sort":"latest","cursor":"preview-continuation"})'};

  const title = "Raycast filtering with RaycastParams";
  const makePost = (postNumber: number, author: string, content: string, solution = false) => ({
    kind: "post" as const, title, topicId: 2006620, postNumber,
    url: `https://devforum.roblox.com/t/2006620/${postNumber}`, author,
    createdAt: `2026-10-${postNumber === 1 ? "10" : postNumber === 5 ? "12" : "14"}T10:00:00Z`,
    solution, outsideWindow: false, content, excerpt: false, codeFragment: false,
    offset: 0, totalLength: content.length, contentVersion: "a".repeat(20),
  });
  const openingPost = makePost(1, "preview_author", "I’m raycasting from the character and need to ignore the character model. What’s the cleanest way to set that up?");
  const solutionPost = makePost(5, "preview_builder", "Create RaycastParams, set the filter type to Exclude, then add the character to the filter list.\n\n```luau\nlocal params = RaycastParams.new()\nparams.FilterType = Enum.RaycastFilterType.Exclude\nparams.FilterDescendantsInstances = {character}\n\nlocal result = workspace:Raycast(origin, direction, params)\n```", true);
  const followUpPost = makePost(21, "preview_member", "Rebuild the filter list when the character changes. For a tool, you may also want to exclude the tool itself.");

  if (kind === "post") return {...common, kind, title, partial: false,
    coverage: {offset: 0, consumed: 1, total: 1, shownPostNumbers: [21], missingPostIds: [], streamVersion: "preview-stream"},
    items: [followUpPost],
  };

  return {...common, kind, title,
    coverage: {offset: 0, consumed: 3, total: 34, shownPostNumbers: [1, 5, 21], missingPostIds: [], streamVersion: "preview-stream"},
    items: [openingPost, solutionPost, followUpPost],
    followUp: 'read_devforum_topic({"topicId":2006620,"offset":3})'};
}
