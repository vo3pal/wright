# Changelog

## 0.1.3 - 2026-12-27

### Added

- Edit-mode `run_luau` guard that catches unyielded Terrain voxel loops (`WriteVoxels`, `Fill*`, etc.) before they can freeze Roblox Studio or trigger "plugin is not responding".
- Main-thread stall detection and progress reporting for `run_luau` snippets in Studio, warning when a snippet blocks Studio's main thread without yielding.
- Script diagnostics warning for Terrain voxel operations inside loops without `task.wait()` yields, plus updated `wright-building` guidance for cooperative chunked terrain and bulk builds.

### Fixed

- Added cooperative frame slicing to Studio batch edits and UI tree creation so large multi-instance builds stay responsive without stalling Studio.

## 0.1.2 - 2026-12-26

First public open-source release of Wright for Windows x64 and Roblox Studio.

### Added

- Keep game design notes beside a chat in the Plan panel. Choose which notes Wright should read as context.
- Preview **Rewind** from a message or use **Revert** to undo supported Studio changes while keeping the conversation. The preview identifies changes that can't be undone.
- Search across chat titles, full message content (with highlighted excerpts), and Studio projects in the `Ctrl+K` switcher.
- First-run setup with a live **Preferences** step (Dark/Light theme, spacing density, and Studio edit approval mode), guided provider and Studio plugin setup, an optional visual guide for Roblox Studio's built-in MCP generators (3D meshes, PBR materials, animations), and optional Roblox Cloud setup.
- In-app version checks, one-click updates, and cancelable sign-in for Claude Code and Antigravity CLIs.
- Smooth mid-generation follow-ups (`Ctrl+Enter` while a run is active) that show your message immediately and hand off cleanly at the end of the current iteration across both native and CLI providers.
- Dictate messages locally in English. Wright downloads the speech model separately.
- Connect Roblox Cloud to read reports for selected experiences, upload assets, and manage passes and developer products. Uploads and shop changes require separate approval.
- Record client frames and server ticks in playtests. Inspect script CPU, memory, retained instances, and MicroProfiler scopes, then compare captures against a baseline.
- Per-user Windows installer (`npm run build:installer`) packaging Wright, the Node host, Studio plugin **1.0.0** (`Wright.rbxmx`, with automatic migration from legacy `AIAgentBridge.rbxmx`), bundled skills, and license notices.
- Signed automatic updates from GitHub Releases with an update pill in the main chat header (`Update available`, live download progress `Updating XX%`, and `Restart to update vX.Y.Z`), automatic Studio plugin updating for installed plugins, and an auto-update toggle (on by default) in **Settings > Advanced**.
- Packaged installation verification (`npm run test:packaged-host -- --installed "<Wright install folder>"`).

### Changed

- Faster, flicker-free desktop startup with a pre-JS splash screen, background host spawning with command queueing, V8 compile caching, deferred Roblox docs index warm-up, and lazy-loaded syntax highlighting.
- Redesigned the Wright Status DockWidget in Roblox Studio with a live connection badge, status card, and quick connect/reconnect controls, while deferring widget creation so Studio connects faster on startup.
- Upgraded the desktop UI with a deeper neutral canvas, streamlined window chrome and place/chat breadcrumb header, refined menus and tooltips, and sharper visual separation across split panes.
- Built-in providers resolve their default model and reasoning metadata dynamically from each provider's live model catalog rather than hardcoding legacy model IDs.
- Reworked Roblox Studio detection, connection handling, place identity, publish adoption, and name resolution. Wright connects to one Studio window at a time while keeping the composer stable across playtests.
- Published games keep their own sidebar groups, unpublished places stay neatly grouped, and new chats automatically receive concise titles.
- Guided Wright to report concrete root causes, edit locations, and verification details when finishing tasks.
- Roblox UI design follows the request or reference rather than a fixed screen style. Layout warnings help find usability issues without requiring decorative changes.

### Fixed

- Hardened Roblox Studio plugin reference resolution, script indexing, serialization, capture tools, module tools, and Luau execution with expanded plugin regression tests.
- Automatically grant WebView2 clipboard read (right-click Paste) and microphone permissions for Wright's own pages only, preventing browser-style permission prompts and recovering from prior blocks.
- Fixed a playtest stop confirmation race when the Studio edit session reconnects early.
- Opening a published place before Studio finishes loading its ID no longer leaves chats filed under an unpublished name, and starting a playtest no longer moves those chats.
- Improved ChatGPT and Roblox OAuth sign-in reliability and Roblox Studio version discovery on Windows.
