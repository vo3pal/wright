# Contributing to Wright

You don't need a paid AI account or a published Roblox game to make your first change. The browser demo uses sample chats, and the smoke tests use local fixtures.

## Where to start

- For setup help, ask in [Discord](https://discord.gg/s549gjG9F3).
- For bugs and proposals, [search open issues](https://github.com/vo3pal/wright/issues) first. If you can reproduce a bug in an empty Baseplate, include those steps rather than uploading your game.
- For a change to permissions, storage, or the Studio protocol, open an issue to discuss the behavior before implementing it.
- For a security concern, [report it privately](SECURITY.md).

Follow the [code of conduct](CODE_OF_CONDUCT.md) in issues, reviews, and chat.

## Run a development copy

You only need **Node.js 22.19+** to work on the host, agent, or React UI and run the full test suite (**no API keys, Roblox Studio, or Rust required**).

Fork the repository, clone your fork, and create a branch:

```powershell
npm ci
npm --prefix app ci
npm test
```

To preview and edit the UI with sample chats (no Studio connection needed):

```powershell
npm run dev:ui
```

Then open [http://127.0.0.1:1420/?demo=1&plan=1](http://127.0.0.1:1420/?demo=1&plan=1) and press `Ctrl+Shift+P` to inspect the sample plan. For the full desktop app, install the [Windows build prerequisites](README.md#build-from-source), then run `npm run plugin:build` and `npm run dev:desktop`.

| Area | Where to work |
| --- | --- |
| Agent, providers, and tools | `src/agent`, `src/providers`, `src/tools` |
| Desktop interface and native commands | `app/src`, `app/src-tauri` |
| Studio connection and plugin | `src/bridge`, `plugin/src` |
| Wright's own agent guides | `skills/wright` |

Keep message formats in sync across the host, desktop, and plugin. Don't hand-edit `skills/roblox-brain`: it is pinned to an upstream version (`npm test -- skills` verifies the hashes). Credit any redistributable third-party additions in [the notices](THIRD_PARTY_NOTICES.md).

## Check your work

Run only what matches the files you changed:

| What you changed | Commands to run |
| --- | --- |
| Any TypeScript (`src/` or `app/src/`) | `npm run typecheck`, `npm run app:typecheck`, `npm test` |
| Focused iteration on one area | `npm test -- agent bridge` (filters by test group name) |
| Frontend UI (`app/src/`) | `npm run app:build` + include a screenshot from `?demo=1` |
| Studio plugin (`plugin/src/`) | `npm run test:plugin` (Lune 0.10.5) and `npm run plugin:build` (Rojo 7.7.0) |
| Desktop Rust (`app/src-tauri/`) | Close Wright, run `npm run plugin:build`, `npm run build:sidecar`, `npm run app:build`, then `cargo test --locked --manifest-path app/src-tauri/Cargo.toml` |

Register new smoke suites in both `package.json` and `scripts/run-tests.mjs`. Live probes (`live-*`) are not part of the default suite; some start playtests, modify a place, or use a paid model allowance, so read the script first.

## Open a pull request

Keep the change focused. Describe what a user sees before and after, link the issue, and list what you tested, including anything you couldn't run. Leave out local settings, credentials, personal chats, and generated builds. Contributions to Wright's code use the project's [Apache License 2.0](LICENSE).
