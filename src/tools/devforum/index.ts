import type { Tool, ToolParameter } from "../../agent/types.js";
import { DevForumClient, validateForumArgs } from "./client.js";
import { SEARCH_SCOPES, SEARCH_SORTS, SEARCH_STATUSES } from "./searchFilters.js";

const param = (name: string, type: ToolParameter["type"], description: string, required = false): ToolParameter => ({name, type, description, required});
export function createDevForumTools(client: DevForumClient, outputBudget = 8000): Tool[] {
  const definitions: Array<Pick<Tool, "name" | "description" | "parameters" | "example">> = [
    {name: "search_devforum",
      description: "Search the Roblox Developer Forum for threads about a problem, API or error. Plain questions are fine: filler words are stripped and several title/post-text searches run and are merged, so classic solved threads rank first. Returns ranked topics with topicId, solved flag, post count and excerpt. Then read the best one or two with read_devforum_topic. Pass topicId to search inside one long thread. Top-level only, not inside multi.",
      example: 'search_devforum({"query":"raycast ignore player character"})', parameters: [
      param("query", "string", 'What to find, 1–300 characters: the problem in a few words ("datastore not saving when player leaves"), an API plus behaviour ("PathfindingService stuck on corners"), a resource name ("ProfileStore"), or an exact error in quotes ("\\"Infinite yield possible\\""). No code, secrets or private details.', true),
      {...param("scope", "enum", "auto (default) merges title and post-text searches. titles: thread titles only. all: post text only (good for exact errors or recent replies). first_posts: opening posts (tutorials, resources, announcements)."), enumValues: SEARCH_SCOPES},
      {...param("status", "enum", "any (default), solved (threads with a marked solution), unsolved, open, closed."), enumValues: SEARCH_STATUSES},
      param("category", "string", "Category slug, e.g. scripting-support, community-resources, community-tutorials, bug-reports, announcements. Unknown slugs return the valid list."),
      {...param("lastDays", "integer", "Only posts from the last N days (1–3650). Use for recent changes or new features."), schema: {type: "integer", minimum: 1, maximum: 3650}},
      param("after", "string", "YYYY-MM-DD lower date bound. Don't combine with lastDays."),
      param("before", "string", "YYYY-MM-DD upper date bound."),
      {...param("sort", "enum", "relevance (default), latest, oldest, latest_topic, oldest_topic, likes, views. Any sort other than relevance runs one plain search in that order."), enumValues: SEARCH_SORTS},
      param("topicId", "integer", "Search only inside this thread, e.g. a 1000-post resource thread. Results point at matching posts."),
      param("author", "string", "One forum username, optionally prefixed with @."),
      {...param("tags", "array", "1–5 tag slugs; all must match."), schema: {type: "array", items: {type: "string"}, minItems: 1, maxItems: 5, uniqueItems: true}},
      param("limit", "integer", "Results per page, 1–10, default 8."),
      param("page", "integer", "Next page of the same merged results, 1–10."),
    ]},
    {name: "read_devforum_topic",
      description: "Read a DevForum thread. By default returns the question, the marked solution, the post you came for (focusPostNumber or a /t/…/N link) and the highest-liked replies, with likes and dates, fitted to the output size. Long posts end with an exact read_devforum_post call for the rest. Use postNumbers to read specific replies, or page to read in posting order.",
      example: 'read_devforum_topic({"topicId":1802689})', parameters: [
      param("topicId", "integer", "Topic ID from a search result or link."),
      param("url", "string", "Alternatively, any devforum.roblox.com/t/… link. A post number in the link is treated as focusPostNumber."),
      param("focusPostNumber", "integer", "Also include this post, e.g. the reply a search matched."),
      {...param("postNumbers", "array", "Read exactly these posts (1–8), e.g. the 'not shown' replies listed in a previous read."), schema: {type: "array", items: {type: "integer", minimum: 1}, minItems: 1, maxItems: 8, uniqueItems: true}},
      param("page", "integer", "Read in posting order, 8 posts per page (1 = first eight). Overrides the best-replies view."),
    ]},
    {name: "read_devforum_post",
      description: "Read one DevForum post in full, continuing long tutorials or code in chunks. Use the exact call printed when a post was cut off.",
      example: 'read_devforum_post({"topicId":246641,"postNumber":1,"offset":6200})', parameters: [
      param("topicId", "integer", "Topic ID."),
      param("url", "string", "Alternatively, a devforum.roblox.com/t/…/N post link."),
      param("postNumber", "integer", "Post number within the topic (the /N in a post link). Default 1."),
      param("offset", "integer", "Character offset to continue from, as printed by the previous read. Default 0."),
      param("contentVersion", "string", "Optional value from the previous chunk; detects edits between chunks."),
    ]},
  ];
  return definitions.map(definition => ({...definition, readOnly: true, validate: p => validateForumArgs(definition.name, p), execute: (p, context) => client.execute(definition.name, p, outputBudget, context)}));
}
