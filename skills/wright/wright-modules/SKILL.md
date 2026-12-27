---
name: wright-modules
description: "Use before writing player data saving, networking or remotes, zones, top-bar buttons, tagged-part behaviour, input handling, springs, camera shake, ragdolls, hitboxes, debug panels, cleanup, timers, NPC pathfinding or admin commands: find and install the community module instead, require it correctly, and handle modules that are not in Wright's catalog."
---

# Wright modules

## When to Load

Whenever a task needs a system the community already solved well: saving player data, client-server networking, checking remote arguments, area detection, top-bar icons, one behaviour for many tagged parts, keybinds, springs, camera shake, debug panels, cleanup, timers, NPC pathfinding, an admin console, or anything a "module" exists for (ragdolls, hitboxes, hotbars). Also when the user names a module or asks for one from the DevForum.

## Quick Reference

1. **One search.** `search_modules` with a few words for the need ("save player data", "networking", "ragdoll"). It lists matching catalog modules and whether the place has them. When the catalog has nothing, the same call searches the DevForum's Community Resources and returns candidates with likes, dates and the exact install call. Do not run `search_devforum` or read threads first; pass `community` true only when the user wants options beyond the catalog.
2. **Install.** Catalog: `install_module` with the `id`. Wright fetches the pinned version, checks every byte, installs what it requires beside it, one undo step. Shared and client modules go to `ReplicatedStorage.Packages`, server-only ones (ProfileStore, Cmdr) to `ServerScriptService.Packages`.
3. **Not in the catalog:** pick the candidate with the most likes and a recent reply that fits, and use the call shown (`install_module` with `github`, or `insert_asset` with `keepScripts` for a Creator Store model). Pass `about` with one line on what it is for. The user approves it; Wright scans every script, and a flagged one must be read with `read_script` before a playtest. The install is saved to the user's own catalog, so next time its `id` installs the same files without asking.
4. **Require it as the result says.** Do not edit the module's own scripts; build on it from yours. To update, install again with `replace` true. For a GitHub module, read its main script for the API (or its thread if that is unclear).
5. **Pass on its note** (TopbarPlus's credit condition, Cmdr's admin permissions, ProfileStore needing API access in Studio) in your answer.
6. **Prove it** like any other script work: playtest the code that uses the module.

The catalog:

| id | For | Instead of |
| --- | --- | --- |
| `profilestore` | player data with session locking | raw DataStoreService saving |
| `comm` | remotes, replicated values, server calls (with `t` for checks) | hand-made RemoteEvents |
| `bytenet` | fast typed packets for heavy traffic | many RemoteEvent fires a second |
| `t` | checking what a client sent | trusting remote arguments |
| `component` | one behaviour for every tagged part | a script copied into each part |
| `input` | keybinds, gamepad, touch, preferred input | raw UserInputService handlers |
| `zoneplus` | players or parts entering and leaving areas | Touched loops over regions |
| `topbarplus` | buttons in Roblox's top bar | hand-made HUD buttons for menus |
| `spr` | spring motion for UI and parts | TweenService for bouncy motion |
| `shake` | camera shake | random CFrame jitter |
| `fusion` | reactive UI built in code | hand-wired label updates |
| `iris` | developer and debug panels | throwaway debug ScreenGuis |
| `promise`, `waitfor` | async work, waits with timeouts | nested task.spawn, infinite yields |
| `signal`, `trove`, `janitor` | custom events, cleanup | BindableEvents, disconnect lists |
| `timer` | repeating ticks (income, regen, spawns) | while-wait loops |
| `tableutil`, `option`, `streamable` | table helpers, optional values, streamed parts | hand-written loops and nil checks |
| `simplepath` | NPCs walking around obstacles | raw PathfindingService loops |
| `cmdr` | admin and debug commands | chat-command parsers |

Never paste a module's code by hand from a forum post or another site.

> Using each catalog module well, and what goes wrong: references/full.md
