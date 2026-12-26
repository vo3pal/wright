# Wright debugging: full reference

## 1. Reading an error

A runtime error looks like `ServerScriptService.Coins:14: attempt to index nil with 'Value'`. It gives the script, the line and the operation. Read ten lines either side of that line and work backwards from the value that was nil to where it was supposed to be set.

The stack trace under the error lists callers, innermost first. The first line in the project's own code, not in a library, is usually where to look.

`stop_playtest` returns a summary with each runtime error and its line. Read it even when the test seemed fine.

## 2. Common errors and what they mean

| Message | Meaning | First check |
| --- | --- | --- |
| `attempt to index nil with 'X'` | The thing before `.X` is nil | Where it was assigned; does that instance exist at that moment |
| `attempt to call a nil value` | The function does not exist under that name | Spelling, `:` versus `.`, the module's returned table |
| `attempt to perform arithmetic on nil` | A number was never set | The source of the value, often an attribute or a missing argument |
| `X is not a valid member of Y "Path"` | No child or property by that name | `get_children` on Y; the real name and case |
| `Infinite yield possible on 'Path:WaitForChild("X")'` | X never appeared | The name; whether the other side creates it; client versus server |
| `Unable to cast value to Object`, `invalid argument #n` | Wrong argument type or order | The API's signature in the docs |
| `Players.Name.PlayerGui...` path in an error | It is client code | Read the `LocalScript`, test with `target: "client"` |
| `HTTP 403` or `DataStore request was rejected` in Studio | API access is off | Ask the user to enable Studio access to API services |
| `Script timeout: exhausted allowed execution time` | A loop without a wait | Find the `while` with no `task.wait` |
| `Maximum event re-entrancy depth exceeded` | A handler changes what triggers it | Guard against re-triggering |

## 3. Live checks during a playtest

Each check is a small `run_luau` snippet that returns a fact. Server target unless the fact lives on the client.

Does it exist, and what class is it:

```lua
local thing = game:GetService("ReplicatedStorage"):FindFirstChild("Remotes")
return thing and { class = thing.ClassName, children = #thing:GetChildren() } or "missing"
```

Is the script there and enabled:

```lua
local scriptObject = game:GetService("ServerScriptService"):FindFirstChild("Coins")
return scriptObject and { class = scriptObject.ClassName, enabled = scriptObject.Enabled } or "missing"
```

What the client actually has (target `"client"`):

```lua
local gui = game:GetService("Players").LocalPlayer.PlayerGui:FindFirstChild("ShopGui")
return gui and { enabled = gui.Enabled, children = #gui:GetChildren() } or "missing"
```

Does a module hold the state you expect:

```lua
local CoinService = require(game:GetService("ServerScriptService").CoinService)
return type(CoinService.award)
```

Call the suspect function directly and see what it returns or throws:

```lua
local ok, result = pcall(function()
	return require(game:GetService("ServerScriptService").CoinService).award(game:GetService("Players"):GetPlayers()[1])
end)
return { ok = ok, result = tostring(result) }
```

A temporary `print` added to the code also works, but it costs a stop, an edit and a restart, and must be removed afterwards. Prefer a live check.

## 4. Narrowing down a silent failure

When nothing errors and nothing happens, check the chain link by link and stop at the first broken one:

1. Does the script exist where it can run, and is it enabled?
2. Did it get past its setup? A `WaitForChild` near the top that never returns stops everything below it. Look for an "Infinite yield" warning.
3. Is the event connected to the right instance? In a playtest the UI is the copy in `PlayerGui`, not the one in `StarterGui`.
4. Does the trigger fire? Press the button with `ui_click`, or touch the part, and watch the output.
5. Does the handler's condition pass? Read the values it tests.
6. If a remote is involved: is it fired with the arguments the other side expects, and does the receiver exist on the other side?
7. Does the effect happen but get undone or hidden? Read the state straight after.

## 5. Client and server

Most "works for me, not in game" bugs are on the wrong side.

- Changes made by a `LocalScript` are seen by that player only. Health, currency, inventory and world state must change on the server.
- The server cannot read `LocalPlayer`, `PlayerGui` contents the client made, mouse or keyboard input.
- A `RemoteEvent` crosses the line: client `FireServer(args)` arrives as `OnServerEvent(player, args)`. The extra first argument on the server causes many off-by-one argument bugs.
- Instances replicate from server to client, with a delay. Client code that runs at start must wait for them.

Check both sides: `run_luau` with `target: "server"` and again with `target: "client"`, and compare.

## 6. Worked example

Report: "the shop button does nothing".

1. Reproduce: play mode, `ui_click` on "Shop". It clicks; no panel opens; no error in the output.
2. Locate: `grep` for `ShopGui` finds a `LocalScript` in `StarterGui.ShopGui`.
3. Read it: it does `local panel = script.Parent.Panel` then `button.MouseButton1Click:Connect(...)` where `button = game.StarterGui.ShopGui.OpenButton`.
4. Check: client `run_luau` shows `PlayerGui.ShopGui.OpenButton` exists. The script connected to the template in `StarterGui`, not the player's copy.
5. Fix: one patch, `local button = script.Parent:WaitForChild("OpenButton")`, and `Activated` instead of `MouseButton1Click`.
6. Rerun: `ui_click` on "Shop", then `ui_snapshot` lists the panel's title.
7. Report: cause, the one-line change, and that the panel now opens.

## 7. When the bug will not reproduce

Do not change code to fix something you have not seen fail. Say what you tried and what you observed, and ask for the missing detail: the exact steps, whether it happens in Studio or only in the published game, with one player or several, on which device, and the text of any error. Bugs that need several players, saved data from another session or a real device cannot be reproduced here.
