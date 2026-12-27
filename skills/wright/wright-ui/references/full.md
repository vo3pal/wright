# Roblox UI field notes

## 1. Matching and editing

If the user supplies a reference, notice what they want to borrow: it might be the composition, the typography, or just the way an item is selected. Preserve the parts they didn't ask to change. For an existing interface, `get_properties_tree` on its container shows the constraints, layouts and styling that a screenshot can't explain. Edit that container instead of adding a second copy over it.

`create_ui_tree` can make a static group; `run_luau` in edit mode can use helpers for repeated elements. An example of a layout primitive, not a screen template:

```json
{"tree":{"class":"ScrollingFrame","name":"Entries","props":{"Size":[1,0,1,0],"CanvasSize":[0,0,0,0],"AutomaticCanvasSize":"Y"},"children":[{"class":"UIListLayout","name":"Rows","props":{"SortOrder":"LayoutOrder"}}]}}
```

## 2. Frame vs CanvasGroup

Default to `Frame` for layout wrappers, full-screen HUD layers, internal subchildren and containers that resize (`AutomaticSize`, viewport scale changes, size tweens). `Frame` draws directly without an offscreen texture. With `ClipsDescendants = true`, a `Frame` clips descendants (including rotated children) to its rectangle, but does **not** clip children to rounded corners (`UICorner`) or to a rotated container itself.

Use a single `CanvasGroup` + `UICorner` on a rounded panel or modal root (keeping its internal subchildren as `Frame`s) when the subtree needs to render as one flattened group:
- **Curved or rotated clipping:** a plain `Frame` with `UICorner` lets flush children—a top header bar, `ScrollingFrame` rows, progress fills or rotated shapes—poke square corners outside the panel's curved outline. One `CanvasGroup` + `UICorner` on the panel root clips them cleanly.
- **Group fade or tint:** tweening `GroupTransparency` or `GroupColor3` on overlapping children as one piece (such as modal transitions or reduced-motion fades) without children bleeding through each other.
- **Whole-group gradient:** applying a `UIGradient` across the entire rendered subtree.

For repeated rounded item cards or buttons in a list:
- **Full-bleed pattern or texture overlays:** if a child `ImageLabel` (dots, stripes, halftone, gloss) fills the card and pokes past its rounded corners, put a `UICorner` with the same `CornerRadius` directly on that `ImageLabel`. That rounds the texture cleanly with zero `CanvasGroup` texture memory cost.
- **Partial flush sub-elements:** only use a `CanvasGroup` on a card when partial/offset children must clip to its curve, and avoid stacking dozens of visible or nested `CanvasGroup`s at once.

Documented `CanvasGroup` limits to account for:
- **Requires `Sibling` z-order:** the ancestor `LayerCollector` (`ScreenGui`, `SurfaceGui` or `BillboardGui`) must have `ZIndexBehavior` set to `"Sibling"`, or descendants will not flatten into a group texture.
- **Always clips:** `ClipsDescendants` is always `true`. Outer `UIStroke` borders, drop shadows (`UIShadow`) or overhanging controls outside the box are clipped; inset content or place outer strokes/shadows on a wrapping `Frame`.
- **Texture memory and quality:** each `CanvasGroup` allocates offscreen texture memory (capped at 1024×1024 per group), and both texture resolution and total memory are bounded by the client's `Enum.QualityLevel`. Low graphics settings can downscale and soften text inside a `CanvasGroup`, and exceeding the memory cap makes it render blank.
- **Static sizes:** keep `CanvasGroup` at a static `Size`; resizing allocates a new texture.

## 3. AnchorPoint and alignment

`AnchorPoint` (`Vector2`, `[x, y]` in JSON, default `[0, 0]` top-left) picks which point inside a `GuiObject` (as a `0` to `1` fraction of its own `AbsoluteSize`) its `Position` places and its `Size` expands from.

