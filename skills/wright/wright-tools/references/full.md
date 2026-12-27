# Wright tools: full reference

## 1. Reading a place without flooding context

Start from what the user pointed at. An @ reference already carries the exact path and class: use it directly.

- Unknown place: `get_tree` on the one service that matters (`Workspace`, `StarterGui`, `ServerScriptService`, `ReplicatedStorage`) with `depth: 2`. Never dump the whole game.
- Large folder: `get_children` pages 50 at a time and returns canonical paths. Use it when names repeat.
- Scripts: `list_scripts` gives paths, classes and line counts without reading source. `grep` finds a symbol across every script; read only the lines around each hit with `read_script` and `startLine`/`endLine`.
- Layout or transforms of several siblings: one `get_properties_tree` with `properties: ["Size","Position","AnchorPoint"]` (UI) or `["__transform","Size"]` (parts) is cheaper than a read per instance.
- "This", "the selected part" with no @ reference: `get_selection`.
- A truncated result is incomplete. Narrow the scope or continue from the cursor before drawing conclusions.

## 2. Creating instances: which tool

- **One object:** `create_instance` with `properties`. It always creates; pass `existingBehavior: "skip"` when a rerun should reuse a matching child instead of duplicating it.
- **Large or detailed UI:** `run_luau` in edit mode. A local function can build every shop card from the same spacing and colours. For a small static layout, or when `run_luau` is unavailable, use `create_ui_tree`: one node object with `class`, `name`, `props`, `children`. See `wright-ui`.
- **Two to twenty related changes that are useless half-done:** `batch_ops`. Ops run in dependency order in one undo step, and any failure rolls all of them back.
- **Repetition, or steps that need an earlier result:** `multi`. Earlier successes stay applied if a later call fails, so inspect before retrying.
- **Hundreds of parts, terrain, or placement that is easier as maths in Luau:** `run_luau`.

Set `Parent`-dependent properties in the same call that creates the instance, and name everything: an unnamed `Part` is hard to find again.

## 3. `multi` recipes

`multi` runs JavaScript. Each `tools.<name>(params)` takes the same parameters as the tool and resolves to `{ ok, display, data }`. Await every call, and return a short summary.

A row of platforms inside a folder:

```javascript
const folder = await tools.create_instance({
  className: "Folder", parentPath: "Workspace", properties: { Name: "Platforms" },
});
const made = [];
for (let i = 0; i < 12; i++) {
  const part = await tools.create_instance({
    className: "Part",
    parentPath: folder.data.path,
    properties: { Name: `Platform${i + 1}`, Anchored: true, Size: [8, 1, 8], Position: [i * 12, 5 + i, 0], Color: "#4C8DFF" },
  });
  if (!part.ok) return { stoppedAt: i, error: part.display };
  made.push(part.data.path);
}
return { folder: folder.data.path, count: made.length };
```

Read several things at once, then decide:

```javascript
const [gui, scripts] = await Promise.all([
  tools.get_tree({ path: "StarterGui", depth: 2 }),
  tools.list_scripts({ path: "StarterGui" }),
]);
return { gui: gui.display.slice(0, 1500), scripts: scripts.display.slice(0, 1500) };
```

Limits: no imports, timers, network or nested `multi`; 5,000 calls; 10 minutes; about 16,000 bytes of returned output. Use `Promise.all` only for reads. Keep the returned value small: paths and counts, not whole results.

## 4. `batch_ops` recipes

```json
{ "ops": [
  { "id": "1", "tool": "create_instance", "params": { "className": "Model", "parentPath": "Workspace", "properties": { "Name": "Lamp" } } },
  { "id": "2", "tool": "create_instance", "after": "1", "params": { "className": "Part", "parentPath": "$1", "properties": { "Name": "Pole", "Anchored": true, "Size": [1, 10, 1], "Position": [0, 5, 0] } } },
  { "id": "3", "tool": "create_instance", "after": "2", "params": { "className": "PointLight", "parentPath": "$2", "properties": { "Brightness": 2, "Range": 24 } } }
] }
```

`$1` is replaced by the path op `1` produced. Script edits are not allowed inside a batch; use the script tools. At most 200 ops.

## 5. `run_luau` recipes and limits

Runs in the edit place with plugin permissions, as one undo step. Return a short value; `print` output comes back too. If it errors, every change it made is undone. It must finish within 60 seconds, so no `while true` and no long waits.

