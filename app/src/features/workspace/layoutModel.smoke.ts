import { useThreadsStore } from "@/state/threadsStore";
import { useLayoutStore } from "./layoutStore";
import {
  type LayoutNode,
  type Panel,
  type SplitNode,
  type WindowLayout,
  activatePanel,
  activePanel,
  applyPreset,
  canDrop,
  chatPanel,
  closePanel,
  computeGeometry,
  createLayout,
  distribute,
  dragDivider,
  dockSidePanel,
  dropPanel,
  equalizeSplit,
  findChatPanel,
  findPanel,
  fits,
  focusedGroup,
  focusedThreadId,
  foldToFit,
  listGroups,
  listPanels,
  minSize,
  newChatPanel,
  newTabPanel,
  openThreadIds,
  replacePanel,
  sanitizeLayout,
  setSplitSizes,
  showPanel,
  sidePanel,
  toggleMaximize,
  visibleThreadIds,
  PANE_GAP,
} from "./layoutModel";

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

const close = (a: number, b: number) => Math.abs(a - b) < 1e-6;

/** A compact picture of a tree, e.g. `row(a|b, column(c, d))`; `|` separates tabs. */
function shape(layout: WindowLayout): string {
  const name = (panel: Panel) => (panel.kind === "chat" ? panel.threadId : panel.kind === "newChat" ? `new:${panel.projectId}` : panel.kind);
  const walk = (node: LayoutNode): string =>
    node.type === "group" ? node.tabs.map(name).join("|") || "empty" : `${node.dir}(${node.children.map(walk).join(", ")})`;
  return walk(layout.root);
}

/** Every structural rule a layout must satisfy after any operation. */
function wellFormed(layout: WindowLayout): boolean {
  const ids = new Set<string>();
  let ok = true;
  const walk = (node: LayoutNode, parent: SplitNode | null) => {
    if (ids.has(node.id)) ok = false;
    ids.add(node.id);
    if (node.type === "group") {
      if (node.tabs.length === 0 && parent) ok = false;
      if (node.tabs.length > 0 && !node.tabs.some(tab => tab.id === node.activeTabId)) ok = false;
      for (const tab of node.tabs) {
        if (ids.has(tab.id)) ok = false;
        ids.add(tab.id);
      }
      return;
    }
    if (node.children.length < 2) ok = false;
    if (node.sizes.length !== node.children.length) ok = false;
    if (!close(node.sizes.reduce((sum, size) => sum + size, 0), 1)) ok = false;
    if (node.sizes.some(size => size <= 0)) ok = false;
    for (const child of node.children) {
      if (child.type === "split" && child.dir === node.dir) ok = false;
      walk(child, node);
    }
  };
  walk(layout.root, null);
  if (!listGroups(layout).some(group => group.id === layout.focusedGroupId)) ok = false;
  const threads = openThreadIds(layout);
  if (new Set(threads).size !== threads.length) ok = false;
  return ok;
}

const a = chatPanel("a");
const b = chatPanel("b");
const c = chatPanel("c");
const d = chatPanel("d");
const groupOf = (layout: WindowLayout, panel: Panel) => findPanel(layout, panel.id)!.group;

// Starting out
{
  const empty = createLayout();
  check("a new layout is one empty group", shape(empty) === "empty" && wellFormed(empty));
  check("an empty layout has no focused chat", focusedThreadId(empty) === null);
  const one = showPanel(empty, a);
  check("showing a chat in an empty layout opens it", shape(one) === "a" && focusedThreadId(one) === "a");
  const swapped = showPanel(one, b);
  check("showing another chat takes over the focused pane", shape(swapped) === "b" && wellFormed(swapped));
  check("showing the same chat again changes nothing", showPanel(swapped, chatPanel("b")) === swapped);
}

