# Wright building: full reference

## 1. Scale and movement numbers

Default character: about 5 studs tall, 2 wide, 1 deep. `WalkSpeed` 16 studs per second, `JumpHeight` 7.2 studs, gravity 196.2 studs per second squared.

- A running jump covers roughly 8 studs between ledges at the same height, less when the landing is higher. Design ordinary jumps at 5 to 6 studs and keep 8 for hard ones.
- A ledge more than about 7 studs above the feet cannot be reached with one jump.
- Small steps are walked up without jumping; keep stair rises at 1 stud.
- A landing pad smaller than 4 by 4 studs is hard to hit.
- A spawn needs clear space: 6 by 6 studs of floor and 8 of headroom, with `SpawnLocation` on top of the floor, not inside it.

If the place changes `WalkSpeed`, `JumpHeight` or `JumpPower` (check `StarterPlayer`), scale distances with them.

## 2. Placement maths

Every position is a centre.

- Top face: `y + Size.y / 2`. Bottom face: `y - Size.y / 2`. The same on X and Z for side faces.
- Row along X with a gap `g` between parts of width `w`: centres are `x0 + i * (w + g)`.
- Ring of `n` parts with radius `r`: `x = r * cos(2πi/n)`, `z = r * sin(2πi/n)`; face the centre with `lookAt`.
- Wall along Z from `z1` to `z2`: `Size.z = |z2 - z1|`, `Position.z = (z1 + z2) / 2`.
- A model's position is its pivot. `transform_instance` moves the whole model; read `__transform` first when the current facing matters.

Build against measured values. Read the ground or neighbouring part's `__transform` and `Size` instead of assuming the floor is at 0.

### No z-fighting

Z-fighting needs three things at once: two faces overlap in area, lie in the same plane, and face the same way. Tiles in one floor grid do not z-fight when they only share edges; a buried contact face does not either. Duplicated parts, a thin coloured skin copied over a floor or wall, and trim with the same footprint as its backing do.

Choose one of three forms for surface detail:

- **Painted:** a Decal, Texture or SurfaceGui. This is the only way to lie perfectly flush over an existing face.
- **Inset:** replace part of the surface with pieces that meet it edge-to-edge and do not overlap it.
- **Raised or recessed:** keep the visible face at least 0.01 studs off the base plane (about 0.02 for thin detail). Calculate the visible face first. On a floor whose top is y=0, a raised detail 0.1 thick with a top 0.02 above it has `Position.y = 0.02 - 0.1 / 2 = -0.03`; most of it is buried, which is fine. Make the footprint slightly inset or otherwise clear of the base edges so side faces do not line up too.

Do not use a union as the routine fix. Resize, offset or replace the offending layer. In the screenshot, z-fighting reads as flickering stripes or patches, strongest at a shallow angle.

## 3. A room

A box room is six parts in one model: floor, ceiling, four walls. The front wall is split into three pieces to leave a doorway. For an inside of 24 wide (X), 12 tall, 30 deep (Z), walls 1 thick, floor top at 0:

| Part | Size | Position |
| --- | --- | --- |
| Floor | `[26, 1, 32]` | `[0, -0.5, 0]` |
| Ceiling | `[26, 1, 32]` | `[0, 12.5, 0]` |
| Left wall | `[1, 12, 30]` | `[-12.5, 6, 0]` |
| Right wall | `[1, 12, 30]` | `[12.5, 6, 0]` |
| Back wall | `[24, 12, 1]` | `[0, 6, -15.5]` |
| Front left | `[10, 12, 1]` | `[-7, 6, 15.5]` |
| Front right | `[10, 12, 1]` | `[7, 6, 15.5]` |
| Above door | `[4, 4, 1]` | `[0, 10, 15.5]` |

That leaves a doorway 4 wide and 8 tall. Add a `PointLight` or a `SurfaceLight` inside: a closed room is dark, and a dark room makes a dark screenshot.

## 4. Stairs and an obby with `multi`

```javascript
const model = await tools.create_instance({
  className: "Model", parentPath: "Workspace", properties: { Name: "Stairs" },
});
for (let i = 0; i < 12; i++) {
  const step = await tools.create_instance({
    className: "Part",
    parentPath: model.data.path,
    properties: { Name: `Step${i + 1}`, Anchored: true, Size: [6, 1, 2], Position: [0, 0.5 + i, -i * 2], Material: "Concrete", Color: "#8A8F98" },
  });
  if (!step.ok) return { stoppedAt: i, error: step.display };
}
return { path: model.data.path, steps: 12 };
```

