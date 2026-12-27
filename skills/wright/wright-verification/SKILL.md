---
name: wright-verification
description: "Use for a large or open-ended request (a whole game, several systems or screens) or when the user asks you to make sure it works: worked briefs with done-when checks, a critique checklist, and evidence Wright can report as verified."
---

# Wright verification

## When to Load

A large or open-ended request (a whole game, several systems or screens, a level from scratch), and whenever the user asks for something to be tested or "make sure it works". For an ordinary feature your instructions already give the brief and the evidence rules. `wright-playtesting` has playtest recipes if a check needs one.

## Quick Reference

The routine: **brief, build, critique, prove.**

1. **Brief, before changing anything.** Put it in `update_todos`, in three parts:
   - *What:* the pieces you will build, one item each.
   - *Look:* colours, style and feel in a few words, taken from the place (`screenshot` it first) or from the user's request or reference image.
   - *Done when:* two to five checks a playtest or a screenshot can settle. "Clicking Buy with 100 coins leaves 50 and adds a Sword" is a check. "The shop works" is not.
2. **Build in steps small enough to check.** Finish one item, check it, mark it done, then start the next. Do not write five systems and test them all at the end.
3. **Critique once it is built.** Take a `screenshot` (pass `lookAt` for a build) and judge it against the brief's look and against the checklist below. Fix the worst problems, then look once more. Two rounds at most; then report what is left.
4. **Prove each done-when check** with the cheapest evidence that settles it (see `wright-playtesting`), after your last change.
5. **Report** each check as verified (with what you saw), failed, or not tested and why.

What Wright counts as evidence. A run ends with a report the user sees, built only from checks made **after the last change of each kind**:

| Work | Proven by |
| --- | --- |
| Scripts | a playtest whose output you read (`get_playtest_output` or `stop_playtest`), a snippet with `run_luau` on `"server"` or `"client"`, or acting in the playtest (`ui_click`, `send_input`, `ui_snapshot`) |
| Building | a `screenshot`, or a playtest |
| UI | a `screenshot`, or `ui_snapshot` / `ui_click` in a playtest |

A static scan (`scan_scripts`) is not proof that a script works. A playtest whose output shows errors counts as a failed check until a later clean one. If you change something after checking it, check it again.

If you try to finish with unproven work, Wright sends you back once with what is missing. Then either check it, or say plainly in your answer why it cannot be checked here (it needs two players, a purchase, a real product id). Never claim it works.

Critique checklist for a screenshot:

- Anything floating, clipping, sunk into the ground or the wrong size for a character?
- Any z-fighting: flickering or striped patches where layered faces share a plane, especially at a shallow angle?
- Default grey parts, default "Label"/"Button" text, or placeholder colours left in?
- Flat grey light: `Lighting.Ambient` left at its default, no depth or mood?
- Does it match the brief's look and the rest of the place?
- UI: clipped or overlapping text, elements under the top bar, uneven margins, low contrast, off-centre?
- UI on other screens: a screenshot shows only the Studio window's size. `ui_layout_check` lays the UI out at phone, tablet and console size and lists what is cut off, does not fit, is too small to tap or overlaps. Fix what it lists. It measures; it is not a look, so it does not count as evidence.
- Would a new player know what to do from this view?

> Example briefs, done-when checks by kind of task, and the final report: references/full.md