// Splitting on each side
{
  const base = createLayout(a);
  const home = listGroups(base)[0].id;
  const right = dropPanel(base, b, { kind: "group", groupId: home, zone: "right" });
  check("dropping on the right splits into a row", shape(right) === "row(a, b)" && wellFormed(right));
  check("the dropped pane takes focus", focusedThreadId(right) === "b");
  check("a new split is even", close((right.root as SplitNode).sizes[0], 0.5));
  check("dropping on the left puts it first", shape(dropPanel(base, b, { kind: "group", groupId: home, zone: "left" })) === "row(b, a)");
  check("dropping on the bottom splits into a column", shape(dropPanel(base, b, { kind: "group", groupId: home, zone: "bottom" })) === "column(a, b)");
  check("dropping on the top puts it above", shape(dropPanel(base, b, { kind: "group", groupId: home, zone: "top" })) === "column(b, a)");

  // A third pane beside b joins the existing row and halves b's share.
  const three = dropPanel(right, c, { kind: "group", groupId: groupOf(right, b).id, zone: "right" });
  check("splitting along an existing row adds a sibling", shape(three) === "row(a, b, c)" && wellFormed(three));
  const sizes = (three.root as SplitNode).sizes;
  check("the new sibling takes half of its neighbour", close(sizes[0], 0.5) && close(sizes[1], 0.25) && close(sizes[2], 0.25));

  // Across the row's direction nests a column.
  const nested = dropPanel(three, d, { kind: "group", groupId: groupOf(three, b).id, zone: "bottom" });
  check("splitting across a row nests a column", shape(nested) === "row(a, column(b, d), c)" && wellFormed(nested));
  check("every chat is visible in a four-pane layout", visibleThreadIds(nested).join() === "a,b,d,c");
}

// Tabs
{
  const base = createLayout(a);
  const home = listGroups(base)[0].id;
  const tabbed = dropPanel(base, b, { kind: "group", groupId: home, zone: "center" });
  check("dropping on the centre joins as a tab", shape(tabbed) === "a|b" && wellFormed(tabbed));
  check("the new tab is active", activePanel(listGroups(tabbed)[0])?.id === b.id);
  check("only the active tab's chat is visible", visibleThreadIds(tabbed).join() === "b");
  check("both chats count as open", openThreadIds(tabbed).join() === "a,b");

  const first = dropPanel(tabbed, c, { kind: "tab", groupId: home, index: 0 });
  check("dropping on the tab strip inserts at that position", shape(first) === "c|a|b");
  const moved = dropPanel(first, c, { kind: "tab", groupId: home, index: 3 });
  check("a tab can be dragged to the end of its strip", shape(moved) === "a|b|c" && wellFormed(moved));
  const middle = dropPanel(moved, a, { kind: "tab", groupId: home, index: 2 });
  check("a tab can be dragged right past one neighbour", shape(middle) === "b|a|c");
  check("dropping a tab where it already is keeps the order", shape(dropPanel(middle, a, { kind: "tab", groupId: home, index: 1 })) === "b|a|c");
  check("dropping a tab just after itself keeps the order", shape(dropPanel(middle, a, { kind: "tab", groupId: home, index: 2 })) === "b|a|c");

  const front = activatePanel(moved, a.id);
  check("clicking a tab brings it forward", activePanel(listGroups(front)[0])?.id === a.id);

  const closed = closePanel(front, a.id);
  check("closing the active tab activates its neighbour", shape(closed) === "b|c" && activePanel(listGroups(closed)[0])?.id === b.id);
  const closedLast = closePanel(moved, c.id);
  check("closing the last tab activates the one before", activePanel(listGroups(closedLast)[0])?.id === b.id);
}

