# Wright scripts: full reference

## 1. Where code runs

| Container | Runs | Seen by |
| --- | --- | --- |
| `ServerScriptService` | `Script` on the server | Server only |
| `ServerStorage` | Nothing runs; holds server modules and assets | Server only |
| `ReplicatedStorage` | Nothing runs; holds shared modules, remotes, assets | Server and clients |
| `ReplicatedFirst` | `LocalScript` first, before the game loads | Clients |
| `StarterPlayer.StarterPlayerScripts` | `LocalScript` once per player | That player |
| `StarterPlayer.StarterCharacterScripts` | Copied into each character on spawn | Per character |
| `StarterGui` | Copied into `PlayerGui`; `LocalScript` inside runs | That player |
| `Workspace` | `Script` runs on the server; `LocalScript` does not run | Everyone |

Scripts in `StarterGui` and `StarterCharacterScripts` run again on respawn unless the `ScreenGui` has `ResetOnSpawn` false. Code under `StarterGui` runs in the player's copy, so use `script.Parent`, not a path into `StarterGui`.

## 2. Editing recipes

**One change:**

```json
{ "path": "ServerScriptService.Coins", "old": "local REWARD = 5", "new": "local REWARD = 10" }
```

`old` must match one place only. Include a neighbouring line when the text repeats.

**Several changes to one file:** one call with `patches: [{ "old": "...", "new": "..." }, ...]`. If any pair fails, nothing is saved, so the file is never half edited.

**A block:** `startLine`, `endLine` and `new`. `endLine = startLine - 1` inserts before `startLine`. Line numbers come from the read you just did; a line-range edit is refused if the script changed since.

**A stale revision error** means the script changed after your read. Read the lines again and patch the current text.

**A long new script:** `create_script` with the first sections, then `patch_script` inserting the rest at the end. This avoids one enormous call being cut off.

`write_script` replaces everything and saves exactly what you send, so it also deletes anything you did not copy. Prefer patches for existing files.

## 3. A new system: the skeleton

A coin pickup with server authority has four pieces.

`ReplicatedStorage.Remotes.CoinCollected` (a `RemoteEvent`) and this module in `ServerScriptService`:

```lua
-- ServerScriptService.CoinService (ModuleScript)
local Players = game:GetService("Players")

local CoinService = {}

local REWARD = 10

function CoinService.setupPlayer(player: Player)
	local leaderstats = Instance.new("Folder")
	leaderstats.Name = "leaderstats"

	local coins = Instance.new("IntValue")
	coins.Name = "Coins"
	coins.Value = 0
	coins.Parent = leaderstats

	leaderstats.Parent = player
end

function CoinService.award(player: Player)
	local stats = player:FindFirstChild("leaderstats")
	local coins = stats and stats:FindFirstChild("Coins")
	if coins then
		coins.Value += REWARD
	end
end

function CoinService.start()
	Players.PlayerAdded:Connect(CoinService.setupPlayer)
	for _, player in Players:GetPlayers() do
		CoinService.setupPlayer(player)
	end
end

return CoinService
```

A thin starter `Script` beside it:

```lua
-- ServerScriptService.Main (Script)
local CoinService = require(script.Parent.CoinService)

CoinService.start()
```

The coin part's `Touched` handler lives on the server and calls `CoinService.award` after finding the player with `Players:GetPlayerFromCharacter(hit.Parent)`, with a per-player debounce. The client only shows the number, which `leaderstats` replicates for free.

Loop over `Players:GetPlayers()` after connecting `PlayerAdded`: in Studio the player can exist before the script runs.

## 4. Remotes that cannot be abused

Everything a client sends is untrusted, including the types.

```lua
local ReplicatedStorage = game:GetService("ReplicatedStorage")

local buyItem = ReplicatedStorage.Remotes.BuyItem
local PRICES = { Sword = 100, Shield = 75 }
local lastRequest: { [Player]: number } = {}

buyItem.OnServerEvent:Connect(function(player: Player, itemName: unknown)
	local now = os.clock()
	if now - (lastRequest[player] or 0) < 0.5 then
		return
	end
	lastRequest[player] = now

	if typeof(itemName) ~= "string" then
		return
	end
	local price = PRICES[itemName]
	if not price then
		return
	end

	local coins = player.leaderstats.Coins
	if coins.Value < price then
		return
	end
	coins.Value -= price
	-- grant the item on the server here
end)
```

The client never sends a price, an amount, a damage number or another player's name as authority. The server looks those up itself. Clear per-player tables in `Players.PlayerRemoving`.

## 5. Pitfalls that cause most runtime errors

| Error or symptom | Cause | Fix |
| --- | --- | --- |
| `attempt to index nil with 'X'` | Something was not found or not loaded yet | `FindFirstChild` and check, or `WaitForChild` with a timeout |
| `X is not a valid member of Y` | Wrong name, wrong parent, or not replicated yet | Check the real path with `get_children`; wait on the client |
| `Infinite yield possible on ...:WaitForChild` | The child never appears: wrong name or wrong side | Verify the path; the server does not see client-made instances |
| Script does nothing, no error | It is in a container where it does not run, or `Disabled` | See section 1 |
| Works for the first player only | Missed `PlayerAdded` for players already present | Also loop `GetPlayers()` |
| Runs twice | Connected inside another event without disconnecting | Connect once; keep and disconnect the connection |
| Touched fires many times | No debounce | Per-player debounce table |
| Value changes on the client but not for others | Changed on the client | Change it on the server |
| DataStore errors in Studio | API access is off for the place | Tell the user to enable Studio access to API services |
| Tween or animation does nothing | Wrong property name or instance not in the DataModel yet | Check the docs and parent first |

## 6. Style the user will maintain

- One statement per line, real indentation with tabs or the file's existing choice, blank lines between sections.
- Services at the top, then constants, then state, then functions, then connections.
- Names say what the thing is: `coinValue`, not `v`. Constants in capitals.
- Type annotations on function parameters when the file already uses them.
- Comments explain why, not what the line does.
- Do not leave `print` debugging behind unless the user asked for logging.

## 7. Before saying it is done

1. Every write's diagnostics are clean, or what remains is explained.
2. Client code and server code are each in a container where they run.
3. Each remote has server-side checks.
4. Behaviour that matters was run in a playtest and observed, or you say plainly that it was not run.
5. The answer names the scripts changed and what each now does.
