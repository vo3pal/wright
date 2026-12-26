---
name: wright-ui
description: "Roblox UI in Studio: matching a screen or reference, Frame vs CanvasGroup, AnchorPoint, safe areas, responsive sizing, wiring controls and checking in play."
---

# Roblox UI in Studio

Start with the player's task and the user's brief. Inspect any reference or existing screen. Otherwise choose the look. Use art when it helps.

Edit `StarterGui`; players see a copy in `PlayerGui`. Keep text legible and controls clear of Roblox's own UI. On small screens, reflow or scroll rather than shrinking everything.

Use Scale only, including children, padding and tweens. Set `Size` explicitly. Use `UDim2.fromScale(x, y)` (`[x, 0, y, 0]`) and `UDim.new(scale, 0)`. Match `AnchorPoint` to the edge or center you pin to: top-right `[1, 0]` at `[0.98, 0, 0.02, 0]`. Size tweens expand from `AnchorPoint`; `Rotation` pivots on center.

Default to `Frame` for layout containers and subchildren. Use one `CanvasGroup` + `UICorner` on a rounded panel root when flush children (headers, scrolling lists, fills, rotated content) need curved clipping, or for whole-group `GroupTransparency`/`GroupColor3`/`UIGradient`; put a matching `UICorner` directly on full-bleed pattern `ImageLabel`s inside repeated cards. `CanvasGroup` needs `ZIndexBehavior` `"Sibling"`, always clips, prefers static sizes, and spends `QualityLevel`-capped texture memory.

Look at a `screenshot` against the brief. Use `ui_layout_check` to spot problems at other sizes, not to judge style. For interactive UI, try the control in play and confirm what changed. The reference has Studio specifics if you need them.