// Moving panes that are already placed
{
  let layout = createLayout(a);
  layout = dropPanel(layout, b, { kind: "group", groupId: listGroups(layout)[0].id, zone: "right" });
  layout = dropPanel(layout, c, { kind: "group", groupId: groupOf(layout, b).id, zone: "bottom" });
  check("setup is a row with a stacked column", shape(layout) === "row(a, column(b, c))");

  const merged = dropPanel(layout, c, { kind: "group", groupId: groupOf(layout, a).id, zone: "center" });
  check("moving a pane out collapses the split it leaves", shape(merged) === "row(a|c, b)" && wellFormed(merged));

  const toEdge = dropPanel(layout, c, { kind: "edge", side: "left" });
  check("dropping on the window edge spans the full height", shape(toEdge) === "row(c, a, b)" && wellFormed(toEdge));
  const bottomEdge = dropPanel(layout, a, { kind: "edge", side: "bottom" });
  check("dropping on the bottom edge spans the full width", shape(bottomEdge) === "column(b, c, a)" && wellFormed(bottomEdge));
  const topEdge = dropPanel(layout, a, { kind: "edge", side: "top" });
  check("an edge drop across the root wraps it", shape(dropPanel(topEdge, b, { kind: "edge", side: "right" })) === "row(column(a, c), b)");

  const self = groupOf(layout, a).id;
  check("dropping a lone pane on its own side changes nothing", dropPanel(layout, a, { kind: "group", groupId: self, zone: "left" }) === layout);
  check("dropping a pane on its own centre changes nothing", dropPanel(layout, c, { kind: "group", groupId: groupOf(layout, c).id, zone: "center" }) === layout);

  const tabbed = dropPanel(layout, c, { kind: "group", groupId: groupOf(layout, b).id, zone: "center" });
  const splitOut = dropPanel(tabbed, c, { kind: "group", groupId: groupOf(tabbed, b).id, zone: "right" });
  check("a tab can be split out of its own group", shape(tabbed) === "row(a, b|c)" && shape(splitOut) === "row(a, b, c)" && wellFormed(splitOut));

  // The same chat dragged in from the sidebar arrives as a fresh panel.
  const again = dropPanel(layout, chatPanel("b"), { kind: "group", groupId: groupOf(layout, a).id, zone: "left" });
  check("a chat is never shown twice", shape(again) === "row(b, a, c)" && wellFormed(again));
  check("showing an open chat focuses its pane instead", focusedThreadId(showPanel(layout, chatPanel("a"))) === "a");

  const gone = closePanel(closePanel(closePanel(layout, a.id), b.id), c.id);
  check("closing every pane leaves one empty group", shape(gone) === "empty" && wellFormed(gone));
  check("closing an unknown panel changes nothing", closePanel(layout, "nope") === layout);
  check("dropping on a missing group changes nothing", dropPanel(layout, d, { kind: "group", groupId: "nope", zone: "left" }) === layout);
}

// New chats and side panels
{
  const fresh = newChatPanel("p1");
  let layout = createLayout(fresh);
  check("a new-chat pane has no thread yet", focusedThreadId(layout) === null && shape(layout) === "new:p1");
  layout = replacePanel(layout, fresh.id, a);
  check("a new chat becomes a chat pane in place", shape(layout) === "a" && focusedThreadId(layout) === "a" && wellFormed(layout));

  const changes = sidePanel("changes");
  layout = dropPanel(layout, changes, { kind: "edge", side: "right" });
  check("a side panel docks on the right edge", shape(layout) === "row(a, changes)" && wellFormed(layout));
  check("a docked side panel starts narrower than the chat", close((layout.root as SplitNode).sizes[1], 0.35));
  check("with a side panel focused, the on-screen chat still counts", focusedThreadId(layout) === "a");
  const shown = showPanel(layout, b);
  check("opening a chat while a side panel has focus uses the chat pane", shape(shown) === "row(b, changes)" && wellFormed(shown));

  let twoNew = createLayout(a);
  const draft = newChatPanel("p1");
  twoNew = dropPanel(twoNew, draft, { kind: "group", groupId: listGroups(twoNew)[0].id, zone: "right" });
  const collided = replacePanel(twoNew, draft.id, chatPanel("a"));
  check("a new chat resolving to an open thread does not duplicate it", shape(collided) === "a" && wellFormed(collided));
}

// Docking a side panel never covers the chat
{
  // A first start: the window is one empty pane, the home screen's composer.
  const home = newChatPanel("p1");
  const plan = sidePanel("plan");
  const opened = dockSidePanel(createLayout(), plan, 1200, home);
  check("a side panel opened on the home screen docks beside a new chat", shape(opened) === "row(new:p1, plan)" && wellFormed(opened));
  check("the new chat keeps the keyboard", activePanel(focusedGroup(opened))?.id === home.id);
  check("the Plan opens at half of a 1200px window", close((opened.root as SplitNode).sizes[1], 0.5));
  check("without a chat to make, a side panel fills an empty window", shape(dockSidePanel(createLayout(), sidePanel("plan"), 1200)) === "plan");
  const beside = dockSidePanel(createLayout(a), sidePanel("changes"), 1200, newChatPanel("p1"));
  check("a home is only made for an empty window", shape(beside) === "row(a, changes)" && focusedThreadId(beside) === "a");
  check("another side panel docks at a side panel's share", close((beside.root as SplitNode).sizes[1], 0.3));
  const joined = dockSidePanel(beside, sidePanel("plan"), 1200);
  check("a second side panel joins the side group", shape(joined) === "row(a, changes|plan)" && focusedThreadId(joined) === "a");

  // The Plan as a tab behind the chat: opened from a New tab, or left there by an older version.
  const start = createLayout(a);
  const together = activatePanel(dropPanel(start, plan, { kind: "group", groupId: start.focusedGroupId, zone: "center" }), a.id);
  check("setup: the Plan is a tab behind the chat", shape(together) === "a|plan" && focusedThreadId(together) === "a");
  const moved = dockSidePanel(together, plan, 1200);
  check("a side panel sharing the chat's group moves beside it", shape(moved) === "row(a, plan)" && wellFormed(moved));
  check("the chat stays in front and keeps the keyboard", focusedThreadId(moved) === "a" && visibleThreadIds(moved).join() === "a");
  check("the moved Plan is the one that was open", listPanels(moved).filter(panel => panel.kind === "plan").length === 1 && findPanel(moved, plan.id) !== null);
}

