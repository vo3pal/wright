---
name: wright-scripts
description: "Use when writing or changing Luau in the place: where each kind of script belongs, reading before editing, patch versus rewrite, client and server split with remotes, and acting on the diagnostics a write returns."
---

# Wright scripts

## When to Load

Any new script or system, and any edit beyond a one-line change. When the subject itself needs depth, one knowledge skill can add it: `roblox-networking` for remotes, `roblox-data` for saving, `roblox-luau-patterns` for module structure.

## Quick Reference

Where code goes:

| Code | Class | Parent |
| --- | --- | --- |
| Game rules, data, anything trusted | `Script` | `ServerScriptService` |
| Input, camera, local effects | `LocalScript` | `StarterPlayer.StarterPlayerScripts` |
| Per-character behaviour | `LocalScript` or `Script` | `StarterPlayer.StarterCharacterScripts` |
| UI behaviour | `LocalScript` | inside its `ScreenGui` |
| Shared code and config | `ModuleScript` | `ReplicatedStorage` |
| Server-only modules and secrets | `ModuleScript` | `ServerStorage` or `ServerScriptService` |
| Remotes | `RemoteEvent`, `RemoteFunction` | a folder in `ReplicatedStorage` |

A `LocalScript` in `ServerScriptService` or `Workspace` never runs. A server `Script` cannot see `LocalPlayer`.

Editing:

1. **Find it:** `grep` for the symbol, or `list_scripts`. Do not read every script.
2. **Read the part you will change** with `read_script` and a line range. Follow the file's indentation, naming and structure.
3. **Change the least:** `patch_script` with `old` copied from the read and the `new` text, or `startLine`/`endLine` for a block. Several edits to one file go in one call as `patches`.
4. **`write_script` only** when most of the file changes. **`create_script`** for a new one; write a long script in parts, creating it with the first part and appending with patches.
5. **Read what the write returned.** It includes diagnostics. Fix every error it reports before doing anything else.
6. **Run it** when behaviour matters: see `wright-playtesting`.

Rules for the code itself:

- The server decides. Clients send requests; the server validates every argument (type, range, ownership, rate) and changes state.
- `game:GetService("Name")` for services. `task.wait`, `task.spawn`, `task.delay`, never `wait` or `spawn`.
- `WaitForChild` with a timeout on the client for anything replicated; guard `nil` before indexing.
- Wrap DataStore and HTTP calls in `pcall` and handle failure.
- Disconnect connections and destroy instances you created when their owner goes away.
- One system per `ModuleScript`, required by a thin `Script` or `LocalScript`. Do not build one giant script.
- Check an API you are not sure of with `search_roblox_docs` before using it.

> Skeletons, remote validation and pitfalls: references/full.md
