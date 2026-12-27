// Keep the wire contract and runtime replay validation identical to the host.
export { isDevForumEvidence } from "../../../src/tools/devforum/types";
export type { DevForumEvidence, ForumPostItem, ForumSearchItem } from "../../../src/tools/devforum/types";
export const isDevForumTool = (name: string): boolean => ["search_devforum", "read_devforum_topic", "read_devforum_post"].includes(name);
