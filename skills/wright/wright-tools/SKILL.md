---
name: wright-tools
description: "Use when a call failed or was rejected, when the right tool or value format is unclear, or before mass creation: picking the Studio tool, batching work, value formats, and recovering from errors."
---

# Wright tools

## When to Load

A failed or rejected call, doubt about which tool or value format fits, or mass creation. Ordinary multi-step work does not need it: your instructions cover the routine.

## Quick Reference

Pick the narrowest tool that answers the question or makes the change.

| Need | Tool |
| --- | --- |
| What exists under a parent | `get_tree` (shape), `get_children` (exact, one level), `list_scripts` (scripts only) |
| Values of one instance | `get_properties` (ask for `__transform` for position and facing) |
| Values of a group or a UI | `get_properties_tree`, one call instead of many |
| Where code mentions something | `grep`, then `read_script` around the hit |
| One new instance | `create_instance` |
| Large or detailed UI, repeated cards or rows | `run_luau` in edit mode |
| Small static UI, or no `run_luau` available | `create_ui_tree`, one panel at a time for larger screens |
| A few instance changes that must all succeed | `batch_ops` (atomic, rolls back) |
| Many objects, loops, steps that use earlier results | `multi` (JavaScript calling the tools) |
| Maths-heavy bulk builds, terrain, tags, ad-hoc queries | `run_luau` |
| Move or rotate a part or model | `transform_instance` (use `lookAt` to face a point) |
| Script changes | `create_script`, `patch_script`, `write_script`; never set Source with `run_luau` |
| How it looks | `screenshot`; what is on screen: `ui_snapshot` |
| Whether it runs | `start_playtest`, act, observe, `stop_playtest` |

Rules that prevent most failures:

- Read once, then act. Scope every read to the relevant parent with a small depth; follow `nextCursor` instead of raising limits.
- Use the path a tool returned. Do not build a path by guessing; duplicate names get a canonical path only the tool knows.
- Send independent reads together in one turn. Writes run in the order sent.
- After an error, read it and change something. Never resend the same arguments. "Instance not found": list the parent with `get_children`. Rejected arguments: fix the named field using the tool's example.
- An indeterminate result (timeout, disconnect) may have applied. Inspect the target before retrying.
- A successful write already returns what it did. Do not re-read just to confirm it.
- Tools change the edit place. During a playtest, edit tools are refused: stop the playtest, edit, start again.

Undo: each tool call is one undo step, `batch_ops` is one step for the whole batch, `multi` is one step per inner call, and a failed `run_luau` undoes everything it did.

> Recipes, value formats and the failure table: references/full.md
