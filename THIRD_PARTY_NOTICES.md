# Third-party notices

Wright's own code and art are licensed under the Apache License 2.0 (see `LICENSE`; attribution notices are in `NOTICE`). This does not relicense third-party artwork, fonts, trademarks or dependencies.

## Roblox Studio MCP foundations

Wright's Roblox Studio integration builds heavily on the work of both projects below. We thank their authors and contributors for laying the foundation for Wright's Studio tools.

- [Chrrxs/robloxstudio-mcp](https://github.com/Chrrxs/robloxstudio-mcp) ([license](https://github.com/Chrrxs/robloxstudio-mcp/blob/main/LICENSE))
- [boshyxd/robloxstudio-mcp](https://github.com/boshyxd/robloxstudio-mcp) ([license](https://github.com/boshyxd/robloxstudio-mcp/blob/main/LICENSE))

Both projects publish the same copyright and license notice, reproduced here for both:

```text
MIT License

Copyright (c) 2025

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Desktop artwork

**Vanilla 3 class icons** by Daniel P H Fox ([original Studio icon pack](https://dphfox.itch.io/vanilla-3-for-roblox-studio)). Wright uses the dark, 200% variant in `app/public/class-icons/` to identify Roblox instances. These PNGs are not covered by Wright's Apache license.

## Content shipped in this repository

### roblox-brain

- What: the Markdown skills under `skills/roblox-brain/` (27 skills in the `core`, `gameplay`, `design` and `tools` libraries).
- Source: https://github.com/TabooHarmony/roblox-brain
- Version: commit `ceee4aaa5004502e2a51d78b3c33bba44d84742b`, recorded with a hash of every file in `skills/roblox-brain/VENDOR.json`.
- Licence: MIT, Copyright (c) 2026 TabooHarmony. The full text ships as `skills/roblox-brain/LICENSE`.
- Changes: none to the files that are included. Two upstream skills are left out (`roblox-studio-mcp`, which describes another tool set, and `roblox-collaboration-mode`, whose job Wright's access modes do). Line endings are normalised to LF.
- Updating: change `COMMIT` in `scripts/vendor-skills.mjs`, run `npm run skills:vendor`, and review the diff. `npm test -- skills` fails if the copy and the manifest disagree.

The skills under `skills/wright/` are written for Wright and are part of it.

### Roblox LibMP

- The Studio plugin includes the unmodified [LibMP 1.1 Luau release](https://github.com/Roblox/libmp/releases/download/1.1/LibMP.luau) as `plugin/vendor/LibMP.luau` (SHA-256 `236fea082f323facd08109f9fd6dab70350bd0cc69617e07cc194778415a0bb8`). It loads on request, never into the game.
- LibMP is MIT licensed, Copyright (c) 2026 Roblox Corporation. Full license texts including FlatBuffers (Apache-2.0), LZ4 (BSD-2-Clause) and the Spider Luau runtime (MPL-2.0), and the source links, ship in `plugin/vendor/LibMPLicenses.txt` and the plugin's `LibMPLicenses` StringValue.

### Icon art direction (visual references, not shipped art)

- The two sharp icon sheets supplied as style examples are previews of [Free Icon Pack by gvesster](https://gvesster.itch.io/free-icon-pack). The illustrated guide links to the author's previews and describes their palette and drawing technique. The other supplied images informed the HUD-size and presentation notes.
- The source previews and game screenshots are not bundled, extracted as icons, or sent by Wright as its default generation references. The lantern, turn arrow, comet medal and size proof in `skills/wright/wright-icon-art/references/` are original Wright illustrations under the repository's Apache licence.

### roblox-ai (ideas, no copied files)

- What: ideas adapted into Wright's own words and code. The lighting and step heights in `wright-building` and earlier reference-reading and sizing notes in `wright-ui` drew on its `docs/lighting.md`, `docs/scale.md` and `agents/core-prompt.md`. The main-colour lists for attached and saved pictures (`src/tools/images/palette.ts`) follow its `palette` command, with Wright's own median cut in place of its Pillow code.
- Source: https://github.com/isaiahagi/roblox-ai
- Licence: MIT, Copyright (c) 2026 Isaiah Boyd.
- Not used: the library's game art, interface captures and creator posts belong to their creators and are not included or downloaded by Wright.

## Community modules (pointers, not copies)

`src/tools/modules/catalog.json` names community modules that Wright can install into a user's place: ProfileStore (Apache-2.0), ZonePlus (MIT), TopbarPlus (MPL-2.0 with a credit condition), Promise (MIT), Signal, Trove, Timer, Option, Symbol, Comm, Component, Input, TableUtil, WaitFor, Streamable and Shake from RbxUtil (MIT), Janitor (MIT), SimplePath (MIT), Cmdr (MIT), ByteNet (MIT), t (MIT), spr (MIT), Fusion (MIT) and Iris (MIT). The catalog holds each repository's address, a pinned commit and file hashes; it contains none of their code. When a user installs one, Wright downloads it from the author's repository at that commit, checks every byte, and puts a copy of the module's licence in the place beside it (`Packages/_Licenses`). Each module stays under its own licence.

## Downloaded separately (not shipped)

Dictation uses the Moonshine v2 Small Streaming speech model for English, by Moonshine AI, under the MIT licence (https://github.com/moonshine-ai/moonshine). It is neither in this repository nor in the installer. With the voice button and automatic downloads enabled (the defaults), Wright downloads the missing model shortly after startup from the author's server (`download.moonshine.ai`) and checks every file against a pinned SHA-256 (`MODEL_FILES` in `app/src-tauri/src/voice_engine.rs`).

## Libraries

Wright's host and app are built from npm and Cargo packages, each under its own licence, listed in `package.json`, `app/package.json` and `app/src-tauri/Cargo.toml` with exact versions in the lock files. Among them, added for features in this repository's recent history:

- `jpeg-js` (BSD-3-Clause): encodes Studio screenshots.
- Geist and Geist Mono (SIL Open Font License 1.1), and Lucide React (ISC and MIT): the installed app includes their notices under `licenses/`.
- The model picker uses SVG marks distributed by [LobeHub Icons](https://github.com/lobehub/lobe-icons) (MIT). Provider names and logos remain their owners' trademarks.
- CodeMirror 6 (`@codemirror/*`, `@lezer/*`; MIT, Copyright (C) Marijn Haverbeke and others): the plan's note editor and, in the host, the change sets that keep a note in step between its writers. The Live Preview layer over it (`app/src/features/plan/livePreview.ts`) is Wright's own.
- `transcribe-rs` (MIT, Copyright (c) 2025 Ilya Stupakov, as its licence file reads) and `ort` / `ort-sys` (MIT or Apache-2.0, Copyright (c) pyke.io and Nicolas Bigaouette): the speech engine behind dictation. `ort` links ONNX Runtime (MIT, Copyright (c) Microsoft Corporation) into the desktop program. The installed app includes the three notices under `licenses/`. `app/src-tauri/vendor/ort-sys/` vendors `ort-sys` 2.0.0-rc.13 with upstream `pykeio/ort` Cargo 1.95+ build-directory fixes (`eed56816`, `b5e36914`) applied in `build/dynamic_link.rs`.

The desktop build ships an unmodified Node.js runtime with its licence file (`node-LICENSE.txt`).