Match `AnchorPoint` to the corner, edge or center you want to pin to so the element stays aligned across screen sizes, `UIScale` and `AutomaticSize` without fragile `-halfWidth` pixel math:

| Placement | `AnchorPoint` | `Position` (2% inset) | Typical use |
| --- | --- | --- | --- |
| Center | `[0.5, 0.5]` | `[0.5, 0, 0.5, 0]` | Modals, dialogs, popups, center-tweened buttons |
| Top-center | `[0.5, 0]` | `[0.5, 0, 0.02, 0]` | Round timers, boss bars, banners |
| Bottom-center | `[0.5, 1]` | `[0.5, 0, 0.98, 0]` | Hotbars, action bars, prompts |
| Top-right | `[1, 0]` | `[0.98, 0, 0.02, 0]` | Currency HUD, top-right controls |
| Bottom-right | `[1, 1]` | `[0.98, 0, 0.98, 0]` | Bottom-right HUD clusters |
| Bottom-left | `[0, 1]` | `[0.02, 0, 0.98, 0]` | Health/stamina bars, status badges |
| Left-center | `[0, 0.5]` | `[0.02, 0, 0.5, 0]` | Left button rails, left-pinned header icons |
| Right-center | `[1, 0.5]` | `[0.98, 0, 0.5, 0]` | Right button rails, right-pinned close/action buttons in a header |

How `AnchorPoint` interacts with sizing, animation and layouts:
- **Growth and tweens:** `Size` changes, `AutomaticSize` and `TweenService` size tweens expand away from `AnchorPoint`. Use `[0.5, 0.5]` so a modal pop-in or button hover/press scales symmetrically from its center; use `[1, 0.5]` on a right-pinned `AutomaticSize` `"X"` pill (like a coin counter) so wider numbers grow leftward instead of pushing off-screen; use `[0, 0.5]` on a progress bar fill so it grows rightward from the left edge.
- **Rotation exception:** `GuiObject.Rotation` always pivots around the element's center (`[0.5, 0.5]`), regardless of `AnchorPoint`.
- **Layout override:** `UIListLayout`, `UIGridLayout` and `UITableLayout` control sibling placement (`HorizontalAlignment`/`VerticalAlignment`) and override sibling `Position`/`AnchorPoint`. To center-tween a button's `Size` inside a list or grid, place it with `AnchorPoint` `[0.5, 0.5]` and `Position` `[0.5, 0, 0.5, 0]` inside a layout slot `Frame`.

## 4. Safe areas and sizing

Roblox's top bar, expanded chat, player list and touch controls can cover a HUD even when the Studio edit view looks clear. Use the ScreenGui's `ScreenInsets` for interactive content; a full-bleed backdrop can live separately. A `SurfaceGui` on a part and a `BillboardGui` in the world need a check from the player's camera rather than a screen-edge check.

Use Scale only. Set each `GuiObject.Size` explicitly, including children. Divide reference dimensions by the immediate parent's dimensions: a 760 by 504 panel in a 1520 by 840 parent uses `UDim2.fromScale(0.5, 0.6)`. Keep offsets zero for positions, tween targets, canvas and grid sizing, padding and corners. Use `UIAspectRatioConstraint` to preserve proportions. If a grid runs out of width, try fewer columns; if a list runs out of height, scroll. Inspect long labels, too.

## 5. Wiring controls

Connect `GuiButton.Activated` in a `LocalScript` for mouse, touch and gamepad. Keep purchases, rewards and inventory changes on the server: a click requests an action; the server validates it and returns the result. Change existing scripts with the script tools, so the user can see the diff.

## 6. Checking the result

Take a `screenshot` that includes the UI. `ui_layout_check` measures a static copy at several sizes, so it can find a clipped label the picture missed, but cannot see what a client script moves or resizes. Check a questionable finding in play before changing the design. `ui_snapshot` and `ui_click` can confirm a button is present and responds; verify the resulting state rather than just the click, then `stop_playtest`.
