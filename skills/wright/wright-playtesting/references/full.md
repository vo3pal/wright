# Wright playtesting: full reference

## 1. Smoke test: does it start without errors

1. `start_playtest` with `mode: "play"`.
2. `get_playtest_output` with `waitFor: 4`, `filter: "error+warn"`, `limit: 50`.
3. `screenshot` once to see what the player sees at spawn.
4. `stop_playtest` and read the error and warning counts.

An error names its script and line. Read those lines, fix, and run the same test again. Warnings such as "Infinite yield possible" are usually real bugs: something waited for never appears.

## 2. Prove a button works

1. `ui_snapshot` to see what is on screen. Note the button's text or path and any label that should change.
2. Read the state the button affects, if any (`run_luau` on the server).
3. `ui_click` with `text` or `path`.
4. Observe: `ui_snapshot` again for changed text or a panel that opened, `get_playtest_output` with `waitFor: 1` for a print, `run_luau` for changed state.

If `ui_click` refuses because the element is hidden, off screen or covered, that is the finding: the player cannot press it either. `ui_snapshot` with `filter` shows what is in the way.

Typing: `ui_click` the text box to focus it, then `send_input` with `type: "text"`, the `text`, and `submit: true` to press Enter.

## 3. Read and change live state

`run_luau` with `target: "server"` runs inside the running game. It sees the same module tables the game's scripts required, so `require` returns the live state, not a fresh copy.

Read a player's stats:

```lua
local player = game:GetService("Players"):GetPlayers()[1]
local stats = player and player:FindFirstChild("leaderstats")
local coins = stats and stats:FindFirstChild("Coins")
return coins and coins.Value
```

Where the character is and whether it is alive:

```lua
local player = game:GetService("Players"):GetPlayers()[1]
local character = player and player.Character
local root = character and character:FindFirstChild("HumanoidRootPart")
local humanoid = character and character:FindFirstChildOfClass("Humanoid")
return {
	position = root and { root.Position.X, root.Position.Y, root.Position.Z },
	health = humanoid and humanoid.Health,
}
```

Use `target: "client"` for what only the client knows: `PlayerGui` contents, the camera, `LocalPlayer` state, client module tables.

Return small plain values: numbers, strings, short tables. Do not return instances.

## 4. Put the player in a situation

Walking everywhere is slow and imprecise. Set the situation up on the server, then observe the game's own reaction.

Stand the character on a part (to trigger `Touched`, a checkpoint, a kill brick):

```lua
local player = game:GetService("Players"):GetPlayers()[1]
local target = workspace.Obby.KillBrick
player.Character:PivotTo(target.CFrame + Vector3.new(0, target.Size.Y / 2 + 3, 0))
return "moved"
```

Then wait a moment (`wait` with `seconds: 1`) and read the effect: health, position, a respawn, a stat.

Other setups: give currency before testing a purchase, set a round timer low to test the end of a round, fire a `BindableEvent` the game listens to. Say in the report that the situation was set up directly.

When the walk itself is what is being tested (movement, a jump that must be possible, a door that opens on approach), use `send_input`.

## 5. Movement and input

`send_input` with `type: "key"` presses real controls.

- Walk: `{"type":"key","key":"W","hold":2}`. Read the position before and after; at `WalkSpeed` 16 two seconds is about 30 studs.
- Jump: `{"type":"key","key":"Space"}`.
- Hold two keys: `action: "down"` on the first, press the second, then `action: "up"` on the first. Always release what you held.
- Interact keys such as `E` work the same way; a `ProximityPrompt` usually needs `hold` as long as its `HoldDuration`.

The character walks relative to the camera. If it must reach an exact place, move it with section 4 instead of steering.

## 6. Proving a respawn

A kill brick or a fall works when the character dies and comes back:

1. Read `health` and `position` (section 3).
2. Put the character on the brick (section 4) or walk into it.
3. `wait` with `seconds: 1`, then read `health`: it should be 0, or the character already replaced.
4. `wait` with `seconds: 6` (the default respawn takes about 5 seconds), then read again: health full, position at the spawn. The wait's result lists any errors printed meanwhile.

Report the numbers you saw at each step.

## 7. Time and waiting

Use `wait` with `seconds` to let time pass: a map or data loading, a respawn, an intermission, a tween. It waits at most 240 seconds per call and 300 seconds per request, ends early if the playtest ends, and reports errors and warnings printed while it waited. `waitFor` on `get_playtest_output` is only for a short pause before reading output (at most 25 seconds).

Do not write waiting loops or `task.wait` in `run_luau`. Prefer a short wait and a read of the state over one long wait: read, and wait again only if it is not ready. For long timers, shorten the timer for the test by setting the game's own state on the server, and say you did.

## 8. What cannot be tested here

- More than one player, trading, anything between players.
- Saving across sessions: DataStores in Studio need API access enabled, and a second session to prove a load.
- Phone or console input and other screen sizes: only the Studio viewport is driven.
- Purchases with real Robux: prompts can appear, but nothing is bought.
- Performance on real devices.

Name these as untested instead of leaving them out.

## 9. Report format

Keep it short and specific:

- **Verified:** "Clicked Play: the character moved from (0, 5, 0) to (24, 9, 0), and the output printed `run started`."
- **Failed:** "Walking onto the kill brick did not lower health (stayed 100). The Touched handler looks for `Humanoid` in the hit part, not its parent. Fixed and retested: health went to 0 and the character respawned at the spawn."
- **Not tested:** "Second player joining mid-round."

Always include that the playtest was stopped, and any errors its summary listed.
