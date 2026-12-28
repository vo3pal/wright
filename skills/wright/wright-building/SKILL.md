---
name: wright-building
description: "Use when building or arranging 3D things in the place (maps, rooms, obbies, props, signs, lighting): real scale in studs, placement maths that avoids z-fighting, bulk creation, and checking the result with a framed screenshot."
---

# Wright building

## When to Load

Creating or moving parts and models. `roblox-building` adds depth for large maps, generated assets or streaming, and `roblox-lighting` for mood and atmosphere, when those are the task.

## Quick Reference

Work in this order:

1. **Look at what is there.** `get_tree` on `Workspace` (depth 2), and `get_properties` with `["__transform","Size"]` on anything you will build against. Find the spawn and the ground height.
2. **Decide size and position in studs before creating anything**, using the scale table. State the footprint.
3. **Create a container first** (a `Model` or `Folder` with a clear name), then the parts inside it.
4. **Build in bulk:** `multi` for tens of parts, `run_luau` for hundreds, terrain or maths layouts; in heavy loops (and modules), chunk and `task.wait()` every ~16 ms.
5. **Look and measure:** `screenshot` with `lookAt` set to the container; it also reports z-fighting in it. `find_z_fighting` lists every pair with the move that fixes it: apply them and check again until it lists nothing. Fix what looks wrong, look once more.

A prop that parts cannot make convincingly (a creature, a vehicle, a detailed chest) comes from the Creator Store or, when `generate_mesh` is among your tools, from Roblox's generator: load `wright-assets`.

Scale (a character is about 5 studs tall and 2 wide):

| Thing | Studs |
| --- | --- |
| Doorway | 4 to 5 wide, 7 to 8 tall |
| Room ceiling | 10 to 14 |
| Corridor width | 6 to 10 |
| Stair step | 0.6 to 1 rise (above 1.2 characters hop), 2 to 3 run |
| Jump that feels easy | gap up to 6, rise up to 4 |
| Jump at the limit | gap about 8, rise about 7 |
| Walk speed | 16 studs per second |

Placement maths:

- `Position` is the centre of a part. Its top is `y + Size.y / 2`.
- To stand part B on part A: `B.y = A.y + A.Size.y / 2 + B.Size.y / 2`.
- A floor of thickness 1 whose top is at height 0 has `Position.y = -0.5`.
- Structural parts that touch meet exactly at the boundary: no volume overlap, no gap. Hidden contact faces are fine; overlapping visible faces in one plane z-fight.
- Forward is local -Z. Use `transform_instance` with `lookAt` to face something; do not guess angles.

No z-fighting:

- Z-fighting is visible faces overlapping in the same plane and facing the same way: duplicated parts, flush surface skins, trim copied from its wall. Edge-only contact and buried contact faces are safe.
- Painted detail belongs in a Decal, Texture or SurfaceGui. Physical detail keeps its visible face at least 0.01 studs off the base plane (about 0.02 for thin detail), with side faces inset or otherwise clear of the base's side faces. A flush colour patch is safe only when it replaces the surface edge-to-edge rather than lying on top of it.
- For a raised horizontal detail, choose its visible top first: `Position.y = baseTop + relief - Size.y / 2` (floor top 0, relief 0.02, thickness 0.1 gives `Position.y = -0.03`). Burying the rest is fine when hidden; do not float the layer. If a screenshot shows flicker or stripes, move or resize one layer; never cover it with another coplanar layer.

On every static part: `Anchored: true`, a real `Name`, an explicit `Material` and `Color`. Unanchored parts fall when the game runs. Decorative parts nobody touches get `CanCollide: false`.

Light it before adding detail: `Lighting.Ambient` and `OutdoorAmbient` are never left default grey (tint them toward the sky or mood colour), an outdoor build gets an `Atmosphere`, and `Bloom` is only for lamps and neon. Values and how to read a reference's light: references/full.md section 9.

What to look for in the screenshot: floating or sunken parts, z-fighting flicker or stripes, gaps and overlaps at joints, wrong facing, default grey plastic left in, flat grey lighting with no depth, scale that is off beside the spawn, and the build being where the player will actually see it.

> Recipes for rooms, stairs, obbies, signs and lights: references/full.md