Obby pads use the same loop with `Size: [6, 1, 6]` and a centre spacing of pad width plus gap, for example `Position: [i * 11, 4 + i * 1.5, 0]` for a 5 stud gap that climbs gently. Put a `SpawnLocation` on the first platform and a checkpoint part on the last.

A kill brick is an anchored part with a server `Script` that connects `Touched`, finds a `Humanoid` in the hit part's parent and sets its `Health` to 0. Name it so it is obvious, colour it differently from safe pads, and prove it in a playtest.

## 5. Large or maths-driven builds with `run_luau`

Use Luau when the count is in the hundreds or the layout is a formula. Build into a container that is parented last, so a failure leaves nothing behind.

```lua
local model = Instance.new("Model")
model.Name = "Colosseum"

local radius, count = 60, 48
for i = 0, count - 1 do
	local angle = (i / count) * math.pi * 2
	local pillar = Instance.new("Part")
	pillar.Name = "Pillar" .. (i + 1)
	pillar.Anchored = true
	pillar.Size = Vector3.new(4, 30, 4)
	pillar.Material = Enum.Material.Marble
	pillar.Color = Color3.fromRGB(226, 220, 205)
	pillar.CFrame = CFrame.lookAt(
		Vector3.new(math.cos(angle) * radius, 15, math.sin(angle) * radius),
		Vector3.new(0, 15, 0)
	)
	pillar.Parent = model
end

model.Parent = workspace
return count
```

Terrain: `workspace.Terrain:FillBlock(CFrame.new(0, -4, 0), Vector3.new(512, 8, 512), Enum.Material.Grass)`. Terrain sizes are in studs and snap to a 4 stud grid.

For procedural or multi-chunk terrain (`WriteVoxels` / `Fill*` loops), never run the whole volume synchronously: Roblox Studio flags any plugin script that blocks the main thread for ~10 s as "not responding", and `ChangeHistoryService` serializes terrain undo snapshots per `run_luau` call. Work in modest chunks (64×64×64 to 128×128×128 voxels), yield cooperatively with `task.wait()` after each chunk (and inside heavy voxel loops whenever `os.clock() - lastYield >= 0.016`), put those yields inside any generator `ModuleScript` you require, and split huge worlds across multiple `run_luau` calls (e.g. one layer or sector per call):

```lua
local Terrain = workspace.Terrain
local lastYield = os.clock()
local function yieldIfSlow()
	if os.clock() - lastYield >= 0.016 then
		task.wait()
		lastYield = os.clock()
	end
end

for cx = -2, 1 do
	for cz = -2, 1 do
		local minP = Vector3.new(cx * 256, -64, cz * 256)
		local region = Region3.new(minP, minP + Vector3.new(256, 128, 256)):ExpandToGrid(4)
		-- Fill materials/occupancy tables here, calling yieldIfSlow() in outer X/Z loops
		Terrain:WriteVoxels(region, 4, materials, occupancy)
		task.wait()
		lastYield = os.clock()
	end
end
```

Keep a single run under a few thousand parts, and prefer fewer, larger parts: one 100 stud floor instead of 400 tiles.

## 6. Signs, lights and detail

- **Sign:** an anchored part, a `SurfaceGui` on the face the player sees (`Face`, `SizingMode: "PixelsPerStud"`), and a `TextLabel` filling it with `TextScaled` and a `UITextSizeConstraint`. If the text reads mirrored or is on the back, change `Face`, not the rotation.
- **Glow:** `Material: "Neon"` with a saturated colour; add a `PointLight` (`Range` 16 to 30) when it should light its surroundings.
- **Lamp:** pole part, a small neon part on top, a `PointLight` in the neon part.
- **Windows:** `Material: "Glass"` with `Transparency` 0.4 to 0.6.
- **Colour:** three or four colours per build, taken from what the place already uses. Vary `Material` before adding more colours.

Group each prop in its own `Model` and set its `PrimaryPart`, so it can be moved and duplicated as one thing.

## 7. Looking at the result

`screenshot` with `lookAt` set to the model frames the whole build and puts the camera back afterwards, and Wright adds a short z-fighting report for that model. Z-fighting flickers, so one still picture can miss it: `find_z_fighting` on the model measures it instead, lists each pair of parts whose faces share a plane with the faces and the overlap, and gives the fix (which part to move 0.02 studs and its new `Position`, or which overlap to trim). Apply the moves with `transform_instance` or one `run_luau`, then call it again until it lists nothing. Look for:

- parts that float or sink into the floor;
- visible gaps, or z-fighting stripes where faces overlap;
- a front that faces away from where players arrive;
- one piece far too big or small beside a doorway or the spawn;
- everything still the default medium grey;
- a dark picture: add light, or the build is indoors with none;
- flat grey light with no depth: `Ambient` left at its default and no `Atmosphere` (section 9).

