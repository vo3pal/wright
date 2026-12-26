import type { SkillInfo } from "@/protocol/messages";

const skill = (name: string, group: string, source: SkillInfo["source"], description: string, referenceChars = 6_000): SkillInfo =>
  ({ name, description, source, group, chars: 2_800, referenceChars, enabled: true });

/** A sample of the skills the desktop app lists, for the browser preview. */
export const DEMO_SKILLS: SkillInfo[] = [
  skill("wright-assets", "Wright", "wright", "Use when a task could use an existing model, mesh, texture, image or sound, or the user wants a file of theirs put into the game: searching the Creator Store, judging and inserting assets safely, and uploading through Open Cloud."),
  skill("wright-building", "Wright", "wright", "Use when building or arranging 3D things in the place (maps, rooms, obbies, props, signs, lighting): real scale in studs, placement maths, bulk creation, and checking the result with a framed screenshot."),
  skill("wright-debugging", "Wright", "wright", "Use when something is broken, errors appear in the output, or a feature does nothing: reproduce it in a playtest, find the cause from evidence instead of guessing, fix the smallest thing, and rerun the same test."),
  skill("wright-playtesting", "Wright", "wright", "Use when gameplay, UI or a fix must be proven to work, or when asked to test or QA the game: running a playtest, acting as the player, reading live state on server and client, and reporting only what was observed."),
  skill("wright-research", "Wright", "wright", "Use when an API, engine behaviour, error or best practice is uncertain, or the user asks you to research or look something up: which source to trust, how to query the docs and DevForum, and how to confirm a claim in Studio."),
  skill("wright-scripts", "Wright", "wright", "Use when writing or changing Luau in the place: where each kind of script belongs, reading before editing, patch versus rewrite, client and server split with remotes, and acting on the diagnostics a write returns."),
  skill("wright-tools", "Wright", "wright", "Use before work that needs more than a few tool calls, or when a call failed or the right tool is unclear: picking the Studio tool, batching work, value formats, and recovering from errors."),
  skill("wright-ui", "Wright", "wright", "Use when building, restyling or fixing any Roblox UI (menu, HUD, shop, dialog, button): the tree to build with create_ui_tree, sizing that survives other screens, and checking it by screenshot and playtest."),
  skill("roblox-data", "Roblox Brain · Core", "vendored", "Use when saving or loading Roblox player data: DataStore schemas, migrations, retries, session ownership and budgets.", 38_000),
  skill("roblox-networking", "Roblox Brain · Core", "vendored", "Use when client and server talk in Roblox: remotes, validation, rate limits and exploit resistance.", 40_000),
  skill("roblox-security", "Roblox Brain · Core", "vendored", "Use when hardening a Roblox game against exploiters: movement, remotes, economy and data.", 26_000),
  skill("roblox-gui", "Roblox Brain · Gameplay", "vendored", "Use when building or fixing Roblox menus, HUDs, shops, dialogs, or UI that must work on phones, tablets, desktop and console.", 49_000),
  skill("roblox-npc-ai", "Roblox Brain · Gameplay", "vendored", "Use when building Roblox NPCs: pathfinding, state machines, detection, spawning and network ownership.", 21_000),
  skill("roblox-game-design", "Roblox Brain · Design", "vendored", "Use when designing Roblox core loops, tutorials, levels, economy structure and game feel.", 45_000),
  skill("my-ui-style", "Your skills", "user", "Use when building any menu, HUD or shop for this game: our colours, fonts, spacing and button style.", 0),
];
