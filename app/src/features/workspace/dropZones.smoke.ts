/** Which drop a pointer position means, for every zone of the workspace. */
import { hitTest } from "./dragController";
import { chatPanel, createLayout, dropPanel, listGroups, sidePanel, type DropTarget, type WindowLayout } from "./layoutModel";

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

const bounds = { width: 1200, height: 800 };
const noTabs = () => null;
const a = chatPanel("a");
const b = chatPanel("b");
const c = chatPanel("c");
const incoming = chatPanel("new");

// Two panes side by side: a | b, each 599.5px wide.
let layout: WindowLayout = createLayout(a);
const groupA = listGroups(layout)[0]!.id;
layout = dropPanel(layout, b, { kind: "group", groupId: groupA, zone: "right" });
const groupB = listGroups(layout)[1]!.id;
const at = (x: number, y: number, panel = incoming, tabs: (groupId: string, x: number) => number | null = noTabs) =>
  hitTest(layout, panel, { x, y }, bounds, tabs);
const is = (target: DropTarget | undefined, expected: DropTarget) => JSON.stringify(target) === JSON.stringify(expected);

// The body of a pane
check("the middle of a pane joins it as a tab", is(at(300, 400)?.target, { kind: "group", groupId: groupA, zone: "center" }));
check("the left part of a pane splits to its left", is(at(100, 400)?.target, { kind: "group", groupId: groupA, zone: "left" }));
check("the right part of a pane splits to its right", is(at(520, 400)?.target, { kind: "group", groupId: groupA, zone: "right" }));
check("the lower part of a pane splits below it", is(at(300, 700)?.target, { kind: "group", groupId: groupA, zone: "bottom" }));
check("the upper part of a pane, below its header, splits above it", is(at(300, 120)?.target, { kind: "group", groupId: groupA, zone: "top" }));
check("the second pane has its own zones", is(at(1080, 400)?.target, { kind: "group", groupId: groupB, zone: "right" }));
check("the nearest side wins in a corner", is(at(60, 500)?.target, { kind: "group", groupId: groupA, zone: "left" }));

// The preview shows where the pane would really go
const right = at(520, 400)!;
// Half of the 600px pane would be under a chat's 360px minimum, so both get 360.
check("a split preview covers the new pane's place, minimum sizes included", right.rect.x === 361 && right.rect.width === 360 && right.rect.height === 800);
const below = at(300, 700)!;
check("a split-below preview is the lower half", below.rect.y > 395 && below.rect.width < 610 && below.rect.x === 0);
const middle = at(300, 400)!;
check("a tab preview covers the whole pane", middle.rect.x === 0 && Math.abs(middle.rect.width - 600) < 2 && middle.rect.height === 800);

// The header
check("the header joins the pane when it has no tab strip", is(at(300, 20)?.target, { kind: "group", groupId: groupA, zone: "center" }));
check("the header drops at a tab position when it has one", is(at(300, 20, incoming, () => 1)?.target, { kind: "tab", groupId: groupA, index: 1 }));
check("a header preview is only as tall as the header", at(300, 20)!.rect.height < 60);

// The workspace edges
check("the far left edge docks across the full height", is(at(8, 400)?.target, { kind: "edge", side: "left" }));
check("the far right edge docks across the full height", is(at(1195, 400)?.target, { kind: "edge", side: "right" }));
check("the bottom edge docks across the full width", is(at(600, 795)?.target, { kind: "edge", side: "bottom" }));
const bottom = at(600, 795)!;
check("a bottom-edge preview spans the workspace", bottom.rect.x === 0 && bottom.rect.width === 1200);
check("the top edge docks across the full width", is(at(600, 5)?.target, { kind: "edge", side: "top" }));

// Outside
check("outside the workspace there is no drop", at(-5, 400) === null && at(600, 900) === null && at(1300, 10) === null);

// Dragging a pane that is already placed
check("a lone pane cannot split beside itself", at(100, 400, a)?.target.kind !== "group" || !is(at(100, 400, a)?.target, { kind: "group", groupId: groupA, zone: "left" }));
check("a pane dropped on its own middle stays where it is", at(300, 400, a) === null || is(at(300, 400, a)?.target, { kind: "group", groupId: groupA, zone: "center" }));
check("a placed pane can move to the other side of its neighbour", is(at(1080, 400, a)?.target, { kind: "group", groupId: groupB, zone: "right" }));
check("a placed pane can join its neighbour as a tab", is(at(900, 400, a)?.target, { kind: "group", groupId: groupB, zone: "center" }));

// Refusing what cannot fit
const narrow = { width: 900, height: 600 };
const tight = hitTest(layout, incoming, { x: 60, y: 300 }, narrow, noTabs);
check("a third column is not offered when it cannot fit", !tight || !is(tight.target, { kind: "group", groupId: groupA, zone: "left" }));
check("the same spot falls back to joining as a tab", is(tight?.target, { kind: "group", groupId: groupA, zone: "center" }));
check("stacking is still offered in a narrow window",
  is(hitTest(layout, incoming, { x: 220, y: 560 }, narrow, noTabs)?.target, { kind: "group", groupId: groupA, zone: "bottom" }));
check("a narrow window refuses a full-height dock it has no room for",
  !is(hitTest(layout, incoming, { x: 5, y: 300 }, narrow, noTabs)?.target, { kind: "edge", side: "left" }));

// A single pane has no separate window edges; its sides are the edges.
{
  const single = createLayout(c);
  const only = listGroups(single)[0]!.id;
  check("in a single pane the far edge is that pane's side", is(hitTest(single, incoming, { x: 5, y: 400 }, bounds, noTabs)?.target, { kind: "group", groupId: only, zone: "left" }));
  const empty = createLayout();
  check("an empty workspace takes the pane whole",
    is(hitTest(empty, incoming, { x: 600, y: 400 }, bounds, noTabs)?.target, { kind: "group", groupId: listGroups(empty)[0]!.id, zone: "center" }));
}

// A maximized pane is the only one that can be dropped on.
{
  const maximized = { ...layout, maximizedGroupId: groupB };
  check("with a pane maximized, drops land on it", hitTest(maximized, incoming, { x: 300, y: 400 }, bounds, noTabs)?.target.kind === "group" &&
    (hitTest(maximized, incoming, { x: 300, y: 400 }, bounds, noTabs)!.target as { groupId: string }).groupId === groupB);
}

// Side panels follow the same rules.
check("a side panel can dock at the edge", is(at(1195, 400, sidePanel("changes"))?.target, { kind: "edge", side: "right" }));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
