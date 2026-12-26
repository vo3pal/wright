<p align="center">
  <img src="app/src-tauri/icons/icon.png" width="88" alt="">
</p>
<h1 align="center">Wright</h1>
<p align="center"><strong>An open-source AI coding agent for Roblox Studio.</strong></p>
<p align="center">
  <a href="https://github.com/vo3pal/wright/actions/workflows/ci.yml"><img src="https://github.com/vo3pal/wright/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/vo3pal/wright/releases"><img src="https://img.shields.io/github/downloads/vo3pal/wright/total?color=brightgreen" alt="Total release downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache 2.0"></a>
  <a href="https://discord.gg/s549gjG9F3"><img src="https://img.shields.io/badge/Discord-join%20chat-5865F2?logo=discord&amp;logoColor=white" alt="Join the Wright Discord"></a>
</p>
<p align="center">
  <a href="https://vo3pal.dev/wright/">Website</a> &nbsp;&middot;&nbsp;
  <a href="#get-started">Get started</a> &nbsp;&middot;&nbsp;
  <a href="#choose-a-provider">Providers</a> &nbsp;&middot;&nbsp;
  <a href="#build-from-source">Build from source</a> &nbsp;&middot;&nbsp;
  <a href="CHANGELOG.md">Changelog</a> &nbsp;&middot;&nbsp;
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

Open a place in Studio and tell Wright what you want to change. It can read the scripts behind a broken checkpoint, edit the Luau, then walk a character through the checkpoint in a playtest. You can follow each step, review the changes, and decide what to keep.

