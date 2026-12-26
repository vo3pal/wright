import type { StudioReference } from "../../protocol/messages";
import type { Root } from "mdast";
import { studioReferenceHref, studioReferencePath } from "../../lib/studioReference";
import { remarkStudioMentions } from "../../lib/studioMentions";
import {
  activeMention,
  insertReference,
  orderedReferences,
  questionAnswerText,
  referenceIsStale,
  removeReferenceBeforeCaret,
} from "./referenceModel";

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean): void {
  if (condition) {
    passed += 1;
    console.log(`  ok   - ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL - ${name}`);
  }
}

const part: StudioReference = {
  id: "dm:part",
  projectId: "place:1",
  dataModelId: "dm",
  path: "Workspace.Part",
  name: "Part",
  className: "Part",
  parentPath: "Workspace",
  debugId: "part-debug",
};
const script: StudioReference = {
  id: "dm:script",
  projectId: "place:1",
  dataModelId: "dm",
  path: "ServerScriptService.Game Controller",
  name: "Game Controller",
  className: "Script",
  parentPath: "ServerScriptService",
  debugId: "script-debug",
};

const firstDraft = { text: "Change @par now", references: [] };
const mention = activeMention(firstDraft, 11);
check("typing @ opens a mention with its exact replacement range", mention?.query === "par" && mention.start === 7 && mention.end === 11);
const first = insertReference(firstDraft, mention!, part);
check("selection replaces the query with an atomic label and trailing space", first.draft.text === "Change @Part now" && first.caret === 13);
check("selection records an exact message range", first.draft.references[0]?.start === 7 && first.draft.references[0]?.end === 12);
const typedAfterReference = {
  text: "Change @Part and make it brighter",
  references: first.draft.references,
};
check(
  "typing after a selected reference does not reopen its search",
  activeMention(typedAfterReference, typedAfterReference.text.length) === null,
);
const newMentionAfterReference = {
  text: "Change @Part and inspect @work",
  references: first.draft.references,
};
check(
  "a newly typed @ after a reference still opens search",
  activeMention(newMentionAfterReference, newMentionAfterReference.text.length)?.query === "work",
);

const secondInput = {
  text: `${first.draft.text} using @game con`,
  references: first.draft.references,
};
const secondMention = activeMention(secondInput, secondInput.text.length);
const second = insertReference(secondInput, secondMention!, script);
check("instance names containing spaces remain searchable", secondMention?.query === "game con" && second.draft.text.endsWith("@Game Controller "));
check("adding a later pill preserves the earlier range", second.draft.references[0]?.start === 7 && second.draft.references[0]?.end === 12);
check("valid pills are returned in message order", orderedReferences(second.draft).map((reference) => reference.name).join(",") === "Part,Game Controller");

const insertedBefore = insertReference(
  { text: `@new ${second.draft.text}`, references: second.draft.references.map((reference) => ({ ...reference, start: reference.start + 5, end: reference.end + 5 })) },
  { start: 0, end: 4, query: "new" },
  script,
);
check("inserting before existing pills shifts every later range", insertedBefore.draft.references[1]?.start === 24);
check("a caret inside a pill never starts another autocomplete", activeMention(first.draft, 10) === null);
check("ordinary email-like text does not trigger the picker", activeMention({ text: "name@example", references: [] }, 12) === null);
check("references survive a transient reconnect to the same DataModel", !referenceIsStale(part, "dm"));
check("references become stale when Studio opens a different DataModel", referenceIsStale(part, "another-dm"));
const plan = insertReference({ text: "Use @shop for @Part", references: [{ ...part, start: 14, end: 19 }] },
  { start: 4, end: 9, query: "shop" },
  { kind: "plan", id: "plan:Systems/Shop", projectId: part.projectId, name: "Shop", path: "Systems/Shop", parentPath: "Plan / Systems" });
check("plan mentions survive a Studio restart", !referenceIsStale(plan.draft.references[0]!, "another-dm"));
check("text-only question answers keep exact plan paths", questionAnswerText(plan.draft) === "Use [[Systems/Shop]] for @Part");
const studioHref = studioReferenceHref("ServerScriptService.Game Controller");
check("assistant Studio links preserve exact paths with spaces", studioReferencePath(studioHref) === "ServerScriptService.Game Controller");
check("assistant Studio links reject control characters", studioReferencePath("studio:Workspace%0ABad") === null);

const shortened = activeMention({ text: "Change @pa now", references: [] }, 10);
check(
  "shortening a query keeps the mention active at the same start",
  shortened?.query === "pa" && shortened.start === mention?.start && shortened.end === 10,
);
check(
  "Backspace after the separator leaves the space to native editing",
  removeReferenceBeforeCaret(first.draft, first.caret) === null,
);
const withoutSpace = { ...first.draft, text: "Change @Partnow" };
const removedPill = removeReferenceBeforeCaret(withoutSpace, first.caret - 1);
check(
  "Backspace directly after the pill removes only the reference",
  removedPill?.draft.text === "Change now" && removedPill.caret === 7 && removedPill.draft.references.length === 0,
);
const untouched = removeReferenceBeforeCaret(first.draft, 2);
check("Backspace outside a reference leaves the draft to normal editing", untouched === null);

const mentionTree = {
  type: "root",
  children: [{
    type: "paragraph",
    children: [
      { type: "text", value: "Updated HealthBar and @Part. Email a@Part.com. " },
      { type: "inlineCode", value: "@Part" },
      { type: "text", value: " @Game Controller and @Twin." },
      { type: "link", url: "https://example.com", children: [{ type: "text", value: "@Part" }] },
    ],
  }],
} as unknown as Root;
remarkStudioMentions({ references: [
  { name: "HealthBar", path: "StarterGui.HealthBar" },
  part,
  script,
  { name: "Twin", path: "Workspace.Twin" },
  { name: "Twin", path: "ServerStorage.Twin" },
] })(mentionTree);
const generatedLinks: string[] = [];
function collectStudioLinks(value: unknown): void {
  if (!value || typeof value !== "object") return;
  const node = value as { type?: string; url?: string; children?: unknown[] };
  if (node.type === "link" && node.url?.startsWith("studio:")) generatedLinks.push(node.url);
  for (const child of node.children ?? []) collectStudioLinks(child);
}
collectStudioLinks(mentionTree);
check(
  "assistant plain mentions become links only for unique selected instances outside code and links",
  generatedLinks.join(",") === [
    studioReferenceHref("StarterGui.HealthBar"),
    studioReferenceHref("Workspace.Part"),
    studioReferenceHref("ServerScriptService.Game Controller"),
  ].join(","),
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
