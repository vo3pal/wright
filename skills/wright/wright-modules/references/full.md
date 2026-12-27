# Wright modules: full reference

## 1. ProfileStore (player data)

- One store per kind of data, made once at the top of a server Script: `ProfileStore.New("PlayerStore", TEMPLATE)`. The template holds every key with its default.
- On `PlayerAdded`, start a session with a key built from the UserId, and pass a `Cancel` function that stops waiting once the player has left. If the player left before it loaded, end the session at once.
- Read and write `profile.Data` directly. Call `profile:Reconcile()` after loading so new template keys appear in old saves.
- On `PlayerRemoving`, `profile:EndSession()`. ProfileStore saves on its own and on server shutdown.
- Listen to `profile.OnSessionEnd` and kick the player if their session ends while they are still in the server (another server took it).
- Keep the profiles in a table keyed by Player, and have other systems ask that module for data, never the store directly.
- Studio: saving needs Game Settings > Security > Enable Studio Access to API Services. Without it ProfileStore works from a temporary store, so a test passes but nothing persists: say so.

## 2. ZonePlus (areas)

- `Zone.new(container)` takes a part, a model, a folder of parts, or a table of parts. Make the zone parts invisible, non-colliding and anchored.
- Events: `playerEntered`, `playerExited`, `partEntered`, `partExited`, `localPlayerEntered` (client). Use the server events for anything that grants or spends.
- For a zone that follows something, call `zone:relocate()` or rebuild it; do not move zone parts every frame.

## 3. TopbarPlus (top-bar buttons)

- LocalScript only: `Icon.new():setLabel("Shop"):setImage(id)`. `bindEvent("selected", fn)` and `bindEvent("deselected", fn)` open and close a menu.
- Keep one icon per top-level action; group extras with `setDropdown` or `setMenu`.
- Its licence asks that its `Attribute` module stays unchanged or that TopbarPlus is credited in the experience description. Wright installs it unchanged; tell the user either way.

## 4. Promise, Signal, Trove, Timer, Janitor (utilities)

- Promise: `Promise.new(function(resolve, reject, onCancel) ... end)`, `:andThen`, `:catch`, `:timeout(seconds)`, `Promise.all`, `Promise.retry`. Always handle rejection with `:catch`.
- Signal: `Signal.new()`, `:Connect`, `:Fire`, `:Wait`, `:Once`, `:Destroy`. Client and server never share a Signal; use remotes between them.
- Trove: make one per lifetime (per round, per character, per open menu). `trove:Connect(signal, fn)`, `trove:Add(instanceOrFn)`, `trove:Clean()` when the lifetime ends.
- Timer: `Timer.new(interval)`, `timer.Tick:Connect(fn)`, `timer:Start()`, `timer:Stop()`. It needs Signal beside it; Wright installs both.
- Janitor: like Trove with named tasks; `janitor:LinkToInstance(instance)` cleans up when the instance is destroyed. Pick one of Trove or Janitor per project.

## 5. SimplePath (NPC movement)

- Server Script: `SimplePath.new(npcModel)` (the model needs a Humanoid and HumanoidRootPart). `path:Run(targetPositionOrPart)` once per move; call it again on `path.Reached` or `path.Blocked` to keep chasing.
- Handle `path.Error` (no path) by waiting and trying again, not by spinning.
- Prove it in a playtest: read the NPC's position before and after with `run_luau` on the server.

## 6. Cmdr (admin console)

- Server Script: `Cmdr:RegisterDefaultCommands()`, and register your own with `Cmdr:RegisterCommandsIn(folder)`.
- Client LocalScript: `require(ReplicatedStorage:WaitForChild("CmdrClient")):SetActivationKeys({ Enum.KeyCode.F2 })`.
- Before the game is published, register a `BeforeRun` hook that refuses admin groups to players who are not admins. Tell the user this is required.

## 7. Comm, ByteNet and t (networking)

