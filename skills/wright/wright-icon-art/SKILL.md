---
name: wright-icon-art
description: "Use when generating, matching or judging Roblox HUD icons: inventory items, currency, pets, controls and pass badges in Wright's ink-cut vector style. Includes illustrated studies, subject prompts and a HUD-size proof."
---

# Ink-cut icons

A gem should look cut from blue paper, a peach should look round enough to bite, and both should look as if the same person inked them. This is the default art direction for **icons**, not for whole screens, backgrounds or game thumbnails.

## Quick reference

- **Draw the noun.** One object, optically centred on transparent pixels. Give a bag a handle you can see through, a key a big bow and two teeth, a peach a cleft and a leaf. No enclosing tile unless the tile *is* the object.
- **Ink in midnight navy `#040435`, even around yellow.** About 3 px around a 60 px object. Round the joins but keep the points that identify the object. Ink overlaps and holes; do not ink between every two colours.
- **Cut the light into shapes.** One saturated face, a lighter plane toward the upper left, a deeper side or lower plane. A metal edge catches a short ivory slash; a peach gets a patch of lighter skin. Neither gets a smooth plastic gradient. A close, translucent, hard-edged shadow can lift the whole cutout; no white sticker border.
- **Choose a role, not a new style.** `item` is a tangible thing with a little thickness; `sticker` is a broad control glyph read nearly head-on; `badge` is the emblem and its medal or rim. Keep the same ink, light and apparent weight across roles. Counts, prices, NEW, locks on unavailable items and countdowns are separate UI.
- **Brief the image generator in nouns.** "A squat apricot jam jar, gingham-red lid, one peach-shaped seal" is more useful than "premium shiny simulator icon". The style is added by `generate_image`. Its first icon gets a Wright-drawn study automatically in the bundled app. Do not pass a skill path as `reference`.
- **Match a set deliberately.** `find_saved_images` with `show: true` first; judge what it actually looks like. For missing icons, make and inspect one anchor. For siblings, pass the accepted PNG's bare uploads filename as `reference` with `images`. Change the subject, not the handling. No style guide is a reason to spend on an unneeded picture.
- **Give each reference a job.** `references` can mix up to five pictures. Try a player's sketch for shape, an accepted bottle for glass, a Studio screenshot for palette, and `study:item` for line weight. `find_saved_images` with `scope: "chat"` lists attachments and tool pictures by `chat:` ID. Use the actual IDs; don't invent filenames. Section 8 has the call shape.
- **Judge small.** At 32 px, can someone name it before seeing the label? At 64 px, does the material read? Look on a bright and a dark slot. If the gold reads as brown, widen the yellow face; if the keyhole closes, enlarge the hole rather than thinning the whole outline.

[Illustrated field guide](references/full.md) | [Actual-size proof: 64, 32 and 24 px](references/hud-size-proof.png)

![Three original icons at HUD size on light, violet and dark backgrounds](references/hud-size-proof.png)
