# Wright assets: full reference

## 1. Searching well

The store matches words in names and descriptions. Short, concrete queries work best.

| Want | Query | Type |
| --- | --- | --- |
| A prop | `low poly tree`, `wooden crate`, `street lamp` | `Model` |
| A surface texture | `wood planks`, `brick wall seamless` | `Decal` |
| A UI icon | `coin icon`, `settings gear icon` | `Decal` |
| A sound effect | `sword slash`, `coin pickup`, `door open` | `Audio` |
| Music | `calm lobby music loop` | `Audio` |
| A single mesh | `rock mesh`, `sword mesh` | `MeshPart` |

- Add the style the place already uses: `low poly`, `realistic`, `cartoon`.
- `sort: "Top"` or `"Ratings"` surfaces proven assets; `verifiedOnly: true` narrows to verified creators.
- No good result in two searches: change the words, not the page. Then build it from parts instead.
- `freeOnly` is on by default. A paid asset cannot be inserted unless the user owns it.

## 2. Reading a result

Each result shows id, name, type, price, creator, rating, update date, whether it has scripts, triangles and what it contains.

- **Rating:** 90% of 1,000 votes means more than 100% of 3.
- **Scripts:** fine for a kit whose code is the point, a warning for a tree. Scripts are removed on insert either way unless `keepScripts` is approved.
- **Triangles:** hundreds for a small prop, a few thousand for a hero prop. Tens of thousands for scenery placed many times will hurt phones.
- **Contents:** `12 meshPart` is a model made properly; `340 decal` or a long list of unrelated kinds suggests a dump of things.
- **Updated:** very old models may use removed features or legacy materials.

## 3. Fitting what was inserted

A stored model arrives at its saved position and size, which is rarely where you want it.

1. `get_properties` on the inserted model with `["__transform","Size"]`. A `Model` reports its bounding size.
2. Compare with the scale you need: a character is about 5 studs tall, a door 7 to 8.
3. Move it with `transform_instance`. Its position is its pivot, which may not be its base: after moving, read `__transform` again or look.
4. Scale a `Model` with `run_luau`: `workspace.Tree:ScaleTo(0.5)`.
5. Anchor it: inserted models are often unanchored. With `run_luau`, set `Anchored = true` on every `BasePart` descendant, or the model falls when the game runs.
6. `screenshot` with `lookAt` set to the model, beside something of known size.

To place many copies, insert once, fit it, then clone with `run_luau` (`model:Clone()`, `PivotTo`, parent into a folder). Do not insert the same id fifty times.

## 4. Images in UI and on surfaces

- `ImageLabel.Image` and `ImageButton.Image` take an image id: `"rbxassetid://123"`.
- Set `ScaleType` to `Fit` for icons so they never stretch, `Slice` with `SliceCenter` for stretchable panels, `Tile` for repeating patterns.
- `ImageColor3` tints a white icon to match the palette; keep icons white for that reason.
- On a part, a `Decal` shows once on one `Face`; a `Texture` repeats, sized by `StudsPerTileU` and `StudsPerTileV`.
- A blank or missing image is usually still in moderation, private, or a decal id used where an image id is needed. Check which before changing anything else.

## 5. Sound

- One-shot effect: a `Sound` under the part it comes from, `Volume` 0.3 to 0.8, played from a script with `:Play()`.
- Music: a `Sound` in `SoundService` with `Looped = true` and a low `Volume` (0.2 to 0.4), started by a LocalScript.
- `RollOffMaxDistance` controls how far a world sound carries.
- Audio from other creators may be private to them. If it does not play and the output says it failed to load, pick another or use one the user uploaded.

## 6. Uploading: what to know

### Decide whether to send it

- **Rights first.** Original or properly licensed assets can be uploaded if the user can grant the license required by Roblox. Check logos, characters, artwork, music, samples, model dependencies, and textures. For audio, rights must cover both the recording and the underlying music, as applicable. A download, credit line, paid copy, AI recreation, or user attachment is not evidence of permission. Ask if the rights are unclear; when they cannot be established, use original content or find a suitably licensed Creator Store asset instead of reuploading it.
- **Review the actual submission.** View pixels and embedded text, check model textures, dependencies, and scripts, and verify the complete audio including lyrics and samples. Review names, descriptions, and thumbnails too. Age ratings apply to the game; they do not exempt uploads or public-facing metadata. Do not assume that a private, unpublished, test, generated, or already-approved asset is immune to moderation.
- **Choose general-audience submissions.** Use things like an original coin icon, a stylized crate or monster with no gore, or a clean sound effect the user recorded. Avoid sexualized or nude material, graphic violence, realistic gore, strong language, exploitative, hateful, extremist, or harassing content, encouragement of self-harm, promotion of illegal or regulated goods, scams, and personal information. Check the current policy for edge cases; do not infer permission from in-game exceptions at a higher maturity rating.
- **Keep Roblox content on-platform.** No QR codes or lookalikes, disguised links, outside URLs, handles, or instructions to visit an outside site. Replace QR artwork with a normal icon. Point the user to Roblox's official Social Links feature for eligible links. Don't upload something to see if it passes, retouch or rename it to bypass moderation, or use a different upload route for the same rejected content.
- **Act on the result.** If you cannot verify the content, rights, or policy, stop and tell the user what you could not verify. Once submitted, wait for Roblox to report Approved before using the new asset. If rejected, report the outcome, leave it unused, and use different compliant artwork or point the user to Roblox's appeal process.