// Sizes, maximize and presets
{
  let layout = createLayout(a);
  layout = dropPanel(layout, b, { kind: "group", groupId: listGroups(layout)[0].id, zone: "right" });
  layout = dropPanel(layout, c, { kind: "group", groupId: groupOf(layout, b).id, zone: "right" });
  const split = layout.root as SplitNode;

  const resized = setSplitSizes(layout, split.id, [600, 300, 300]);
  check("pixel sizes are stored as fractions", close((resized.root as SplitNode).sizes[0], 0.5) && wellFormed(resized));
  check("a wrong number of sizes is ignored", setSplitSizes(layout, split.id, [1, 2]) === layout);
  const even = equalizeSplit(resized, split.id);
  check("equalizing evens out a split", (even.root as SplitNode).sizes.every(size => close(size, 1 / 3)));

  const max = toggleMaximize(layout, groupOf(layout, b).id);
  check("maximizing shows only that pane", visibleThreadIds(max).join() === "b" && max.maximizedGroupId !== null);
  check("maximizing again restores the layout", toggleMaximize(max, groupOf(max, b).id).maximizedGroupId === null);
  check("focusing another pane leaves maximize", activatePanel(max, a.id).maximizedGroupId === null);
  check("a drop leaves maximize", dropPanel(max, d, { kind: "edge", side: "left" }).maximizedGroupId === null);
  check("closing the maximized pane restores the rest", closePanel(max, b.id).maximizedGroupId === null);
  check("a single pane cannot be maximized", toggleMaximize(createLayout(a), "x").maximizedGroupId === null);

  layout = dropPanel(layout, d, { kind: "group", groupId: groupOf(layout, c).id, zone: "center" });
  const side = sidePanel("plan");
  layout = dropPanel(layout, side, { kind: "edge", side: "bottom" });
  check("setup has four chats and a side panel", listPanels(layout).length === 5);

  check("single stacks every chat as tabs", shape(applyPreset(layout, "single")) === "row(a|b|c|d, plan)");
  check("two columns", shape(applyPreset(layout, "columns2")) === "row(a, b|c|d, plan)");
  check("three columns", shape(applyPreset(layout, "columns3")) === "row(a, b, c|d, plan)");
  check("grid is two rows of two", shape(applyPreset(layout, "grid")) === "row(column(row(a, b), row(c, d)), plan)");
  check("main and stack", shape(applyPreset(layout, "mainStack")) === "row(a, column(b, c|d), plan)");
  for (const preset of ["single", "columns2", "columns3", "grid", "mainStack"] as const) {
    const next = applyPreset(layout, preset);
    check(`preset ${preset} keeps every panel and stays well formed`, listPanels(next).length === 5 && wellFormed(next));
  }
  const focusedD = applyPreset(activatePanel(layout, d.id), "single");
  check("a preset keeps the focused chat in front", focusedThreadId(focusedD) === "d");
  check("a preset with fewer chats than slots makes no empty panes", shape(applyPreset(createLayout(a), "grid")) === "a");
  const three = closePanel(closePanel(layout, d.id), side.id);
  check("grid with three chats", shape(applyPreset(three, "grid")) === "row(a, column(b, c))");
  check("a preset on an empty layout changes nothing", applyPreset(createLayout(), "grid").root.type === "group");
}