```lua
local folder = Instance.new("Folder")
folder.Name = "Trees"

for i = 1, 60 do
	local trunk = Instance.new("Part")
	trunk.Name = "Trunk" .. i
	trunk.Anchored = true
	trunk.Size = Vector3.new(2, 12, 2)
	trunk.Material = Enum.Material.Wood
	trunk.Color = Color3.fromRGB(105, 78, 52)
	trunk.Position = Vector3.new(math.random(-200, 200), 6, math.random(-200, 200))
	trunk.Parent = folder
end

folder.Parent = workspace
return #folder:GetChildren()
```

Good uses: bulk creation, detailed UI, terrain (`workspace.Terrain:FillBlock`), tags and attributes across many instances, counting or measuring ("how many unanchored parts are there"). Poor uses: editing scripts (no diff, no diagnostics), simple changes a structured tool handles directly.

During a playtest, `target: "server"` or `"client"` runs the snippet in the running game instead. See `wright-playtesting`.

## 6. Property value formats

| Type | Send |
| --- | --- |
| Vector3 (Size, Position) | `[4, 1, 2]` |
| UDim2 (GUI Size, Position) | Scale only: `[xScale, 0, yScale, 0]`, e.g. `[0.5, 0, 0.1, 0]` |
| UDim (CornerRadius, Padding) | Scale only: `[scale, 0]`, e.g. `[0.03, 0]` |
| Vector2 (AnchorPoint) | `[0.5, 0.5]` |
| Color3 | `"#RRGGBB"` or `{"rgb":[255,0,0]}` |
| BrickColor | `{"__type":"BrickColor","name":"Bright red"}` |
| Enum | the item name: `"Neon"`, `"GothamBold"`, `"Center"` |
| CFrame on creation | `{"position":[0,5,0],"rotation":[0,90,0]}` (degrees) |
| ColorSequence (UIGradient.Color) | `[{"color":"#FF0000","time":0},{"color":"#0000FF","time":1}]` |
| NumberSequence (Transparency) | `[0, 0.5, 1]` |
| Instance reference | a verified path string |

Numbers stay numbers and arrays stay arrays: never quote them. Property names are the real ones: parts use `Color`, text uses `TextColor3`, GUI backgrounds use `BackgroundColor3`, `UIStroke` uses `Color`.

## 7. Paths and duplicate names

Dot paths such as `Workspace.Lobby.Sign` work while names are unique among siblings. Roblox allows duplicates; when a tool returns a canonical path for one, use that path exactly. Encode nothing yourself. After `reparent_instance` or a rename, the old path is dead: use the new one the tool returned.

## 8. Failure recovery

| What came back | Do this |
| --- | --- |
| Instance not found | `get_children` on the parent; the name, case or parent is wrong |
| Is not a script | Stop using `read_script`; inspect with `get_properties` |
| Arguments rejected before running | Fix the named field from the example and reissue; nothing ran |
| Skipped | An earlier call in the batch failed; the skipped call did not run |
| Indeterminate, timeout, disconnect | Inspect the target, then decide; do not blindly repeat a write |
| Stale revision on a script edit | `read_script` again, then patch the fresh text |
| Blocked: Studio is in a playtest | `stop_playtest`, then edit |
| Permission denied | Read only mode, or the user declined. Explain what you would do; do not try another route |
| Same failure twice | Stop repeating. Re-read state, pick a different tool or a smaller step |

## 9. Names other guides use

Vendored skills were written for other tool sets. Translate:

| They say | Use |
| --- | --- |
| `execute_luau`, `run_code` | `run_luau` |
| `screen_capture` | `screenshot` |
| reading or listing instances, scripts | `get_tree`, `get_children`, `get_properties`, `read_script`, `grep` |
| finding, inserting or generating assets | `search_assets`, then `insert_asset` for an asset id (see `wright-assets`); there is no mesh generation |
| a "mutation record" | The tool results in this chat are that record; each call is an undo step |

## 10. Access modes

The user picks how much may run unasked. In Read only, nothing can change: explain the change you would make. In Ask first, the app shows the user a prompt for each change; you never ask permission in chat, you make the call. If the user declines, that action is off the table for this run: say what you intended and ask how to proceed. Auto runs edits freely and still asks for anything irreversible.