### Formats Wright can send

| Type | Formats | Additional limits |
| --- | --- | --- |
| Decal | PNG, JPEG, BMP, TGA | Under 8,000 x 8,000 pixels; an approved Decal wraps a separate image id for Image and Texture properties. |
| Model | FBX, GLTF, GLB, RBXM, RBXMX | Uploads as a package; Studio's Importer has previews and model error checks. |
| Audio | MP3, OGG, WAV, FLAC | Single stream, up to 7 minutes and 48 kHz. Upload quotas vary; consult the Open Cloud guide rather than assuming Studio's quota. |

The tool takes one file up to 20 MB from Wright's uploads folder. Passing these checks is not content approval. Don't guess a missing id; check the asset in Creator Dashboard or check its existing upload again without creating another copy.

Official sources (reviewed 2026-12-07; check for updates):
[Roblox Terms of Use and Creator Terms](https://en.help.roblox.com/hc/en-us/articles/115004647846-Roblox-Terms-of-Use),
[Community Standards](https://about.roblox.com/community-standards),
[Asset moderation](https://create.roblox.com/docs/projects/assets#asset-moderation),
[Age-Restricted Content](https://en.help.roblox.com/hc/en-us/articles/15869919570708-Age-Restricted-Content-on-Roblox),
[Assets API formats and limits](https://create.roblox.com/docs/cloud/guides/usage-assets),
[Audio Upload License Agreement](https://en.help.roblox.com/hc/en-us/articles/23359485439124-Audio-Upload-License-Agreement),
and [Social Links](https://en.help.roblox.com/hc/en-us/articles/360000910966-Social-Media-Links-for-Experiences-Communities).

## 7. When something fails

| What happened | Likely cause | What to do |
| --- | --- | --- |
| `insert_asset` could not load the asset | Private, paid, deleted, or third-party assets blocked for the place | Say which; suggest Game Settings, Security, Allow Loading Third Party Assets, or another asset |
| Inserted but nothing visible | It arrived far away, tiny, or inside something | Read `__transform` and `Size`, then move it |
| "contains only scripts" | The asset is code, not a model | Ask whether the user wants its code; if so, `keepScripts` with their approval |
| Missing Cloud connection | The account or open published game is unavailable | Settings > Extensions > Roblox Cloud > Sign in with Roblox. Keep the matching place open in Studio edit mode. Never ask for credentials. |
| Roblox answered 401 on upload | Authorization expired | Choose Sign in again under Roblox Cloud. |
| Roblox answered 403 on upload | Missing asset permission or group role | Check the game owner and the linked account's group role. Sign in again to grant access. Never switch credentials to bypass a refusal. |
| Roblox answered 429 | Too many requests | Wait a minute; do not loop |
| Upload still processing after two minutes | Roblox is slow | Do not upload again; check later |
| Image shows as blank | In moderation, or decal id where an image id is needed | Wait, or use the image id |
| A generator says Studio's MCP server is off or sees no Studio | The switch in Studio is off | Pass on the clicks it gives; do not retry until the user has done them |

## 8. Generating with Roblox

Three tools use the generators built into Roblox Studio. They are yours only when they are in your tool list, and they need Studio's MCP server switched on. When it is off the tool says which clicks turn it on: tell the user, and carry on with parts or the store.

Which route for a 3D thing:

- A common prop (a tree, a crate, a street lamp): `search_assets` first. A good free model is there at once.
- Something particular to this game (its mascot, a named weapon, a themed chest): `generate_mesh`.
- Plain geometry (walls, floors, platforms): parts. A mesh is the wrong tool.

`generate_mesh`:

1. Write the `prompt` as one object with its style: "a squat stone golem with glowing blue cracks, low-poly cartoon". Use the style the place already has.
2. Pass `size` in studs when you know the space it must fit, and `maxTriangles`: a few thousand for a prop, 10,000 or more only for a centrepiece.
3. It takes about a minute. The result gives the path of the new Model in Workspace.
4. Fit it as in section 3: read `__transform` and `Size`, move it, anchor it, and `screenshot` with `lookAt`.
5. Look before generating again. One retry with a clearer prompt is reasonable; a run may start 12 generations at most, and each uses the user's Roblox allowance.

Pass `parts` (up to 8 names) only when pieces must move or be recoloured on their own, such as a car's wheels.

`generate_material`: a `name`, a `prompt` for the surface, the `baseMaterial` it varies, and a `pattern`: `Regular` for bricks, tiles and planks, `Organic` for grass, rock and mud. To use it, set two properties on a part: `Material` to the base material and `MaterialVariant` to the name. One generated material used across a build looks better than several.

`generate_animation`: a `prompt` for the movement, and optionally `rigPath` and `duration`. Roblox publishes the clip to the user's account, so the user approves each one. With no `rigPath`, Studio animates the rig selected there or adds a default rig to Workspace; delete that rig afterwards if the game does not use it. Put the id it returns in an `Animation`'s `AnimationId`, load it on the character's `Animator` and play it, then check it in a playtest.