// Geometry
{
  check("spare pixels follow the fractions", distribute([0.5, 0.5], [100, 100], 1000).join() === "500,500");
  const squeezed = distribute([0.9, 0.1], [100, 300], 1000);
  check("a child below its minimum is raised and the other pays", close(squeezed[1], 300) && close(squeezed[0], 700));
  const tight = distribute([0.5, 0.5], [300, 100], 200);
  check("with no room, children shrink in proportion to their minimums", close(tight[0], 150) && close(tight[1], 50));
  const many = distribute([0.7, 0.2, 0.1], [200, 200, 200], 900);
  check("several children can be raised at once", close(many[1], 200) && close(many[2], 200) && close(many[0], 500));
  check("distribute keeps the total", close(many.reduce((sum, size) => sum + size, 0), 900));

  check("dragging a divider moves pixels between neighbours", dragDivider([500, 500], [100, 100], 0, 120).join() === "620,380");
  check("a divider stops at the right neighbour's minimum", dragDivider([500, 500], [100, 360], 0, 400).join() === "640,360");
  check("a divider stops at the left neighbour's minimum", dragDivider([500, 500], [360, 100], 0, -400).join() === "360,640");
  check("a divider only affects its two neighbours", dragDivider([300, 300, 300], [100, 100, 100], 1, 50).join() === "300,350,250");

  let layout = createLayout(a);
  layout = dropPanel(layout, b, { kind: "group", groupId: listGroups(layout)[0].id, zone: "right" });
  layout = dropPanel(layout, c, { kind: "group", groupId: groupOf(layout, b).id, zone: "bottom" });
  const bounds = { x: 10, y: 20, width: 1001, height: 601 };
  const geometry = computeGeometry(layout, bounds);
  const ra = geometry.groups.get(groupOf(layout, a).id)!;
  const rb = geometry.groups.get(groupOf(layout, b).id)!;
  const rc = geometry.groups.get(groupOf(layout, c).id)!;
  check("panes start at the bounds origin", ra.x === 10 && ra.y === 20 && ra.height === 601);
  check("panes are separated by exactly one gap", rb.x === ra.x + ra.width + PANE_GAP);
  check("panes fill the bounds to the last pixel", rb.x + rb.width === 1011 && rc.y + rc.height === 621);
  check("stacked panes share a column", rb.x === rc.x && rb.width === rc.width && rc.y === rb.y + rb.height + PANE_GAP);
  check("pane edges land on whole pixels", [ra, rb, rc].every(rect => Number.isInteger(rect.x) && Number.isInteger(rect.width) && Number.isInteger(rect.y) && Number.isInteger(rect.height)));
  check("there is one divider per boundary", geometry.dividers.length === 2);
  const rowDivider = geometry.dividers.find(divider => divider.dir === "row")!;
  check("a row divider sits in the gap", rowDivider.rect.x === ra.x + ra.width && rowDivider.rect.width === PANE_GAP && rowDivider.rect.height === 601);
  check("split geometry reports pixel sizes for dragging", close(geometry.splits.get(layout.root.id)!.sizes.reduce((sum, size) => sum + size, 0), 1000));

  const max = computeGeometry(toggleMaximize(layout, groupOf(layout, c).id), bounds);
  check("a maximized pane fills the bounds alone", max.groups.size === 1 && max.groups.get(groupOf(layout, c).id)!.width === 1001 && max.dividers.length === 0);

  check("a chat pane has a minimum size", minSize(createLayout(a).root).width === 360);
  const size = minSize(layout.root);
  check("minimums add along a split and take the larger across it", size.width === 360 + 360 + PANE_GAP && size.height === 280 + 280 + PANE_GAP);
  check("a layout fits a window larger than its minimum", fits(layout, { width: 900, height: 600 }));
  check("a layout does not fit a window smaller than its minimum", !fits(layout, { width: 700, height: 600 }));

  const small = { width: 900, height: 600 };
  const two = dropPanel(createLayout(a), b, { kind: "edge", side: "right" });
  const target = groupOf(two, b).id;
  check("two columns fit the minimum window", fits(two, small));
  check("a third column is refused when it cannot fit", !canDrop(two, c, { kind: "group", groupId: target, zone: "right" }, small));
  check("stacking is allowed where columns are not", canDrop(two, c, { kind: "group", groupId: target, zone: "bottom" }, small));
  check("joining as a tab is always allowed", canDrop(two, c, { kind: "group", groupId: target, zone: "center" }, small));
  check("a drop that changes nothing is not offered", !canDrop(two, b, { kind: "group", groupId: target, zone: "left" }, small));
  check("a third column fits a wide window", canDrop(two, c, { kind: "group", groupId: target, zone: "right" }, { width: 1400, height: 800 }));

  // Even when the window is too small, geometry never produces negative sizes.
  const cramped = computeGeometry(dropPanel(two, c, { kind: "edge", side: "right" }), { x: 0, y: 0, width: 500, height: 300 });
  check("a cramped window still gives every pane some room", [...cramped.groups.values()].every(rect => rect.width > 0 && rect.height > 0));
}