A nearly flat or black picture usually means the camera is inside a part or nothing is lit: frame a parent container instead, then look again. When exact numbers matter (is it centred, are the gaps equal), read `__transform` instead of judging by eye.

## 8. Common mistakes

| Mistake | Result | Fix |
| --- | --- | --- |
| `Anchored` left false | The build collapses at runtime | Anchor every static part |
| Position treated as the bottom | Half sunk into the floor | Add half the height |
| Flush coloured layer copied over a base part | Z-fighting stripes or flicker | Paint with a Decal/Texture, use an edge-to-edge inlay, or give the layer about 0.02 studs of relief |
| Hundreds of single `create_instance` calls | Slow, and half-built on failure | `multi` or `run_luau` |
| Parts parented straight to Workspace | Cannot be found or moved together | One container per build |
| Building at the origin regardless | Overlaps what exists | Read the surroundings first |
| Rotating by guessed angles | Faces the wrong way | `lookAt` |
| Spawn inside geometry | Player stuck or flung | Clear space above the floor |
| Ambient left default grey | Flat, unfinished look | Tint `Ambient` and `OutdoorAmbient` (section 9) |

## 9. Lighting

`Lighting` changes the look of a whole map more than extra parts do. Set it before adding detail; when the user gave a reference, match its light first.

Read the light in a reference (or decide it from the brief) in this order:

1. **The sun.** The shadow direction on the ground gives it: that sets `ClockTime`.
2. **The shadow colour.** Rarely grey and never black. It is `Ambient` (overall and indoors) and `OutdoorAmbient` (outside, usually a little cooler).
3. **The light colour.** Warm late in the day, cool under cloud, neutral at noon.
4. **The distance.** Far geometry that fades and loses colour is `Atmosphere`, not a different material.
5. **The glow.** A lamp that glows past its edges is `Bloom`, not a brighter part.

Starting values, then adjust from the screenshot:

| Property | Start | Too far |
| --- | --- | --- |
| `Brightness` | 1 to 2 overcast, 2 to 3 clear | above 3: raise `ExposureCompensation` instead |
| `Ambient`, `OutdoorAmbient` | a dark tint of the sky or mood colour | default grey |
| `ColorShift_Top`, `ColorShift_Bottom` | a sky tint on top faces, a dark ground tint underneath | saturated colours |
| `EnvironmentDiffuseScale` | 0.5 to 1 outdoors, lower indoors | |
| `EnvironmentSpecularScale` | 0 to 0.3 on stylised builds | high: plastic reads as chrome |
| `Atmosphere.Density` | 0.1 for an open field, 0.25 to 0.4 for a street or forest | above 0.6 the map disappears |
| `Atmosphere.Offset`, `Haze` | 0.1 to 0.25, 1 to 2 | Haze above 5 turns the sky milky |
| `Atmosphere.Color`, `Decay` | a lighter and a darker shade of the shadow colour | a black `Decay` kills the sky |
| `BloomEffect` | `Intensity` 0.4 to 1, `Size` 24, `Threshold` 1 to 2 | walls glow: raise `Threshold` |

A cool evening, as one `run_luau` (edit context):

```lua
local Lighting = game:GetService("Lighting")
Lighting.ClockTime = 17.8
Lighting.Brightness = 1.6
Lighting.Ambient = Color3.fromRGB(60, 66, 96)
Lighting.OutdoorAmbient = Color3.fromRGB(88, 98, 140)
Lighting.ColorShift_Top = Color3.fromRGB(255, 196, 150)
Lighting.EnvironmentDiffuseScale = 0.7
Lighting.EnvironmentSpecularScale = 0.2
local atmosphere = Lighting:FindFirstChildOfClass("Atmosphere") or Instance.new("Atmosphere")
atmosphere.Density, atmosphere.Offset, atmosphere.Haze = 0.3, 0.15, 1.5
atmosphere.Color, atmosphere.Decay = Color3.fromRGB(150, 160, 200), Color3.fromRGB(90, 80, 120)
atmosphere.Parent = Lighting
```

Rules:

- Light areas with `Lighting`, `PointLight` and `SpotLight`. Neon is for signs and lamp bulbs, not a way to light a room.
- Add one post effect at a time (`ColorCorrectionEffect`, `BloomEffect`, `SunRaysEffect`, `DepthOfFieldEffect`), screenshot, and keep it only if it helped.
- Strong colour correction tints the world but not the UI, so the two stop matching.
- Judge light from a screenshot at player height, not from far above. An interior needs its own lights.
- Change an existing place's lighting only when the task is about its look: read `Lighting`'s properties first, and say what you changed.
