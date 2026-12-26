---
name: wright-playtesting
description: "Use when asked to test or QA the game, or when a proof needs the player put in a situation (on a pad, taking damage, respawning): running a playtest, acting as the player, reading live state, and reporting only what was observed."
---

# Wright playtesting

## When to Load

When asked to test or check the game, when reproducing a bug, or when a check needs the player put in a situation (on a pad, taking damage, respawning). A simple proof needs only your instructions. `wright-debugging` helps if a test shows a failure you cannot explain.

## Quick Reference

The loop:

1. **Decide what would prove it.** One sentence per behaviour: "pressing Play teleports the character to the first pad and prints run started".
2. **Start:** `get_studio_mode` should say edit, then `start_playtest`. `mode: "play"` gives a player, a screen and input. `mode: "run"` is the server only: use it just for server logic with no player. It returns once the game has loaded; if it says the game is still loading, `wait` and check `get_studio_mode` instead of starting another.
3. **Check it started clean:** `get_playtest_output` with `waitFor: 3`, `filter: "error+warn"`.
4. **Act as the player:** `ui_click` for buttons, `send_input` for keys (`hold` a movement key to walk), `run_luau` with `target: "server"` to set up a situation.
5. **Observe the effect** with the cheapest tool that settles it:
   - a number or state: `run_luau` on `"server"` or `"client"`;
   - text on screen: `ui_snapshot`;
   - how it looks: `screenshot`;
   - prints and errors: `get_playtest_output`.
6. **Stop:** always `stop_playtest`, and read its summary of errors.
7. **Fix and repeat** if something failed. Edits are refused while the playtest runs: stop first.

Evidence rules:

- Compare before and after. Read the value, act, read it again.
- A clean output log only means no error was printed. It does not show that the feature ran.
- Prefer state read from the server over a picture. Use the picture for how things look.
- Report each behaviour as verified (with what you saw), failed, or not tested. Never fold "built it" into "it works".

Things to know:

- `send_input`, `ui_click` and `target: "client"` need play mode. `hold` is at most 5 seconds per call.
- `wait` with `seconds` lets game time pass (loading, a respawn, a round timer): at most 240 s per call and 300 s per request, and it ends early if the playtest ends. Never put `task.wait` in a snippet to wait.
- Positions for clicks are pixels of the latest `screenshot`; take one first, or use `ui_click`, which needs no coordinates.
- An error that repeats (every frame, say) is shown once with its count (`×862`) and the top of its stack. Fix it once; the count is not 862 bugs.
- If output reports the session inactive, the playtest ended (the user pressed Stop, or it crashed). Do not poll or stop again; report it.
- Nothing done inside a playtest is saved to the place.
- One player only. Behaviour that needs two players cannot be tested here: say so.

> Recipes for common proofs and the report format: references/full.md