// A window made too small
{
  let layout = createLayout(a);
  layout = dropPanel(layout, b, { kind: "edge", side: "right" });
  layout = dropPanel(layout, c, { kind: "edge", side: "right" });
  layout = activatePanel(layout, a.id);
  check("a layout that fits is left alone", foldToFit(layout, { width: 1400, height: 800 }) === layout);
  const two = foldToFit(layout, { width: 900, height: 600 });
  check("the last pane folds into its neighbour when the window is too narrow", shape(two) === "row(a, b|c)" && wellFormed(two));
  check("folding keeps the focused chat focused", focusedThreadId(two) === "a");
  const one = foldToFit(layout, { width: 500, height: 600 });
  check("panes keep folding until the layout fits", shape(one) === "a|b|c" && wellFormed(one));
  check("folding never closes a chat", openThreadIds(one).length === 3 && focusedThreadId(one) === "a");
  const tiny = foldToFit(layout, { width: 200, height: 100 });
  check("a window smaller than one pane still keeps every chat", shape(tiny) === "a|b|c");
  const stacked = dropPanel(createLayout(a), b, { kind: "edge", side: "bottom" });
  check("a window that is too short folds stacked panes", shape(foldToFit(stacked, { width: 900, height: 400 })) === "a|b");
}

// New tabs
{
  const base = createLayout(a);
  const blank = newTabPanel();
  const opened = dropPanel(base, blank, { kind: "group", groupId: listGroups(base)[0].id, zone: "center" });
  check("a New tab opens as the showing tab beside the chat", shape(opened) === "a|newTab" && activePanel(listGroups(opened)[0])?.id === blank.id);
  check("a New tab in front hides the chat behind it", focusedThreadId(opened) === null && visibleThreadIds(opened).length === 0);
  const plan = sidePanel("plan");
  const filled = replacePanel(opened, blank.id, plan);
  check("picking a panel puts it in the New tab's place", shape(filled) === "a|plan" && activePanel(listGroups(filled)[0])?.id === plan.id);
  const chat = replacePanel(opened, blank.id, chatPanel("b"));
  check("picking a chat opens it in the New tab's place", shape(chat) === "a|b" && focusedThreadId(chat) === "b");
  check("a New tab keeps a pane no smaller than it was", minSize(listGroups(opened)[0]).width === minSize(listGroups(base)[0]).width);

  const sides = dropPanel(dropPanel(base, sidePanel("changes"), { kind: "edge", side: "right" }), newTabPanel(), { kind: "edge", side: "right" });
  const merged = dropPanel(sides, listPanels(sides).find(panel => panel.kind === "newTab")!, { kind: "group", groupId: groupOf(sides, listPanels(sides).find(panel => panel.kind === "changes")!).id, zone: "center" });
  check("a preset keeps a New tab beside the side panels", shape(applyPreset(merged, "single")) === "row(a, changes|newTab)");
  check("a preset keeps a New tab with the chats when there are no side panels", shape(applyPreset(opened, "columns2")) === "a|newTab");
  const onlyBlank = createLayout(newTabPanel());
  check("a preset keeps a lone New tab", shape(applyPreset(onlyBlank, "grid")) === "newTab");

  const all = { hasThread: () => true, hasProject: () => true };
  const reloaded = sanitizeLayout(JSON.parse(JSON.stringify(opened)), all);
  check("a New tab is saved and comes back", shape(reloaded) === "a|newTab" && findPanel(reloaded, blank.id)?.panel.kind === "newTab");
}