- Comm is the default. Server: `local comm = ServerComm.new(ReplicatedStorage, "Game")` once, then `comm:CreateSignal("Name")` (events), `comm:CreateProperty("Coins", 0)` (a value each client can watch; `:SetFor(player, value)`, `:Set(value)` for everyone) and `comm:BindFunction("Buy", fn)` (a call that returns). Client: `ClientComm.new(ReplicatedStorage, false, "Game")`, then `:GetSignal`, `:GetProperty("Coins"):Observe(fn)` and `:GetFunction("Buy")(...)`. The namespace string must match on both sides. Comm needs Signal, Option and Promise beside it; Wright installs them.
- A coin counter: keep coins on the server (ProfileStore or leaderstats), `:SetFor` the property whenever they change, and `Observe` it in the HUD's LocalScript. Never let the client send its own coin count.
- ByteNet only when traffic is heavy. Define every packet once in a ModuleScript in ReplicatedStorage with `ByteNet.defineNamespace(name, function() return { packet = ByteNet.definePacket({ value = ByteNet.struct({...}) }) } end)`; the server sends with `sendTo(data, player)`, `sendToAll(data)`, the client with `send(data)`, and both receive with `listen(function(data, player) end)`. The data must match the packet's shape.
- t: build each checker once at the top (`local isBuy = t.tuple(t.string, t.integer)`) and call it first in every server handler; return early when it is false. It checks types only: still check the values (is the item in the shop, can the player afford it).

## 8. Component, Input, Streamable and WaitFor

- Component: `Component.new({ Tag = "Lava" })`, then methods `Construct` (set fields), `Start` (connect events; `self.Instance` is the part) and `Stop` (disconnect). Tag the parts with CollectionService (`part:AddTag("Lava")`, or `create_instance` with the tag), and require the component once from one Script or LocalScript. A server component and a client component may share a tag.
- Input (LocalScript): `Input.Keyboard.new()` with `KeyDown`/`KeyUp` and `:IsKeyDown(key)`, `Input.Mouse.new()`, `Input.Gamepad.new()`, `Input.Touch.new()`, and `Input.PreferredInput.Observe(fn)` to switch button prompts. Call `:Destroy()` on objects you stop using.
- Streamable (LocalScript, StreamingEnabled places): `Streamable.new(parent, "ChildName"):Observe(function(instance, trove) ... end)`; put connections in that trove so they end when the part streams out.
- WaitFor: `WaitFor.Child(parent, name, timeout)` returns a Promise; always add `:catch` so a missing child is reported, not left yielding.

## 9. spr, Shake, Fusion and Iris

- spr: `spr.target(instance, dampingRatio, frequency, { Property = goal })`. Damping 1 settles without bounce, 0.5 bounces; frequency 2 to 6 suits UI. Calling `target` again mid-motion retargets smoothly. `spr.stop(instance)` freezes it.
- Shake (LocalScript): `Shake.new()`, set `Amplitude`, `Frequency`, `FadeInTime`, `FadeOutTime` (and `Sustain` for a long rumble, ended with `:StopSustain()`), `:Start()`, then `:BindToRenderStep(Shake.NextRenderName(), Enum.RenderPriority.Last.Value, fn)` and apply `CFrame.new(pos) * CFrame.Angles(rot.X, rot.Y, rot.Z)` to the camera in `fn`. Make a fresh Shake (or `:Clone()`) per explosion.
- Fusion 0.3: everything hangs off a scope (`local scope = Fusion.scoped(Fusion)`); `scope:Value(x)`, `scope:Computed(function(use) return use(value) end)`, `scope:New "TextLabel" { ... }`, `[Fusion.Children]`, `[Fusion.OnEvent "Activated"]`. Call `scope:doCleanup()` when the UI goes away. Fusion 0.2 code from old posts does not run on 0.3.
- Iris (LocalScript): `Iris.Init()` once, then `Iris:Connect(function() ... end)`, which runs every frame: `Iris.Window({"Title"})` ... `Iris.End()`, with `Iris.Text`, `Iris.Button({"x"}).clicked()`, `Iris.SliderNum`, `Iris.Checkbox`. It is for developers; hide it from players before publishing.

## 10. Modules from the DevForum

- `search_modules` returns the candidates when the catalog has none. Prefer a thread with many likes, a recent reply and a GitHub link; an old thread with no replies, or one whose opening post says it is no longer supported, is a risk. Say which you picked and why.
- A candidate the catalog already pins is offered as `install_module` with its `id`: use that, it needs no approval.
- After a GitHub install, read the module's main script (or its thread) for the API before writing code against it. Wright installs the folder the repository's `default.project.json` names, so the require path is the one the result gives.
- A Creator Store candidate goes through `insert_asset` with `keepScripts`; read every script the scan flags.

## 11. When things go wrong

- "already exists and Wright did not install it": the place has its own module with that name. Use it (read it first) or install into another `parentPath`.
- A hash mismatch: the author's repository no longer matches the pinned version. Do not install it another way; tell the user.
- A GitHub install refused for a redirect: the repository moved. Use the new owner/name from the error.
- GitHub's anonymous limit: wait, or use a catalog module (catalog installs need no API requests).