> [!NOTE]
> **Early beta:** Wright is a personal project in early beta. Expect bugs, rough edges, and rapid changes. Keep backups of places you care about, and feel free to [open an issue](https://github.com/vo3pal/wright/issues/new/choose) or share feedback in [Discord](https://discord.gg/s549gjG9F3).

![Wright desktop app verifying a live Studio playtest and tasks beside game design notes in the Plan panel](.github/assets/wright.png)

## Get started

You'll need **Windows x64**, [Roblox Studio](https://create.roblox.com/docs/studio/setup), and a [model provider](#choose-a-provider).

Download the latest Windows installer (`Wright_0.1.1_x64-setup.exe`) and its `SHA256SUMS.txt` from [GitHub Releases](https://github.com/vo3pal/wright/releases/latest), or [build Wright from source](#build-from-source).

1. **Connect your AI.** Open Wright and choose a provider during setup or in **Settings > Providers**.
2. **Connect Studio.** Choose **Install plugin** in Wright. Save your work, restart Studio, and open a new Baseplate. Check that Wright shows the right place.
3. **Try a small change.** Select **Ask first** and send this prompt:

   > Add a blue button that says "Clicks: 0". Each click should count up by one. Start a playtest, click it three times, and show me the result.

Review the proposed changes, then check the screenshot for **Clicks: 3**. If the count is wrong, ask Wright to check the client output and try again.

<details>
<summary>Installer verification, updates, and connection help</summary>

The installer includes the Studio plugin and Node runtime. You don't need Node, Rust, or Rojo to run the installed app. Before running setup, compare the hash with the one on the release page, substituting the downloaded filename:

```powershell
Get-FileHash .\Wright_0.1.1_x64-setup.exe -Algorithm SHA256
```

The installer is unsigned, so SmartScreen may show **Windows protected your PC**. Only use **More info > Run anyway** if you trust the release and the hash matches. Otherwise cancel.

If Wright doesn't connect, check that the plugin is enabled in Studio's **Plugins** toolbar.

Wright checks for signed updates from GitHub Releases automatically (configurable in **Settings > Advanced**), prompts to restart when ready, and automatically updates an already-installed Studio plugin when Wright updates. You can also update manually by closing Wright and running the next installer. For a connection problem, check the plugin's status, restart Studio after an update, and use **Settings > Advanced** for diagnostics. Review any exported bundle before sharing it in a [GitHub issue](https://github.com/vo3pal/wright/issues); never attach credentials or your whole data directory.

</details>

## What to try next

| Task | Ask Wright |
| --- | --- |
| Explore an unfamiliar place | "Trace what happens when a player touches the finish line. Where does the server award coins?" |
| Plan a feature | "Plan a five-minute survival round. Write down what resets between rounds and what players keep." |
| Build UI from a reference | "Use this sketch for the shop. Check whether the buy button fits on a phone." |
| Debug multiplayer behavior | "My sprint animation plays locally but nobody else sees it. Check the client and server scripts." |
| Profile a slow scene | "Compare frame times before and after the storm starts. Which scripts get busier?" |

Start in **Read only** to explore without editing, or **Plan** to work out the design first. **Ask first** pauses before each change. **Auto** asks before irreversible actions, while **Full auto** still asks before Roblox Cloud uploads and shop changes.

Use **Revert** to undo supported Studio changes without losing the conversation. **Rewind** lets you return to an earlier message. Check the preview for anything Wright can't undo, and keep a backup of important places. Press `Ctrl+K` at any time to search across chat titles, message content, and Studio projects.

## Choose a provider

| Connection | Options |
| --- | --- |
| Sign in from Wright | ChatGPT |
| Use a signed-in CLI | Claude Code or Antigravity |
| Bring an API key | OpenAI, Anthropic, Gemini, OpenRouter, Z.AI, Kimi, DeepSeek |
| Configure an endpoint | OpenAI-compatible servers |

Your provider's billing and usage limits apply. Connecting a model is separate from signing in to Roblox. You can build and playtest in Studio without linking Roblox Cloud.

## Roblox Cloud

Sign in with **your own Roblox account** and choose which experiences Wright can access. Wright uses its built-in OAuth registration, so you don't need to create an app or supply a Roblox API key. This is optional: link a published experience to ask about player retention, compare sales, or manage passes and developer products.

<details>
<summary>Connect an experience, read reports, and approve shop changes</summary>

Choose **Sign in with Roblox** during setup or in **Settings > Extensions > Roblox Cloud**. Select the experiences you want to share on Roblox. If you linked a read-only account in an earlier version, choose **Sign in again** to authorize uploads and shop changes. With the published game open in Studio, choose **Allow reports** to share its reports and listings with your AI.

Try "How did daily players change over the last seven complete days?" or "Where do players leave my onboarding funnel?" Wright sends requested summaries to the selected AI and saves the answers and chart data in chat history. Revenue is reported Robux, not a payout. Feedback reports and votes are not individual written reviews.

Keep the matching game open in Studio edit mode for changes. Wright sends the approved files directly to Roblox Cloud, including icons for passes and developer products. No API key, Studio MCP server or folder permission is needed. Uploads go to the verified game owner. Each upload and shop change asks separately, even in Full auto. New listings start off sale. Test the reward and publish the code before approving sales.

Try "Which passes have free trials?", "Check VIP for permanent trial rewards before enabling trials", or "Compare subscription cancellations by platform this month." Wright can toggle pass trials and managed pricing for passes and developer products. Taking an item off sale does not delete it or revoke purchases.

Subscription sales, cancellations and estimated revenue use the analytics permission. Roblox sign-in does not support the subscription catalog. For listings, activation, billing and renewals, use **Creator Dashboard > Monetization > Subscriptions**. Wright can help draft the listing and wire server-side perks using its `EXP-` ID.

For read-only questions with Studio closed, choose **Sign in with Roblox** and select a saved game.

</details>

<details>
<summary>For developers only: use a separate OAuth registration for a fork</summary>

For a separate [Roblox OAuth registration](https://create.roblox.com/docs/cloud/auth/oauth2-registration), override `WRIGHT_ROBLOX_CLIENT_ID` with the public numeric ID before building or starting Wright. Never supply a client secret. Register `http://localhost:48762/roblox/callback` for development and `wright-roblox://oauth/callback` for release, with `openid profile universe:read universe.analytics:read game-pass:read game-pass:write developer-product:read developer-product:write asset:read asset:write`. Private apps are limited to 10 unique users pending Roblox review.

</details>

## Build from source

Install Git, Node.js 22.19+ with npm, the stable MSVC Rust toolchain, Visual Studio Build Tools with **Desktop development with C++** and the Windows SDK, and the Microsoft Edge WebView2 runtime. Install Rojo 7.7.0 on PATH (or install Aftman and run `aftman install` in the checkout to use the pinned version). No provider sign-in, `.env` or running Studio is needed to build.

```powershell
git clone https://github.com/vo3pal/wright.git
cd wright
npm ci
npm --prefix app ci
npm run build:installer
```

The command builds the Studio plugin, bundles the host with the builder's unmodified Node runtime, builds the frontend, and produces an NSIS installer under `app/src-tauri/target/release/bundle/nsis/`. If Node's distribution license is not beside the runtime, set `WRIGHT_NODE_LICENSE` to the LICENSE file from that exact Node release.

For development, run `npm run plugin:build` then `npm run dev:desktop`. To build without an installer, run `npm run build:desktop`, then `npm run start:desktop`. `npm run dev:ui` and `http://127.0.0.1:1420/?demo=1` open the browser demo; it does not connect to Studio.

<details>
<summary>Run the checks</summary>

Run `npm run typecheck`, `npm run app:typecheck`, `npm test` and `npm run app:build`. With Wright closed and the sidecar and plugin built, run `cargo test --manifest-path app/src-tauri/Cargo.toml`. Use Lune 0.10.5 on PATH for `npm run test:plugin`.

To check a packaged installation from a developer machine, run `npm run test:packaged-host -- --installed "C:\path\to\installed\Wright"`. This starts the shipped host on isolated storage with a mock Studio, without an account or a generation. It does not replace the manual install and real Studio checks.

</details>

<details>
<summary>Use Wright's Studio tools with another MCP client</summary>

Install the Wright plugin and close the desktop app. The app and the MCP server both use port `48271`. From a checkout with dependencies installed, configure your client to launch the server over stdio. Replace the sample path with the absolute path to your checkout.

```json
{
  "mcpServers": {
    "wright": {
      "command": "npx",
      "args": ["tsx", "C:/projects/wright/scripts/mcp-server.mts"]
    }
  }
}
```

Set the client's working directory to the checkout so `npx` uses the project's installed `tsx`. Review tool permissions in that client before allowing edits.

</details>

## Data and permissions

The desktop app, host and Studio plugin run locally. The model is **not** local by default: the selected provider receives the conversation and relevant Studio context, including script excerpts and screenshots. Local history and uploads are kept under `%APPDATA%\wright`; desktop provider credentials are kept in Windows Credential Manager. CLI providers keep their own sign-ins.

Optional integrations have their own destinations: image generation sends prompts and any selected reference pictures to the configured image provider and may consume a separate plan allowance. Asset search/upload and forum research contact Roblox; module discovery and installation can contact GitHub. Generating a picture locally for the project does not publish it to Roblox. Choose an access mode appropriate for the place and keep a backup of work you care about.

Dictation runs locally. With the voice button enabled, Wright can automatically download the speech model from `download.moonshine.ai` shortly after startup.

## Community

Ask for help in [Discord](https://discord.gg/s549gjG9F3) or [open an issue](https://github.com/vo3pal/wright/issues/new/choose) for a bug or feature request. For security concerns, [report privately](SECURITY.md) instead.

Want to work on Wright? See the [contribution guide](CONTRIBUTING.md) and [code of conduct](CODE_OF_CONDUCT.md).

## Acknowledgements

Wright's Studio integration builds heavily on [Chrrxs/robloxstudio-mcp](https://github.com/Chrrxs/robloxstudio-mcp) and [boshyxd/robloxstudio-mcp](https://github.com/boshyxd/robloxstudio-mcp). Thank you to both projects' authors and contributors for the foundation.

Wright also includes skills from [roblox-brain](https://github.com/TabooHarmony/roblox-brain) and uses [Roblox LibMP](https://github.com/Roblox/libmp) for profiling.

## License

Wright's code is licensed under the [Apache License 2.0](LICENSE). Third-party assets retain their own terms. See [third-party notices](THIRD_PARTY_NOTICES.md) for attribution and license texts.

Wright is an independent project, not affiliated with or endorsed by Roblox Corporation.