// Saved layouts
{
  let layout = createLayout(a);
  layout = dropPanel(layout, b, { kind: "group", groupId: listGroups(layout)[0].id, zone: "right" });
  layout = dropPanel(layout, c, { kind: "group", groupId: groupOf(layout, b).id, zone: "center" });
  layout = dropPanel(layout, sidePanel("changes"), { kind: "edge", side: "right" });
  // Saved as an older version did, with the side panel pinned to a chat.
  const saved = JSON.parse(JSON.stringify(layout).replace('"kind":"changes"', '"kind":"changes","threadId":"b"'));
  const all = { hasThread: () => true, hasProject: () => true };

  const restored = sanitizeLayout(saved, all);
  check("a saved layout round-trips", shape(restored) === shape(layout) && wellFormed(restored));
  check("focus survives a round-trip", restored.focusedGroupId === layout.focusedGroupId);

  const withoutB = sanitizeLayout(saved, { hasThread: id => id !== "b", hasProject: () => true });
  check("a deleted chat's pane is dropped on load", shape(withoutB) === "row(a, c, changes)" && wellFormed(withoutB));
  const changes = listPanels(withoutB).find(panel => panel.kind === "changes")!;
  check("a side panel saved pinned to a chat loads following the focused chat", changes.kind === "changes" && !("threadId" in changes));

  const goal = sidePanel("goal");
  const withGoal = dropPanel(layout, goal, { kind: "group", groupId: groupOf(layout, listPanels(layout).find(panel => panel.kind === "changes")!).id, zone: "center" });
  const reloaded = sanitizeLayout(JSON.parse(JSON.stringify(withGoal)), all);
  check("a Goal tab is saved beside Changes", shape(reloaded) === "row(a, b|c, changes|goal)" && findPanel(reloaded, goal.id)?.panel.kind === "goal");

  const onlyA = sanitizeLayout(saved, { hasThread: id => id === "a", hasProject: () => true });
  check("groups emptied on load are removed", shape(onlyA) === "row(a, changes)" && wellFormed(onlyA));

  check("garbage becomes a fresh layout", shape(sanitizeLayout("nope", all)) === "empty");
  check("an unknown version becomes a fresh layout", shape(sanitizeLayout({ ...saved, version: 9 }, all)) === "empty");
  check("a missing root becomes a fresh layout", shape(sanitizeLayout({ version: 1 }, all)) === "empty");

  const duplicated = JSON.parse(JSON.stringify(saved));
  duplicated.root.children[0].tabs.push({ id: "dup", kind: "chat", threadId: "c" });
  const deduped = sanitizeLayout(duplicated, all);
  check("a chat saved twice is restored once", wellFormed(deduped) && openThreadIds(deduped).filter(id => id === "c").length === 1);

  const badSizes = JSON.parse(JSON.stringify(saved));
  badSizes.root.sizes = [0, -1, "x"];
  check("bad saved sizes are repaired", wellFormed(sanitizeLayout(badSizes, all)));

  const staleFocus = sanitizeLayout({ ...saved, focusedGroupId: "gone", maximizedGroupId: "gone" }, all);
  check("stale focus and maximize ids are repaired", wellFormed(staleFocus) && staleFocus.maximizedGroupId === null);
  check("a chat can be found by thread after loading", findChatPanel(restored, "c") !== null);
}

// Exercise the host event through both stores, including when Plan has focus.
{
  const apply = useThreadsStore.getState().applyHostEvent;
  apply({ type: "project", project: {
    id: "p", placeName: "Place", placeId: 1, universeId: 1, identitySource: "place", createdAt: 1, lastConnectedAt: 1,
  } });
  useLayoutStore.getState().restore();
  for (const planFocused of [false, true]) {
    apply({ type: "thread", thread: { id: "a", projectId: "p", title: "A", createdAt: 1, updatedAt: 1, archived: false } });
    const plan = sidePanel("plan");
    const split = dockSidePanel(createLayout(chatPanel("a")), plan, 1400);
    useLayoutStore.getState().apply(() => planFocused ? activatePanel(split, plan.id) : split);
    apply({ type: "thread_removed", threadId: "a" });
    const next = useLayoutStore.getState().layout;
    check(`deleting the last chat keeps Plan docked (Plan focused: ${planFocused})`,
      shape(next) === "row(new:p, plan)" && next.focusedGroupId === split.focusedGroupId &&
      findPanel(next, plan.id) !== null && useThreadsStore.getState().pendingNewChat?.projectId === "p");
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
